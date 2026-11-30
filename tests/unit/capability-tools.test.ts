import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import type { AdapterRegistryLike, CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { OrchestratorRunner } from "../../src/runtime/runner.js";
import type { HarnessHealth } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const DENIAL_WARNING = "Claude denied 1 tool call(s): Read.";
const REAL_ADAPTERS = new AdapterRegistry();

describe("capability fields at the MCP tool layer", () => {
  let root: string;
  let cwd: string;
  let client: Client;
  let runner: OrchestratorRunner;
  let closeServer: () => Promise<void>;
  let spawned: number;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-capability-tools-")));
    cwd = join(root, "project");
    await mkdir(cwd);
    spawned = 0;
    const real = new ClaudeAdapter();
    const adapter: CliAdapter = {
      driver: "claude",
      securityGuarantees: real.securityGuarantees,
      executionEnvelopes: real.executionEnvelopes,
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        spawned += 1;
        return { command: process.execPath, args: ["-e", "process.stdout.write('{}\\n')"], stdin: input.prompt, nativeEffort: input.effort, tempFiles: [], warnings: [] };
      },
      createStreamParser() {
        return {
          pushLine() {},
          finish: () => ({
            ok: true, summary: "VERDICT: fail. I could not read the file.", warnings: [DENIAL_WARNING],
            accessDenials: [{ kind: "outside_cwd", tool: "Read", count: 1, sample_target: "/var/log/syslog" }],
          }),
          checkpoint: () => ({ tool_trail: [], turns: 0 }),
        };
      },
    };
    const health = (harness: string, driver: HarnessHealth["driver"]): HarnessHealth => ({
      harness, driver, enabled: true, installed: true, auth_status: "ready",
      security_guarantees: { ...REAL_ADAPTERS.get(driver).securityGuarantees },
      execution_envelopes: structuredClone(REAL_ADAPTERS.get(driver).executionEnvelopes), checked_at: new Date().toISOString(),
    });
    const registry: AdapterRegistryLike = {
      get: (driver) => (driver === "claude" ? adapter : REAL_ADAPTERS.get(driver)),
      probeHarness: async (id, harness) => health(id, harness.driver),
      getCachedHealth: () => undefined,
    };
    const configPath = join(root, "override.toml");
    await writeFile(configPath, "");
    const configManager = new ConfigManager({ defaultPath: CATALOG_PATH, userPath: configPath });
    runner = new OrchestratorRunner({
      configManager, adapterRegistry: registry, runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"), allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: registry, runner, settleMs: 0 });
    client = new Client({ name: "capability-tools", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeServer = async () => {
      await client.close();
      await server.close();
      await runner.shutdown();
    };
  });

  afterEach(async () => {
    await closeServer();
    await rm(root, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any }> {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { isError: reply.isError === true, data: JSON.parse(text) };
  }

  const subtask = (fields: Record<string, unknown> = {}) => ({ id: "a", title: "a", task_type: "codebase_qa", mode: "readonly", ...fields });

  it("rejects requires together with launch: ready before anything runs", async () => {
    const reply = await call("orch_run", { plan_id: "plan_missing", launch: "ready", cwd, requires: { shell: "readonly" } });
    expect(reply.isError).toBe(true);
    expect(reply.data.error?.code ?? reply.data.code).toBe("INVALID_INPUT");
    expect(JSON.stringify(reply.data)).toMatch(/launch: \\?"ready\\?"/);
    expect(spawned).toBe(0);
  });

  it("answers a static capability mismatch directly, without probes, a global exhausted state or a spawn", async () => {
    const reply = await call("orch_run", {
      harness: "claude", model: "claude-opus-5-5", effort: "low", task_type: "codebase_qa", mode: "readonly", prompt: "read the log", cwd,
      requires: { shell: "readonly" },
    });
    expect(reply.isError).toBe(true);
    const error = reply.data.error ?? reply.data;
    expect(error).toMatchObject({ code: "CAPABILITY_MISMATCH", retryable: false, safe_to_reroute: true, failure_scope: "harness" });
    expect(JSON.stringify(reply.data)).not.toContain('"exhausted"');
    expect(JSON.stringify(reply.data)).toContain("shell");
    expect(spawned).toBe(0);
  });

  it("names the intended key for misplaced requires fields on orch_run and workflow previews", async () => {
    const run = await call("orch_run", {
      harness: "claude", model: "claude-opus-5-5", effort: "low", task_type: "codebase_qa", mode: "readonly", prompt: "x", cwd,
      readonly_requirements: { shell: "readonly" }, read_dirs: ["/var/log"],
    });
    const runText = JSON.stringify(run.data);
    expect(runText).toContain("ignored_arguments");
    expect(runText).toMatch(/readonly_requirements.*requires/);
    expect(runText).toMatch(/read_dirs.*requires\.external_read_paths/);

    const preview = await call("orch_plan_preview", {
      cwd, workflow: { kind: "two_stage_review", subject: "s", scope: ["src"], readonly_requirements: { shell: "readonly" }, read_dirs: ["/var/log"] },
    });
    const previewText = JSON.stringify(preview.data);
    expect(previewText).toMatch(/workflow\.readonly_requirements.*requires/);
    expect(previewText).toMatch(/workflow\.read_dirs.*requires\.external_read_paths/);
  });

  it("marks a blocked preview row launchable: false next to its plan-local reason", async () => {
    const ok = await call("orch_plan_preview", { cwd, subtasks: [subtask()] });
    expect(ok.isError).toBe(false);
    expect(ok.data.items[0]).not.toHaveProperty("launchable");
    const blocked = await call("orch_plan_preview", { cwd, subtasks: [subtask({ override: { harness: "claude" }, requires: { shell: "readonly" } })] });
    // A plan-level mismatch is an error payload: no plan is saved, but the rows still carry the plan-local reason.
    expect(blocked.isError).toBe(true);
    expect(blocked.data.plan_id).toBeNull();
    expect(blocked.data.items[0]).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", requires: { shell: "readonly" } });
    expect(blocked.data).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
  });

  it("surfaces access-block warnings, bounded, in orch_status without orch_logs", async () => {
    const run = await call("orch_run", {
      harness: "claude", model: "claude-opus-5-5", effort: "low", task_type: "codebase_qa", mode: "readonly", prompt: "read the log", cwd,
    });
    expect(run.isError).toBe(false);
    const jobId = run.data.job_id as string;
    expect(run.data.result.access_denials).toEqual([{ kind: "outside_cwd", tool: "Read", count: 1, sample_target: "/var/log/syslog" }]);
    expect(run.data.result.remediation).toMatch(/requires: \{ read_scope: "host_readable" \}/);
    const status = await call("orch_status", { job_ids: [jobId] });
    const [job] = status.data.jobs as Array<{ warnings?: string[] }>;
    expect(job.warnings).toEqual(expect.arrayContaining([DENIAL_WARNING]));
    expect(job.warnings!.length).toBeLessThanOrEqual(4);
  });

  it("deduplicates a bare continuation with omitted vs echoed saved requires and rejects changed requires", async () => {
    const savedReq = { read_scope: "cwd_only", shell: "none" };
    const preview = await call("orch_plan_preview", {
      cwd,
      subtasks: [
        subtask({ id: "a", override: { harness: "claude" }, requires: savedReq, prompt: "first pass" }),
        subtask({ id: "sibling", override: { harness: "claude" }, prompt: "sibling pass" }),
      ],
    });
    expect(preview.isError).toBe(false);
    const parent = await call("orch_run", { plan_id: preview.data.plan_id, subtask_id: "a" });
    expect(parent.isError).toBe(false);
    expect(spawned).toBe(1);

    const contOmitted = await call("orch_run", {
      continue_from_job_id: parent.data.job_id, client_request_id: "bare-cont-1", prompt: "second pass",
    });
    expect(contOmitted.isError).toBe(false);
    expect(spawned).toBe(2);

    const contEchoed = await call("orch_run", {
      continue_from_job_id: parent.data.job_id, client_request_id: "bare-cont-1", prompt: "second pass", requires: savedReq,
    });
    expect(contEchoed.isError).toBe(false);
    expect(contEchoed.data.job_id).toBe(contOmitted.data.job_id);
    expect(spawned).toBe(2);

    const contChanged = await call("orch_run", {
      continue_from_job_id: parent.data.job_id, client_request_id: "bare-cont-2", prompt: "second pass",
      requires: { read_scope: "cwd_only", shell: "readonly" },
    });
    expect(contChanged.isError).toBe(true);
    expect((contChanged.data.error ?? contChanged.data).code).toBe("INVALID_INPUT");
    // M4b: a bare continuation passing a real sibling or unknown subtask_id (with omitted or echoed requires) is rejected
    // at the MCP boundary with an error naming `subtask_id`, before `runner.run` is ever invoked.
    const runSpy = vi.spyOn(runner, "run");
    try {
      for (const badSubtask of ["sibling", "unknown-id"]) {
        const res = await call("orch_run", {
          continue_from_job_id: parent.data.job_id, subtask_id: badSubtask, client_request_id: `bare-bad-${badSubtask}`,
          prompt: "second pass",
        });
        expect(res.isError, badSubtask).toBe(true);
        const err = res.data.error ?? res.data;
        expect(err.code, badSubtask).toBe("INVALID_INPUT");
        expect(err.message, badSubtask).toContain("subtask_id");
      }
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      runSpy.mockRestore();
    }
    expect(spawned).toBe(2);

    // M5 & M7: even after the parent job is pruned from runner memory, both exact retry AND a non-canonical equivalent
    // `requires` (duplicate path inside cwd) first submitted after pruning still replay from the MCP ledger.
    const inside = join(cwd, "sub");
    await mkdir(inside, { recursive: true });
    (runner as unknown as { jobs: Map<string, unknown> }).jobs.delete(parent.data.job_id);
    const replayedAfterPrune = await call("orch_run", {
      continue_from_job_id: parent.data.job_id, client_request_id: "bare-cont-1", prompt: "second pass",
    });
    expect(replayedAfterPrune.isError).toBe(false);
    expect(replayedAfterPrune.data.job_id).toBe(contOmitted.data.job_id);
    const replayedNonCanonicalAfterPrune = await call("orch_run", {
      continue_from_job_id: parent.data.job_id, client_request_id: "bare-cont-1", prompt: "second pass",
      requires: { read_scope: "cwd_only", shell: "none", external_read_paths: [inside, `${inside}/`] },
    });
    expect(replayedNonCanonicalAfterPrune.isError).toBe(false);
    expect(replayedNonCanonicalAfterPrune.data.job_id).toBe(contOmitted.data.job_id);
    expect(spawned).toBe(2);
  });

  it("normalizes non-canonical duplicate paths in requires before comparing against the saved plan subtask", async () => {
    const inside = join(cwd, "nested");
    await mkdir(inside);
    const preview = await call("orch_plan_preview", {
      cwd,
      subtasks: [subtask({
        override: { harness: "claude" },
        requires: { read_scope: "cwd_only", external_read_paths: [inside, `${inside}/`] },
        prompt: "inspect",
      })],
    });
    expect(preview.isError).toBe(false);
    // Preview normalized away inside-cwd duplicates leaving only { read_scope: "cwd_only" }; echoing raw requires succeeds.
    const run = await call("orch_run", {
      plan_id: preview.data.plan_id, subtask_id: "a", client_request_id: "dup-req-1",
      requires: { read_scope: "cwd_only", external_read_paths: [inside, `${inside}/`] },
    });
    expect(run.isError).toBe(false);
    expect(spawned).toBe(1);
    const replayOmitted = await call("orch_run", {
      plan_id: preview.data.plan_id, subtask_id: "a", client_request_id: "dup-req-1",
    });
    expect(replayOmitted.isError).toBe(false);
    expect(replayOmitted.data.job_id).toBe(run.data.job_id);
    expect(spawned).toBe(1);
    // A genuinely different requirement is still rejected.
    const changed = await call("orch_run", {
      plan_id: preview.data.plan_id, subtask_id: "a", client_request_id: "dup-req-2",
      requires: { read_scope: "cwd_only", shell: "none" },
    });
    expect(changed.isError).toBe(true);
    expect((changed.data.error ?? changed.data).code).toBe("INVALID_INPUT");
    expect(spawned).toBe(1);
  });
});
