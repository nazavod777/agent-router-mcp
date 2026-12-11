import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { BoundedEventQueue, type AdapterRegistryLike, type AssistantTurnEvent, type BuildInvocationInput, type CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { DRIVER_METADATA } from "../../src/drivers.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { buildPlanPreview } from "../../src/planner/preview.js";
import { buildBlindJudgeBundle, checkIntegration, type IntegrationCandidate } from "../../src/runtime/integrate.js";
import { currentHostId } from "../../src/runtime/job-store.js";
import { readPlanTimeline } from "../../src/runtime/plan-events.js";
import type { PlanLedger } from "../../src/runtime/plan-ledger.js";
import { OrchestratorRunner, type StoredPlan, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { HarnessConfig, HarnessHealth, UsageStats } from "../../src/types.js";

/** A registry that never probes the host PATH: driver metadata comes from a real registry, health is always "ready". */
function hostFreeRegistry(): AdapterRegistryLike {
  const registry = new AdapterRegistry();
  const health = (id: string, harness: HarnessConfig): HarnessHealth => ({
    harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
    security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
    contract: DRIVER_METADATA[harness.driver].contract,
  });
  return {
    get: (driver) => registry.get(driver),
    probeHarness: async (id, harness) => health(id, harness),
    getCachedHealth: health,
  };
}

/**
 * End-to-end tests of the swarm control primitives wired into `OrchestratorRunner`: the verification evidence channel and the
 * opt-in verified-apply gate, plan budgets with wind-down, the consecutive-failure circuit breaker, tournament starting angles,
 * and the plan event journal. Everything runs offline against a mock CLI and a temporary Git repository.
 */

/** The mock CLI runs whatever follows the last marker in its prompt, minus any appended approach-angle block. */
const SCRIPT_MARKER = "SCRIPT:";
const ANGLE_HEADING = "\n\nApproach angle (focus your candidate solution on this specific direction):\n";
const RATE_LIMITED_EXIT = 4;
const WAIT_TIMEOUT_MS = 8_000;
const POLL_MS = 20;
const SHA_OF_NOTHING = "0".repeat(40);

const script = (code: string) => `${SCRIPT_MARKER}${code}`;
const print = (value: string) => `require("node:fs").writeSync(1, JSON.stringify(${value}) + "\\n");`;
const say = (text: string) => print(JSON.stringify(text));
const usage = (stats: UsageStats) => print(JSON.stringify({ usage: stats }));
const writeFileCode = (file: string, content: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)});`;
const fence = (value: unknown) => "```orch_result\n" + JSON.stringify(value) + "\n```";

const BASE_ITEM = { harness: "claude", model: "claude-sonnet-5-5", effort: "low" } as const;
const readonlyItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE_ITEM, id, mode: "readonly", isolation: "shared", prompt: script(say("ok")), ...extra });
const writeItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE_ITEM, id, mode: "write", isolation: "worktree", ...extra });

describe("swarm controls wired into the runner", () => {
  let root: string;
  let repo: string;
  let runner: OrchestratorRunner;
  let runners: OrchestratorRunner[];
  let invocations: BuildInvocationInput[];
  let mcpCloses: Array<() => Promise<void>>;

  function createAdapter(): CliAdapter {
    return {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        invocations.push(input);
        const at = input.prompt.lastIndexOf(SCRIPT_MARKER);
        const tail = at >= 0 ? input.prompt.slice(at + SCRIPT_MARKER.length) : input.prompt;
        const code = tail.split(ANGLE_HEADING)[0];
        return { command: process.execPath, args: ["-e", code], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode: "buffered" };
      },
      createStreamParser() {
        const text: string[] = [];
        let reported: UsageStats | undefined;
        const actions = new BoundedEventQueue<never>();
        const turns = new BoundedEventQueue<AssistantTurnEvent>();
        return {
          pushLine(line) {
            if (!line) return;
            const value = JSON.parse(line) as unknown;
            if (typeof value === "string") text.push(value);
            else if (typeof value === "object" && value !== null && "usage" in value) reported = (value as { usage: UsageStats }).usage;
          },
          finish(input) {
            if (input.exitCode === RATE_LIMITED_EXIT) {
              return { ok: false, summary: text.join("\n"), error: { code: "RATE_LIMITED", message: "Too many requests.", retryable: true } };
            }
            if (input.exitCode) return classifiedFailure("Mock", input, undefined, "NON_ZERO_EXIT");
            return { ok: true, summary: text.join("\n"), ...(reported ? { usage: reported } : {}) };
          },
          checkpoint: () => ({ tool_trail: [], turns: 0 }),
          drainActionEvents: () => actions.drain(),
          drainAssistantTurns: () => turns.drain(),
        };
      },
    };
  }

  async function makeRunner(defaults = "", options: { allowedRoots?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<OrchestratorRunner> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, `[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 6\n${defaults}\n`);
    const adapter = createAdapter();
    const created = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: {
        get: () => adapter,
        async probeHarness() { throw new Error("No live probe expected"); },
        getCachedHealth: (id, harness) => ({
          harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
          security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
        }),
      },
      runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: options.allowedRoots ?? [root], env: options.env ?? {}, terminateGraceMs: 80,
      cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    runners.push(created);
    return created;
  }

  /** An in-memory MCP client over a real server wrapping `target`; replies are parsed from their JSON text. */
  async function connectMcp(target: OrchestratorRunner) {
    const configManager = new ConfigManager({ userPath: join(root, "override.toml") });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: hostFreeRegistry(), runner: target, settleMs: 0 });
    const client = new Client({ name: "swarm-controls", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    mcpCloses.push(async () => {
      await client.close();
      await server.close();
    });
    return async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args });
      const text = (reply.content as Array<{ text: string }>)[0].text;
      return { isError: reply.isError === true, text, data: JSON.parse(text) as Record<string, any> };
    };
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  async function createRepo(): Promise<string> {
    const cwd = join(root, "repo");
    await mkdir(cwd);
    git(cwd, "init", "-q");
    await writeFile(join(cwd, "tracked.txt"), "one\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "Initial");
    return cwd;
  }

  async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    for (;;) {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise((resolveWait) => setTimeout(resolveWait, POLL_MS));
    }
  }

  const savePlan = (plan: StoredPlan): void => runner.savePlan(plan);
  const plansDir = () => join(root, "runs", "plans");

  /** The plan's persisted record once every pending ledger write (budget usage, node state, journal entries) has landed. */
  async function persisted(planId: string) {
    const plan = await runner.getPersistedPlan(planId);
    if (!plan) throw new Error(`Plan ${planId} is not stored.`);
    return plan;
  }

  const timelineKinds = async (planId: string) => (await readPlanTimeline({ planId, plansDir: plansDir() })).events.map((event) => event.kind);

  /** Runs one write subtask and returns its completed job. */
  async function buildFeature(planId: string, subtaskId = "feat", file = "feature.txt", content = "feature\n") {
    const job = await runner.run({ plan_id: planId, subtask_id: subtaskId, prompt: script(writeFileCode(file, content) + say("built")) });
    expect(job.status).toBe("completed");
    return job;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-swarm-")));
    invocations = [];
    runners = [];
    mcpCloses = [];
    repo = await createRepo();
    runner = await makeRunner();
  });

  afterEach(async () => {
    try {
      for (const close of mcpCloses) await close();
      for (const created of runners) await created.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("record_verification on job_ids (source host)", () => {
    it("stores bound evidence in memory and meta.json, clears plan_progress.unverified and feeds the blind judge", async () => {
      savePlan({ plan_id: "ver-plan", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("ver-plan");
      expect((await runner.getPlanProgress("ver-plan"))?.unverified).toEqual(["feat"]);

      const recorded = await runner.integrate({
        action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: "npm-test", exit_code: 0, summary: "all 12 tests passed",
      });
      expect(recorded).toMatchObject({
        action: "record_verification", plan_id: "ver-plan", job_ids: [job.job_id], verified_job_ids: [job.job_id],
        verification: {
          status: "passed", source: "host", check_id: "npm-test", exit_code: 0, summary: "all 12 tests passed",
          candidate_sha: job.worktree?.result_commit, artifact_digest: job.worktree?.artifact_digest,
        },
      });
      expect(runner.getJob(job.job_id)?.verification).toMatchObject({ status: "passed", source: "host" });
      const onDisk = JSON.parse(await readFile(join(job.log_path, "meta.json"), "utf8")) as { verification?: Record<string, unknown> };
      expect(onDisk.verification).toMatchObject({ status: "passed", source: "host", candidate_sha: job.worktree?.result_commit });
      expect((await runner.getPlanProgress("ver-plan"))?.unverified).toEqual([]);
      expect((await persisted("ver-plan")).nodes.feat.state.verification_status).toBe("passed");

      // The blind judge sees the status, source, check and exit code, but never the commit, the digest or the summary.
      const candidate: IntegrationCandidate = { job_id: job.job_id, worktree: job.worktree!, verification: runner.getJob(job.job_id)!.verification };
      const checkResult = await checkIntegration({
        candidates: [candidate], gitCommonDir: join(repo, ".git"), targetCwd: repo, gitTopLevel: repo,
        worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      });
      const bundle = await buildBlindJudgeBundle({
        planId: "ver-plan", judgeDir: join(root, "judge-fed"), candidates: [candidate], checkResult, gitCommonDir: join(repo, ".git"),
      });
      const evidenceLine = bundle.promptPacket.split("\n").find((line) => line.startsWith("{") && line.includes('"candidate"'));
      expect((JSON.parse(evidenceLine!) as { verification: unknown }).verification)
        .toEqual({ status: "passed", source: "host", check_id: "npm-test", exit_code: 0 });
      for (const hidden of [job.worktree!.result_commit!, job.worktree!.artifact_digest!, "all 12 tests passed"]) {
        expect(bundle.promptPacket).not.toContain(hidden);
      }
    });

    it("refuses stale, malformed, self-reported and incomplete evidence without recording anything", async () => {
      savePlan({ plan_id: "ver-refuse", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("ver-refuse");
      const base = { action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: "npm-test" } as const;

      await expect(runner.integrate({ ...base, candidate_sha: SHA_OF_NOTHING })).rejects.toMatchObject({
        code: "INVALID_INPUT", message: expect.stringContaining("candidate_sha does not match job's captured commit"),
      });
      await expect(runner.integrate({ ...base, candidate_sha: "abc" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      // A source is derived by the server; a self-reported one is never accepted.
      await expect(runner.integrate({ ...base, source: "self_reported" } as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.integrate({ ...base, check_id: "   " })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.integrate({ ...base, status: undefined })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.integrate({ ...base, exit_code: -1 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      // A plan alone, or both targets at once, is not a target.
      await expect(runner.integrate({ ...base, job_ids: undefined, plan_id: "ver-refuse" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.integrate({ ...base, integration_id: "integration-whatever" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(runner.getJob(job.job_id)?.verification).toBeUndefined();
      expect((await runner.getPlanProgress("ver-refuse"))?.unverified).toEqual(["feat"]);
      // The matching commit is accepted.
      await expect(runner.integrate({ ...base, candidate_sha: job.worktree!.result_commit })).resolves.toMatchObject({
        verification: { source: "host", status: "passed" },
      });
    });

    it("keeps a failing result visible: the node stays unverified and the evidence says failed", async () => {
      savePlan({ plan_id: "ver-failed", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("ver-failed");
      await runner.integrate({ action: "record_verification", job_ids: [job.job_id], status: "failed", check_id: "npm-test", exit_code: 1 });
      expect(runner.getJob(job.job_id)?.verification).toMatchObject({ status: "failed", exit_code: 1 });
      expect((await runner.getPlanProgress("ver-failed"))?.unverified).toEqual(["feat"]);
    });

    it("redacts secrets and bounds the check id and the summary", async () => {
      savePlan({ plan_id: "ver-bounds", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("ver-bounds");
      const recorded = await runner.integrate({
        action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: `check-${"x".repeat(300)}`,
        summary: `token=sk-ant-api03-${"A".repeat(40)} ${"é".repeat(2_000)}`,
      });
      expect(recorded.verification?.check_id).toHaveLength(128);
      expect(Buffer.byteLength(recorded.verification!.summary!)).toBeLessThanOrEqual(1_024);
      expect(recorded.verification?.summary).not.toContain("sk-ant-api03");
    });
  });

  describe("record_verification with source_job_id (delegated_sandbox)", () => {
    async function buildAndInspect(planId: string, inspectScript: string, role = "testing") {
      savePlan({
        plan_id: planId, cwd: repo,
        items: [
          writeItem("build"),
          readonlyItem("inspect", { depends_on: ["build"], cwd_from: "build", role, prompt: script(inspectScript) }),
          readonlyItem("elsewhere"),
        ],
      });
      const build = await buildFeature(planId, "build");
      const inspect = await runner.run({ plan_id: planId, subtask_id: "inspect" });
      return { build, inspect };
    }

    it("accepts a finished testing job that ran in the candidate's worktree and records the delegated source", async () => {
      const { build, inspect } = await buildAndInspect("deleg-ok", say("tests green"));
      expect(inspect).toMatchObject({ status: "completed", role: "testing" });
      expect(inspect.effective_cwd.startsWith(build.worktree!.path)).toBe(true);
      const recorded = await runner.integrate({
        action: "record_verification", job_ids: [build.job_id], status: "passed", check_id: "sandbox-tests", exit_code: 0, source_job_id: inspect.job_id,
      });
      expect(recorded.verification).toMatchObject({
        status: "passed", source: "delegated_sandbox", source_job_id: inspect.job_id, candidate_sha: build.worktree?.result_commit,
      });
      expect((await runner.getPlanProgress("deleg-ok"))?.unverified).toEqual([]);
    });

    it("refuses a failed job as proof of a pass, but accepts it as proof of a failure", async () => {
      const { build, inspect } = await buildAndInspect("deleg-failed", "process.exit(1);");
      expect(inspect.status).toBe("failed");
      const base = { action: "record_verification", job_ids: [build.job_id], check_id: "sandbox-tests", source_job_id: inspect.job_id } as const;
      await expect(runner.integrate({ ...base, status: "passed" })).rejects.toMatchObject({
        code: "INVALID_INPUT", message: expect.stringContaining("did not finish cleanly"),
      });
      expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
      await expect(runner.integrate({ ...base, status: "failed" })).resolves.toMatchObject({
        verification: { status: "failed", source: "delegated_sandbox" },
      });
    });

    it("refuses forged sources: an unrelated checkout, a write job, an unknown job and a source on a staged tree", async () => {
      const { build, inspect } = await buildAndInspect("deleg-forged", say("tests green"));
      const unrelated = await runner.run({ plan_id: "deleg-forged", subtask_id: "elsewhere" });
      expect(unrelated.effective_cwd.startsWith(build.worktree!.path)).toBe(false);
      const base = { action: "record_verification", job_ids: [build.job_id], status: "passed", check_id: "sandbox-tests" } as const;

      await expect(runner.integrate({ ...base, source_job_id: unrelated.job_id })).rejects.toMatchObject({
        code: "INVALID_INPUT", message: expect.stringContaining("did not run in the checkout being verified"),
      });
      await expect(runner.integrate({ ...base, source_job_id: build.job_id })).rejects.toMatchObject({
        code: "INVALID_INPUT", message: expect.stringContaining("not a testing or readonly job"),
      });
      await expect(runner.integrate({ ...base, source_job_id: "no-such-job" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.integrate({ ...base, source_job_id: "../escape" })).rejects.toMatchObject({ code: "INVALID_INPUT" });

      // A reader of the candidate's worktree does not vouch for the staging worktree, which is a different checkout.
      const stage = await runner.integrate({ action: "stage", plan_id: "deleg-forged" });
      await expect(runner.integrate({
        action: "record_verification", integration_id: stage.integration_id, status: "passed", check_id: "sandbox-tests", source_job_id: inspect.job_id,
      })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("did not run in the checkout being verified") });
      expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
    });
  });

  describe("defaults.require_verified_apply", () => {
    async function stageFeature(planId: string, content = "feature\n") {
      savePlan({ plan_id: planId, cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature(planId, "feat", "feature.txt", content);
      const stage = await runner.integrate({ action: "stage", plan_id: planId });
      expect(stage.stage).toMatchObject({ ok: true });
      return { job, stage, integrationId: stage.integration_id!, candidateSha: (stage.stage as { candidate_sha: string }).candidate_sha };
    }

    const headOfTarget = () => git(repo, "rev-parse", "HEAD");
    const targetUntouched = async () => {
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(git(repo, "status", "--porcelain")).toBe("");
    };

    it("refuses apply with a typed non-retryable VERIFICATION_REQUIRED, before the target is touched, when nothing was recorded", async () => {
      runner = await makeRunner("require_verified_apply = true");
      const head = headOfTarget();
      const { integrationId, candidateSha } = await stageFeature("gate-missing");
      await expect(runner.integrate({ action: "apply", integration_id: integrationId })).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", retryable: false,
        message: expect.stringContaining("record_verification"),
        details: { integration_id: integrationId, candidate_sha: candidateSha, current_verification: "none" },
      });
      await targetUntouched();
      expect(headOfTarget()).toBe(head);
      // The refusal is journaled as a denied integration and left no pending closure behind.
      const denied = (await readPlanTimeline({ planId: "gate-missing", plansDir: plansDir() })).events.filter((event) => event.kind === "integration_denied");
      expect(denied).toEqual([expect.objectContaining({ integration_id: integrationId, error_code: "VERIFICATION_REQUIRED", reason: "missing" })]);
    });

    it("refuses a failed or blocked result, and a result bound to another commit", async () => {
      runner = await makeRunner("require_verified_apply = true");
      const { integrationId } = await stageFeature("gate-failed");
      await runner.integrate({ action: "record_verification", integration_id: integrationId, status: "failed", check_id: "npm-test", exit_code: 1 });
      await expect(runner.integrate({ action: "apply", integration_id: integrationId })).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", details: { current_verification: "failed" },
      });
      await expect(runner.integrate({
        action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test", candidate_sha: SHA_OF_NOTHING,
      })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("candidate_sha does not match staged integration") });
      await targetUntouched();
    });

    it("treats evidence as stale after the candidate changed and was restaged", async () => {
      runner = await makeRunner("require_verified_apply = true");
      const first = await stageFeature("gate-stale", "first version\n");
      await runner.integrate({ action: "record_verification", integration_id: first.integrationId, status: "passed", check_id: "npm-test" });
      // The author reruns and produces a different candidate; staging it again starts without any evidence.
      await runner.run({ plan_id: "gate-stale", subtask_id: "feat", prompt: script(writeFileCode("feature.txt", "second version\n") + say("rebuilt")) });
      await runner.integrate({ action: "discard", integration_id: first.integrationId });
      const second = await runner.integrate({ action: "stage", plan_id: "gate-stale" });
      expect(second.integration_id).not.toBe(first.integrationId);
      await expect(runner.integrate({ action: "apply", integration_id: second.integration_id })).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", details: { current_verification: "none" },
      });
      // The first stage's evidence cannot be pointed at the new stage.
      await expect(runner.integrate({
        action: "record_verification", integration_id: second.integration_id, status: "passed", check_id: "npm-test",
        candidate_sha: first.candidateSha,
      })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await targetUntouched();
    });

    it("refuses evidence whose artifact digest no longer matches the staged tree", async () => {
      runner = await makeRunner("require_verified_apply = true");
      const { integrationId } = await stageFeature("gate-digest");
      await runner.integrate({ action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test" });
      const descriptorPath = join(plansDir(), ".stages", `${integrationId}.json`);
      const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as { verification: { artifact_digest: string } };
      expect(descriptor.verification.artifact_digest).toMatch(/^[0-9a-f]{40,64}$/);
      descriptor.verification.artifact_digest = "1".repeat(descriptor.verification.artifact_digest.length);
      await writeFile(descriptorPath, JSON.stringify(descriptor));
      await runner.shutdown();
      runner = await makeRunner("require_verified_apply = true");
      await expect(runner.integrate({ action: "apply", integration_id: integrationId })).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", details: { current_verification: "passed" },
      });
      await targetUntouched();
    });

    it("applies after a matching passing record, survives a restart, and clears plan_progress.unverified", async () => {
      runner = await makeRunner("require_verified_apply = true");
      const { integrationId, job } = await stageFeature("gate-pass");
      expect((await runner.getPlanProgress("gate-pass"))?.unverified).toEqual(["feat"]);
      const recorded = await runner.integrate({
        action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test", exit_code: 0,
      });
      expect(recorded).toMatchObject({ plan_id: "gate-pass", integration_id: integrationId, verification: { source: "host", status: "passed" } });
      expect((await persisted("gate-pass")).integrations?.[0].verification).toMatchObject({ status: "passed", check_id: "npm-test" });
      expect((await runner.getPlanProgress("gate-pass"))?.unverified).toEqual([]);
      // The candidate job keeps its own record: the evidence belongs to the staged tree, a different commit.
      expect(runner.getJob(job.job_id)?.verification).toBeUndefined();

      await runner.shutdown();
      runner = await makeRunner("require_verified_apply = true");
      const apply = await runner.integrate({ action: "apply", integration_id: integrationId });
      expect(apply.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
      // An applied stage takes no more evidence.
      await expect(runner.integrate({
        action: "record_verification", integration_id: integrationId, status: "passed", check_id: "again",
      })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });

    it("keeps the legacy behavior when the option is off: apply needs no evidence", async () => {
      const { integrationId } = await stageFeature("gate-off");
      const apply = await runner.integrate({ action: "apply", integration_id: integrationId });
      expect(apply.apply).toMatchObject({ applied: true });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
    });
  });

  describe("plan budget", () => {
    const budgetPlan = (planId: string, budget_policy: StoredPlan["budget_policy"], items: StoredPlanItem[], extra: Partial<StoredPlan> = {}): StoredPlan =>
      ({ plan_id: planId, cwd: repo, budget_policy, items, ...extra });
    const nodeIds = (...ids: string[]) => ids.map((id) => readonlyItem(id));

    it("winds down at the ratio, exhausts at 100%, and never blocks integrate or cancel", async () => {
      savePlan(budgetPlan("wind", { max_jobs: 6, wind_down_ratio: 0.5 }, [writeItem("w"), ...nodeIds("a", "b", "c", "d", "e")], { auto_advance: false }));
      await buildFeature("wind", "w");
      await runner.run({ plan_id: "wind", subtask_id: "a" });
      expect((await runner.getPlanProgress("wind"))?.budget).toMatchObject({ state: "ok", used: { jobs: 2 } });
      await runner.run({ plan_id: "wind", subtask_id: "b" });
      expect((await runner.getPlanProgress("wind"))?.budget).toMatchObject({ state: "wind_down", used: { jobs: 3 }, triggering_metric: "jobs" });

      // Wind-down: a batch launch starts nothing new and says why, without failing.
      const batch = await runner.launchReady("wind");
      expect(batch.launched).toEqual([]);
      expect(batch.skipped).toEqual(expect.arrayContaining([
        { subtask_id: "c", reason: "budget_wind_down" }, { subtask_id: "d", reason: "budget_wind_down" }, { subtask_id: "e", reason: "budget_wind_down" },
      ]));
      expect(batch.skipped).toHaveLength(3);
      expect((await persisted("wind")).budget_usage?.admitted_jobs).toBe(3);

      // A repair of started work and a deliberate direct run of a new node are still admitted during wind-down.
      await runner.run({ plan_id: "wind", subtask_id: "a" });
      await runner.run({ plan_id: "wind", subtask_id: "c" });
      expect((await persisted("wind")).budget_usage?.admitted_jobs).toBe(5);
      await runner.run({ plan_id: "wind", subtask_id: "a" });
      expect((await runner.getPlanProgress("wind"))?.budget).toMatchObject({ state: "exhausted", max_ratio: 1 });

      // 100%: every admission is refused with the typed error, auto_advance is paused and the plan is halted.
      await expect(runner.run({ plan_id: "wind", subtask_id: "d" })).rejects.toMatchObject({
        code: "BUDGET_EXHAUSTED", retryable: false,
        details: { plan_id: "wind", triggering_metric: "jobs", next_step: "ask_user", budget: { state: "exhausted" } },
      });
      await expect(runner.launchReady("wind")).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED", details: { plan_id: "wind", next_step: "ask_user" } });
      await expect(runner.run({ plan_id: "wind", subtask_id: "a" })).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
      const stored = await persisted("wind");
      expect(stored.auto_advance_paused).toBe(true);
      expect(stored.halt_state).toMatchObject({ reason: "budget_exhausted", triggering_metric: "jobs", next_step: "ask_user" });
      expect(stored.budget_usage?.admitted_jobs).toBe(6);
      expect((await runner.getPlanProgress("wind"))?.halted).toMatchObject({ reason: "budget_exhausted" });

      // Finished work stays integrable and the plan stays cancellable.
      const stage = await runner.integrate({ action: "stage", plan_id: "wind" });
      expect(stage.stage).toMatchObject({ ok: true });
      const apply = await runner.integrate({ action: "apply", integration_id: stage.integration_id });
      expect(apply.apply).toMatchObject({ applied: true });
      await expect(runner.cancelPlan("wind")).resolves.toMatchObject({ plan_id: "wind", paused_auto_advance: true });

      const kinds = await timelineKinds("wind");
      expect(kinds).toEqual(expect.arrayContaining(["budget_wind_down", "admission_denied", "plan_halted", "integration_staged", "integration_applied"]));
      const events = (await readPlanTimeline({ planId: "wind", plansDir: plansDir() })).events;
      expect(events.filter((event) => event.kind === "budget_wind_down")).toHaveLength(1);
      expect(events.filter((event) => event.kind === "plan_halted")).toEqual([expect.objectContaining({ reason: "budget_exhausted" })]);
      // Once the exhausted budget halted the plan, later refusals are journaled as halted-plan denials carrying the typed code.
      const denials = events.filter((event) => event.kind === "admission_denied");
      expect(denials.map((event) => event.reason)).toEqual(expect.arrayContaining(["budget_wind_down", "plan_halted"]));
      expect(denials.filter((event) => event.reason === "plan_halted").every((event) => event.error_code === "BUDGET_EXHAUSTED")).toBe(true);
    }, 30_000);

    it("counts an idempotent replay once, including a concurrent duplicate", async () => {
      savePlan(budgetPlan("replay", { max_jobs: 5, wind_down_ratio: 0.9 }, nodeIds("a", "b")));
      const [first, duplicate] = await Promise.all([
        runner.run({ plan_id: "replay", subtask_id: "a", client_request_id: "req-1" }),
        runner.run({ plan_id: "replay", subtask_id: "a", client_request_id: "req-1" }),
      ]);
      expect(duplicate.job_id).toBe(first.job_id);
      const again = await runner.run({ plan_id: "replay", subtask_id: "a", client_request_id: "req-1" });
      expect(again.job_id).toBe(first.job_id);
      expect((await persisted("replay")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [first.job_id] });
      // A different request is a different admission.
      await runner.run({ plan_id: "replay", subtask_id: "b", client_request_id: "req-2" });
      expect((await persisted("replay")).budget_usage?.admitted_jobs).toBe(2);
    });

    it("gives back the admission of a run refused before its job was queued", async () => {
      savePlan(budgetPlan("rollback", { max_jobs: 5, wind_down_ratio: 0.9 }, nodeIds("a")));
      await expect(runner.run({ plan_id: "rollback", subtask_id: "a", prompt: "x", cwd: join(root, "missing-dir") })).rejects.toBeDefined();
      expect((await persisted("rollback")).budget_usage?.admitted_jobs ?? 0).toBe(0);
      await runner.run({ plan_id: "rollback", subtask_id: "a" });
      expect((await persisted("rollback")).budget_usage?.admitted_jobs).toBe(1);
    });

    it("pauses auto_advance in wind-down (no new node starts) and halts the plan once the budget is spent", async () => {
      savePlan(budgetPlan("auto", { max_jobs: 2, wind_down_ratio: 0.5 }, [
        readonlyItem("root"), readonlyItem("x", { depends_on: ["root"] }), readonlyItem("y", { depends_on: ["root"] }),
      ], { auto_advance: true }));
      await runner.run({ plan_id: "auto", subtask_id: "root" });
      // The wave that root unblocks is wind-down skipped: nothing new is launched on its own.
      await waitFor(async () => (await timelineKinds("auto")).filter((kind) => kind === "admission_denied").length >= 2 || undefined, "the wind-down skips");
      expect(runner.listJobs({ planId: "auto" }).map((job) => job.subtask_id)).toEqual(["root"]);
      const denied = (await readPlanTimeline({ planId: "auto", plansDir: plansDir() })).events.filter((event) => event.kind === "admission_denied");
      expect(denied.map((event) => [event.subtask_id, event.reason]).sort()).toEqual([["x", "budget_wind_down"], ["y", "budget_wind_down"]]);

      // The host may still wrap up by hand; spending the budget then halts the plan and pauses auto_advance for good.
      await runner.run({ plan_id: "auto", subtask_id: "x" });
      const stored = await waitFor(async () => {
        const plan = await persisted("auto");
        return plan.halt_state ? plan : undefined;
      }, "the budget halt");
      expect(stored).toMatchObject({ auto_advance_paused: true, halt_state: { reason: "budget_exhausted" } });
      expect(runner.listJobs({ planId: "auto" }).map((job) => job.subtask_id).sort()).toEqual(["root", "x"]);
      await expect(runner.launchReady("auto")).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
    });

    it("tracks best-effort cost with honest coverage and refuses at 100% of max_cost_usd", async () => {
      savePlan(budgetPlan("cost", { max_cost_usd: 1, wind_down_ratio: 0.9 }, nodeIds("a", "b", "c", "d")));
      const priced = (cost: number) => script(usage({ cost_usd: cost, output_tokens: 100 }) + say("done"));
      const first = await runner.run({ plan_id: "cost", subtask_id: "a", prompt: priced(0.6) });
      expect(first.result?.usage).toMatchObject({ cost_usd: 0.6, output_tokens: 100 });
      // This CLI reported no cost at all: it is counted as uncovered, never as free.
      await runner.run({ plan_id: "cost", subtask_id: "b" });
      const partial = (await runner.getPlanProgress("cost"))?.budget;
      expect(partial).toMatchObject({ state: "ok", cost_coverage: "partial", jobs_with_cost: 1, jobs_without_cost: 1, used: { cost_usd: 0.6 } });

      await runner.run({ plan_id: "cost", subtask_id: "c", prompt: priced(0.5) });
      expect((await runner.getPlanProgress("cost"))?.budget).toMatchObject({
        state: "exhausted", triggering_metric: "cost_usd", cost_coverage: "partial", used: { cost_usd: 1.1 },
      });
      await expect(runner.run({ plan_id: "cost", subtask_id: "d" })).rejects.toMatchObject({
        code: "BUDGET_EXHAUSTED", details: { triggering_metric: "cost_usd", budget: { cost_coverage: "partial" } },
      });
    });
  });

  describe("consecutive-failure circuit breaker", () => {
    const failing = (code = 1) => script(`process.exit(${code});`);

    it("halts the plan after two consecutive non-throttle failures; throttles do not count and a success resets the count", async () => {
      savePlan({
        plan_id: "kill", cwd: repo, kill_after_consecutive_failures: 2, auto_advance: false,
        items: ["f1", "f2", "f3", "throttled", "fine", "after"].map((id) => readonlyItem(id)),
      });
      expect(await runner.run({ plan_id: "kill", subtask_id: "f1", prompt: failing() })).toMatchObject({ status: "failed", error: { code: "NON_ZERO_EXIT" } });
      expect((await persisted("kill")).budget_usage?.consecutive_failures).toBe(1);

      // A provider throttle says nothing about the work: the count stays where it was.
      const throttled = await runner.run({ plan_id: "kill", subtask_id: "throttled", prompt: failing(RATE_LIMITED_EXIT) });
      expect(throttled).toMatchObject({ status: "failed", error: { code: "RATE_LIMITED" } });
      expect((await persisted("kill")).budget_usage?.consecutive_failures).toBe(1);

      // A completed job resets it, so one more failure is still below the threshold.
      await runner.run({ plan_id: "kill", subtask_id: "fine" });
      expect((await persisted("kill")).budget_usage?.consecutive_failures).toBe(0);
      await runner.run({ plan_id: "kill", subtask_id: "f2", prompt: failing() });
      expect((await persisted("kill")).halt_state).toBeUndefined();
      expect((await persisted("kill")).budget_usage?.consecutive_failures).toBe(1);

      // The second failure in a row trips the breaker.
      await runner.run({ plan_id: "kill", subtask_id: "f3", prompt: failing() });
      const halted = await persisted("kill");
      expect(halted.halt_state).toMatchObject({
        reason: "consecutive_failures", threshold: 2, count: 2, next_step: "ask_user", failing_job_ids: expect.any(Array),
      });
      expect(halted.halt_state?.failing_job_ids).toHaveLength(2);
      expect(halted.auto_advance_paused).toBe(true);
      expect((await runner.getPlanProgress("kill"))?.halted).toMatchObject({ reason: "consecutive_failures" });

      // Direct runs and batch launches are refused with a typed, non-retryable error.
      await expect(runner.run({ plan_id: "kill", subtask_id: "after" })).rejects.toMatchObject({
        code: "PLAN_HALTED", retryable: false, details: { plan_id: "kill", next_step: "ask_user", halt_state: { reason: "consecutive_failures" } },
      });
      await expect(runner.launchReady("kill")).rejects.toMatchObject({ code: "PLAN_HALTED" });
      expect(runner.listJobs({ planId: "kill" }).map((job) => job.subtask_id)).not.toContain("after");
      const halts = (await readPlanTimeline({ planId: "kill", plansDir: plansDir() })).events.filter((event) => event.kind === "plan_halted");
      expect(halts).toEqual([expect.objectContaining({ reason: "consecutive_failures" })]);
    });

    it("does not stop an auto_advance plan from being cancelled or integrated after the halt", async () => {
      savePlan({
        plan_id: "kill-auto", cwd: repo, kill_after_consecutive_failures: 1, auto_advance: true,
        items: [writeItem("w"), readonlyItem("boom"), readonlyItem("next", { depends_on: ["boom"] })],
      });
      await buildFeature("kill-auto", "w");
      await runner.run({ plan_id: "kill-auto", subtask_id: "boom", prompt: failing() });
      const halted = await persisted("kill-auto");
      expect(halted).toMatchObject({ auto_advance_paused: true, halt_state: { reason: "consecutive_failures", threshold: 1 } });
      const stage = await runner.integrate({ action: "stage", plan_id: "kill-auto" });
      expect(stage.stage).toMatchObject({ ok: true });
      await expect(runner.integrate({ action: "discard", integration_id: stage.integration_id })).resolves.toBeDefined();
      await expect(runner.cancelPlan("kill-auto")).resolves.toMatchObject({ paused_auto_advance: true });
    });
  });

  describe("tournament approach angles", () => {
    const judgeItem = (extra: Partial<StoredPlanItem> = {}): StoredPlanItem => readonlyItem("pick.judge", {
      tournament_group: "pick", is_judge: true, judge_candidates: ["pick@1", "pick@2"], depends_on: ["pick@1", "pick@2"], output: "judge",
      prompt: script(say(fence({
        winner: "A", ranking: ["A", "B"],
        per_candidate: {
          A: { spec_compliance: 8, correctness: 8, risk: 2, test_evidence: "none" },
          B: { spec_compliance: 5, correctness: 5, risk: 4, test_evidence: "none" },
        },
      }))),
      ...extra,
    });

    async function directoryText(directory: string): Promise<string> {
      const parts: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        parts.push(entry.isDirectory() ? await directoryText(path) : await readFile(path, "utf8"));
      }
      return parts.join("\n");
    }

    const ANGLE_ONE = "ANGLE-ONE minimise the diff";
    const ANGLE_TWO = "ANGLE-TWO rewrite for clarity";

    it("gives each candidate its own angle in its prompt and the blind judge none, even when the judge row carries one", async () => {
      savePlan({
        plan_id: "angles", cwd: repo,
        items: [
          writeItem("pick@1", { tournament_group: "pick", candidate_index: 1, approach_angle: ANGLE_ONE, prompt: script(writeFileCode("answer.txt", "first\n") + say("one")) }),
          writeItem("pick@2", { tournament_group: "pick", candidate_index: 2, approach_angle: ANGLE_TWO, prompt: script(writeFileCode("answer.txt", "second\n") + say("two")) }),
          // Defensive: even a judge row that somehow carries an angle must never pass it on.
          judgeItem({ approach_angle: "LEAKED-JUDGE-ANGLE" }),
        ],
      });
      await runner.run({ plan_id: "angles", subtask_id: "pick@1" });
      await runner.run({ plan_id: "angles", subtask_id: "pick@2" });
      const [first, second] = invocations.map((invocation) => invocation.prompt);
      expect(first).toContain(`${ANGLE_HEADING}${ANGLE_ONE}`);
      expect(first).not.toContain(ANGLE_TWO);
      expect(second).toContain(`${ANGLE_HEADING}${ANGLE_TWO}`);
      expect(second).not.toContain(ANGLE_ONE);

      const judge = await runner.run({ plan_id: "angles", subtask_id: "pick.judge" });
      expect(judge).toMatchObject({ status: "completed", result: { contract: "valid" } });
      const judgePrompt = invocations.at(-1)!.prompt;
      for (const angle of [ANGLE_ONE, ANGLE_TWO, "LEAKED-JUDGE-ANGLE", "Approach angle"]) {
        expect(judgePrompt).not.toContain(angle);
        expect(invocations.at(-1)!.systemContext ?? "").not.toContain(angle);
      }
      // Nor does anything the judge reads from disk.
      const bundle = await directoryText(join(judge.log_path, "judge"));
      for (const angle of [ANGLE_ONE, ANGLE_TWO, "LEAKED-JUDGE-ANGLE"]) expect(bundle).not.toContain(angle);
    });

    it("drops the caller's system_context for a blind judge with a warning, and inlines scrubbed patch excerpts", async () => {
      const callerContext = "CALLER-CONTEXT pick@1 is the claude candidate";
      savePlan({
        plan_id: "judge-context", cwd: repo,
        items: [
          writeItem("pick@1", { tournament_group: "pick", candidate_index: 1, approach_angle: ANGLE_ONE,
            prompt: script(writeFileCode("answer.txt", `first ${ANGLE_ONE}\n`) + say("one")) }),
          writeItem("pick@2", { tournament_group: "pick", candidate_index: 2, approach_angle: ANGLE_TWO,
            prompt: script(writeFileCode("answer.txt", "second inline body\n") + say("two")) }),
          judgeItem(),
        ],
      });
      await runner.run({ plan_id: "judge-context", subtask_id: "pick@1" });
      await runner.run({ plan_id: "judge-context", subtask_id: "pick@2" });
      const judge = await runner.run({ plan_id: "judge-context", subtask_id: "pick.judge", system_context: callerContext });
      expect(judge).toMatchObject({ status: "completed", result: { contract: "valid" } });
      expect(judge.warnings).toContain("Ignored caller system_context for blind judge to preserve candidate anonymity.");
      const invocation = invocations.at(-1)!;
      expect(invocation.systemContext ?? "").not.toContain("CALLER-CONTEXT");
      expect(invocation.prompt).not.toContain("CALLER-CONTEXT");
      // The judge contract still reaches the judge.
      expect(invocation.systemContext ?? "").toContain("judge");
      expect(invocation.prompt).toContain('"patch_excerpt"');
      expect(invocation.prompt).toContain("+second inline body");
      expect(invocation.prompt).not.toContain(ANGLE_ONE);

      // A non-judge run keeps its caller context untouched (negative control).
      savePlan({ plan_id: "plain-context", cwd: repo, items: [readonlyItem("look")] });
      const plain = await runner.run({ plan_id: "plain-context", subtask_id: "look", system_context: callerContext });
      expect(plain.warnings ?? []).not.toContain("Ignored caller system_context for blind judge to preserve candidate anonymity.");
      expect(invocations.at(-1)!.systemContext).toContain(callerContext);
    });

    it("carries angles from the planner through the ledger onto candidate nodes only", async () => {
      const config = new ConfigManager({ userPath: join(root, "override.toml") }).reloadIfChanged();
      const preview = buildPlanPreview({
        config, subtasks: [{ id: "solve", task_type: "implementation", prompt: script(say("ok")), candidates: 2, angles: [ANGLE_ONE, ANGLE_TWO] }],
      });
      const angleByNode = Object.fromEntries(preview.items.map((item) => [item.id, item.approach_angle]));
      expect(angleByNode).toMatchObject({ "solve@1": ANGLE_ONE, "solve@2": ANGLE_TWO });
      expect(angleByNode["solve.judge"]).toBeUndefined();

      await runner.savePlanDurable({ ...preview, cwd: repo } as unknown as StoredPlan);
      const stored = await persisted(preview.plan_id);
      expect(stored.nodes["solve@1"].approach_angle).toBe(ANGLE_ONE);
      expect(stored.nodes["solve@2"].approach_angle).toBe(ANGLE_TWO);
      expect(stored.nodes["solve.judge"].approach_angle).toBeUndefined();
      // A restarted server rebuilds the plan from the ledger and still steers the candidate.
      await runner.shutdown();
      runner = await makeRunner();
      const job = await runner.run({ plan_id: preview.plan_id, subtask_id: "solve@2", cwd: repo });
      expect(job.status).toBe("completed");
      expect(invocations.at(-1)!.prompt).toContain(`${ANGLE_HEADING}${ANGLE_TWO}`);
    });
  });

  describe("record_verification hardening", () => {
    it("refuses status passed with a non-zero exit_code on every target and records nothing", async () => {
      savePlan({ plan_id: "ver-contra", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("ver-contra");
      const stage = await runner.integrate({ action: "stage", plan_id: "ver-contra" });
      for (const target of [{ job_ids: [job.job_id] }, { integration_id: stage.integration_id }]) {
        await expect(runner.integrate({ action: "record_verification", ...target, status: "passed", check_id: "npm-test", exit_code: 1 }))
          .rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("contradicts exit_code 1") });
      }
      expect(runner.getJob(job.job_id)?.verification).toBeUndefined();
      expect((await persisted("ver-contra")).integrations?.[0].verification).toBeUndefined();
      // The honest record of a non-zero exit is "failed".
      await expect(runner.integrate({ action: "record_verification", job_ids: [job.job_id], status: "failed", check_id: "npm-test", exit_code: 1 }))
        .resolves.toMatchObject({ verification: { status: "failed", exit_code: 1 } });
    });

    it("refuses one explicit candidate_sha for jobs that captured different commits", async () => {
      savePlan({ plan_id: "ver-multi", cwd: repo, items: [writeItem("one"), writeItem("two")] });
      const one = await buildFeature("ver-multi", "one", "one.txt", "1\n");
      const two = await buildFeature("ver-multi", "two", "two.txt", "2\n");
      expect(one.worktree?.result_commit).not.toBe(two.worktree?.result_commit);
      await expect(runner.integrate({
        action: "record_verification", job_ids: [one.job_id, two.job_id], status: "passed", check_id: "npm-test",
        candidate_sha: one.worktree!.result_commit,
      })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("captured commits differ") });
      expect(runner.getJob(one.job_id)?.verification).toBeUndefined();
      expect(runner.getJob(two.job_id)?.verification).toBeUndefined();
    });

    it("refuses a delegated source that ran unsandboxed, or that started before the candidate it would vouch for", async () => {
      savePlan({
        plan_id: "deleg-hard", cwd: repo,
        items: [writeItem("build"), readonlyItem("inspect", { depends_on: ["build"], cwd_from: "build", role: "testing", prompt: script(say("tests green")) })],
      });
      const build = await buildFeature("deleg-hard", "build");
      const inspect = await runner.run({ plan_id: "deleg-hard", subtask_id: "inspect" });
      expect(inspect).toMatchObject({ status: "completed", role: "testing" });
      // A continuation reuses the worktree: the same directory now holds a NEWER candidate than the inspect job saw.
      const rebuilt = await runner.run({
        continue_from_job_id: build.job_id, prompt: script(writeFileCode("second.txt", "second\n") + say("rebuilt")),
      });
      expect(rebuilt).toMatchObject({ status: "completed", worktree: { path: build.worktree!.path } });
      expect(rebuilt.worktree?.result_commit).not.toBe(build.worktree?.result_commit);
      const base = { action: "record_verification", job_ids: [rebuilt.job_id], status: "passed", check_id: "sandbox-tests" } as const;
      await expect(runner.integrate({ ...base, source_job_id: inspect.job_id })).rejects.toMatchObject({
        code: "INVALID_INPUT", message: expect.stringContaining("started before the verified artifact was produced"),
      });

      // An unsandboxed testing job in the very same checkout proves nothing about a sandbox.
      const tester = await runner.run({
        continue_from_job_id: rebuilt.job_id, role: "testing", prompt: script(say("ran the tests")),
      });
      expect(tester).toMatchObject({ status: "completed", security_guarantee: "unsandboxed", effective_cwd: expect.stringContaining(build.worktree!.path) });
      await expect(runner.integrate({ ...base, source_job_id: tester.job_id })).rejects.toMatchObject({
        code: "INVALID_INPUT", message: expect.stringContaining("ran unsandboxed"),
      });
      expect(runner.getJob(rebuilt.job_id)?.verification).toBeUndefined();
    });

    it("enforces the allowed roots for every repository the evidence concerns, and a target_cwd that is not that repository", async () => {
      savePlan({ plan_id: "ver-roots", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("ver-roots");
      const stage = await runner.integrate({ action: "stage", plan_id: "ver-roots" });
      const elsewhere = join(root, "elsewhere");
      await mkdir(elsewhere);
      // A server whose roots exclude the candidate's repository records nothing, for jobs and for a staged tree alike.
      const confined = await makeRunner("", { allowedRoots: [elsewhere] });
      for (const target of [{ job_ids: [job.job_id] }, { integration_id: stage.integration_id }]) {
        await expect(confined.integrate({ action: "record_verification", ...target, status: "passed", check_id: "npm-test" }))
          .rejects.toMatchObject({ code: "INVALID_CWD" });
      }
      expect((await readStoredVerification(job.log_path))).toBeUndefined();

      // A target_cwd naming another repository (even inside the roots) is not the repository the evidence concerns.
      const other = join(root, "other-repo");
      await mkdir(other);
      git(other, "init", "-q");
      await writeFile(join(other, "x.txt"), "x\n");
      git(other, "add", ".");
      git(other, "commit", "-qm", "Initial");
      for (const target of [{ job_ids: [job.job_id] }, { integration_id: stage.integration_id }]) {
        await expect(runner.integrate({ action: "record_verification", ...target, status: "passed", check_id: "npm-test", target_cwd: other }))
          .rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("target_cwd is not the repository") });
      }
      // The repository itself is accepted.
      await expect(runner.integrate({
        action: "record_verification", integration_id: stage.integration_id, status: "passed", check_id: "npm-test", target_cwd: repo,
      })).resolves.toMatchObject({ verification: { status: "passed", source: "host" } });
    });

    async function readStoredVerification(logPath: string): Promise<unknown> {
      return (JSON.parse(await readFile(join(logPath, "meta.json"), "utf8")) as { verification?: unknown }).verification;
    }

    it("refuses apply with VERIFICATION_REQUIRED when the target HEAD moved after the verified staging", async () => {
      runner = await makeRunner("require_verified_apply = true");
      savePlan({ plan_id: "ver-drift", cwd: repo, items: [writeItem("feat")] });
      await buildFeature("ver-drift");
      const stage = await runner.integrate({ action: "stage", plan_id: "ver-drift" });
      await runner.integrate({ action: "record_verification", integration_id: stage.integration_id, status: "passed", check_id: "npm-test" });
      // A clean base drift: the target gains a commit the verification never saw.
      await writeFile(join(repo, "drift.txt"), "drift\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "Drift");
      const head = git(repo, "rev-parse", "HEAD");
      await expect(runner.integrate({ action: "apply", integration_id: stage.integration_id })).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", message: expect.stringContaining("HEAD moved"),
      });
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      const denied = (await readPlanTimeline({ planId: "ver-drift", plansDir: plansDir() })).events.filter((event) => event.kind === "integration_denied");
      expect(denied.at(-1)).toMatchObject({ integration_id: stage.integration_id, error_code: "VERIFICATION_REQUIRED", reason: "base_moved" });
    });

    it("reads the stage from disk: a failure another process recorded is observed by apply immediately", async () => {
      runner = await makeRunner("require_verified_apply = true");
      savePlan({ plan_id: "ver-cross", cwd: repo, items: [writeItem("feat")] });
      await buildFeature("ver-cross");
      const stage = await runner.integrate({ action: "stage", plan_id: "ver-cross" });
      await runner.integrate({ action: "record_verification", integration_id: stage.integration_id, status: "passed", check_id: "npm-test" });
      // Another server process (sharing the runs directory) revokes the pass; this process still caches the passing stage.
      const other = await makeRunner("require_verified_apply = true");
      await other.integrate({ action: "record_verification", integration_id: stage.integration_id, status: "failed", check_id: "npm-test", exit_code: 1 });
      await expect(runner.integrate({ action: "apply", integration_id: stage.integration_id })).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", details: { current_verification: "failed" },
      });
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("clears a node's verification on a rerun, and a failed staged check revokes an earlier staged pass", async () => {
      savePlan({ plan_id: "ver-rerun", cwd: repo, items: [writeItem("feat")] });
      const first = await buildFeature("ver-rerun");
      await runner.integrate({ action: "record_verification", job_ids: [first.job_id], status: "passed", check_id: "npm-test" });
      expect((await runner.getPlanProgress("ver-rerun"))?.unverified).toEqual([]);
      // The rerun is a new, unverified attempt: the older pass never hides it.
      const second = await buildFeature("ver-rerun", "feat", "feature.txt", "second\n");
      expect((await persisted("ver-rerun")).nodes.feat.state.verification_status).toBeUndefined();
      expect((await runner.getPlanProgress("ver-rerun"))?.unverified).toEqual(["feat"]);
      // A late verification of the OLD attempt cannot stamp the new one.
      await runner.integrate({ action: "record_verification", job_ids: [first.job_id], status: "passed", check_id: "late" });
      expect((await runner.getPlanProgress("ver-rerun"))?.unverified).toEqual(["feat"]);

      const stage = await runner.integrate({ action: "stage", plan_id: "ver-rerun" });
      const stageId = stage.integration_id!;
      await runner.integrate({ action: "record_verification", integration_id: stageId, status: "passed", check_id: "npm-test" });
      expect((await runner.getPlanProgress("ver-rerun"))?.unverified).toEqual([]);
      await runner.integrate({ action: "record_verification", integration_id: stageId, status: "failed", check_id: "npm-test", exit_code: 1 });
      expect((await runner.getPlanProgress("ver-rerun"))?.unverified).toEqual(["feat"]);
      expect((await persisted("ver-rerun")).nodes.feat.state.verification_status).toBe("failed");
      expect(second.status).toBe("completed");
    });
  });

  describe("plan admission of continuations and failed launches", () => {
    it("binds a bare continuation to its parent's plan budget and counts it there", async () => {
      savePlan({ plan_id: "cont-budget", cwd: repo, budget_policy: { max_jobs: 2, wind_down_ratio: 0.9 }, items: [readonlyItem("a")] });
      const parent = await runner.run({ plan_id: "cont-budget", subtask_id: "a" });
      expect((await persisted("cont-budget")).budget_usage?.admitted_jobs).toBe(1);
      // No plan_id on the call: the parent's plan still counts it (before the fix this admission was never counted).
      const continued = await runner.run({ continue_from_job_id: parent.job_id, prompt: script(say("again")) });
      expect(continued).toMatchObject({ status: "completed", plan_id: "cont-budget" });
      expect((await persisted("cont-budget")).budget_usage).toMatchObject({ admitted_jobs: 2 });
      await expect(runner.run({ continue_from_job_id: continued.job_id, prompt: script(say("third")) })).rejects.toMatchObject({
        code: "BUDGET_EXHAUSTED", details: { plan_id: "cont-budget" },
      });
      expect((await persisted("cont-budget")).budget_usage?.admitted_jobs).toBe(2);
    });

    it("refuses a bare continuation of a job whose plan was halted", async () => {
      savePlan({
        plan_id: "cont-halt", cwd: repo, kill_after_consecutive_failures: 1, auto_advance: false,
        items: [readonlyItem("ok"), readonlyItem("boom")],
      });
      const parent = await runner.run({ plan_id: "cont-halt", subtask_id: "ok" });
      await runner.run({ plan_id: "cont-halt", subtask_id: "boom", prompt: script("process.exit(1);") });
      expect((await persisted("cont-halt")).halt_state).toMatchObject({ reason: "consecutive_failures" });
      await expect(runner.run({ continue_from_job_id: parent.job_id, prompt: script(say("again")) })).rejects.toMatchObject({
        code: "PLAN_HALTED", details: { plan_id: "cont-halt", next_step: "ask_user" },
      });
    });

    it("gives back the admission of a run refused after it was reserved, without leaving a false budget halt", async () => {
      savePlan({
        plan_id: "late-refusal", cwd: repo, budget_policy: { max_jobs: 2, wind_down_ratio: 0.9 }, auto_advance: false,
        items: [writeItem("w1", { isolation: "shared" }), writeItem("w2", { isolation: "shared" })],
      });
      // The first shared write holds the checkout; the second is refused AFTER its admission was counted.
      const holder = await runner.run({ plan_id: "late-refusal", subtask_id: "w1", async: true, prompt: script("setTimeout(() => {}, 1500);") });
      await expect(runner.run({ plan_id: "late-refusal", subtask_id: "w2", prompt: script(say("never")) })).rejects.toMatchObject({
        code: "CONCURRENCY_LIMIT",
      });
      const stored = await persisted("late-refusal");
      expect(stored.budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [holder.job_id] });
      expect(stored.halt_state).toBeUndefined();
      expect((await runner.getPlanProgress("late-refusal"))?.budget).toMatchObject({ state: "ok", used: { jobs: 1 } });
      await runner.cancelJob(holder.job_id);
    });

    it("probes a halted plan for a batch launch without writing to its ledger", async () => {
      savePlan({
        plan_id: "probe", cwd: repo, kill_after_consecutive_failures: 1, auto_advance: false,
        items: [readonlyItem("boom"), readonlyItem("later")],
      });
      await runner.run({ plan_id: "probe", subtask_id: "boom", prompt: script("process.exit(1);") });
      const before = await persisted("probe");
      await expect(runner.launchReady("probe")).rejects.toMatchObject({ code: "PLAN_HALTED" });
      const after = await persisted("probe");
      expect(after.budget_usage).toEqual(before.budget_usage);
      expect(after.updated_at).toBe(before.updated_at);
      expect(runner.listJobs({ planId: "probe" }).map((job) => job.subtask_id)).toEqual(["boom"]);
    });

    it("answers a retry that carries an already admitted client_request_id with that admission's job", async () => {
      savePlan({ plan_id: "dedupe", cwd: repo, budget_policy: { max_jobs: 5, wind_down_ratio: 0.9 }, items: [readonlyItem("a")] });
      const first = await runner.run({ plan_id: "dedupe", subtask_id: "a", client_request_id: "req-cross" });
      // Another server process (empty request memory) sees the same request ID: the durable ledger answers with the first job.
      const other = await makeRunner();
      const again = await other.run({ plan_id: "dedupe", subtask_id: "a", client_request_id: "req-cross" });
      expect(again.job_id).toBe(first.job_id);
      expect((await persisted("dedupe")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [first.job_id] });
      expect(other.listJobs({ planId: "dedupe" }).filter((job) => job.job_id !== first.job_id)).toEqual([]);
    });

    it("keeps a continuation an attempt of its parent's node and role, also inside a task (context_id)", async () => {
      const again = script(say("again"));
      for (const [planId, contextId] of [["cont-node", undefined], ["cont-task", "task-1"]] as const) {
        savePlan({
          plan_id: planId, cwd: repo, ...(contextId ? { context_id: contextId } : {}),
          items: [readonlyItem("audit", { role: "review", model: "claude-opus-5-5", effort: "medium" }), readonlyItem("other")],
        });
        const parent = await runner.run({ plan_id: planId, subtask_id: "audit" });
        expect(parent).toMatchObject({ status: "completed", role: "review", subtask_id: "audit" });
        // With and without naming the task: the same plan node, the same role, recorded on the job and in the ledger.
        const calls = [{}, ...(contextId ? [{ context_id: contextId }] : [])];
        for (const call of calls) {
          const continued = await runner.run({ continue_from_job_id: parent.job_id, prompt: again, ...call });
          expect(continued, JSON.stringify(call)).toMatchObject({
            status: "completed", plan_id: planId, subtask_id: "audit", role: "review", model: "claude-opus-5-5", effort: "medium",
          });
          expect((await persisted(planId)).nodes.audit.state).toMatchObject({ status: "completed", latest_job_id: continued.job_id });
        }
        expect((await persisted(planId)).nodes.other.state.latest_job_id).toBeUndefined();
      }
    });

    it("judges a continuation on the role it continues: another role is refused, and the role floor still binds a weaker effort", async () => {
      const again = script(say("again"));
      savePlan({
        plan_id: "cont-role", cwd: repo, context_id: "task-role",
        items: [readonlyItem("audit", { role: "review", model: "claude-opus-5-5", effort: "medium" })],
      });
      const parent = await runner.run({ plan_id: "cont-role", subtask_id: "audit" });
      const continuation = { continue_from_job_id: parent.job_id, prompt: again };

      // A role that is not the continued work's own would swap the floor the route is judged against.
      for (const role of ["implementation", "docs"]) {
        await expect(runner.run({ ...continuation, role }), role).rejects.toMatchObject({ code: "INVALID_INPUT", details: { missing: ["role"] } });
      }
      // The review floor needs at least medium effort; a continuation cannot shed the role to get under it.
      await expect(runner.run({ ...continuation, effort: "low" })).rejects.toMatchObject({
        code: "CAPABILITY_MISMATCH", retryable: false, details: { role: "review", model: "claude-opus-5-5", effort: "low", role_floor: [expect.stringContaining("effort low")] },
      });
      expect(runner.listJobs({ planId: "cont-role" }).map((job) => job.job_id)).toEqual([parent.job_id]);

      // Negative controls: the same role under an alias is the same role, and a job that never had a role has no floor to keep.
      expect(await runner.run({ ...continuation, role: "code_review" })).toMatchObject({ status: "completed", role: "review" });
      const plain = await runner.run({ cwd: repo, mode: "readonly", model: "claude-opus-5-5", effort: "medium", prompt: again });
      expect(plain.role).toBeUndefined();
      expect(await runner.run({ continue_from_job_id: plain.job_id, effort: "low", prompt: again })).toMatchObject({ status: "completed", effort: "low" });
    });

    it("judges a continuation that names plan_id without subtask_id on its node's saved role when the parent record has none", async () => {
      const again = script(say("again"));
      const planOf = (audit: Partial<StoredPlanItem>): StoredPlan => ({
        plan_id: "cont-floor", cwd: repo,
        items: [readonlyItem("audit", { model: "claude-opus-5-5", effort: "medium", ...audit }), readonlyItem("other")],
      });
      savePlan(planOf({}));
      const parent = await runner.run({ plan_id: "cont-floor", subtask_id: "audit" });
      expect(parent).toMatchObject({ status: "completed", subtask_id: "audit" });
      expect(parent.role).toBeUndefined();
      // The saved node is a review now; the parent's record was written before and names no role.
      savePlan(planOf({ task_type: "review" }));
      await runner.getPersistedPlan("cont-floor");
      // The plan has two nodes and the call names none: the node is the parent's, and its saved role still binds the route.
      const continuation = { plan_id: "cont-floor", continue_from_job_id: parent.job_id, prompt: again };

      await expect(runner.run({ ...continuation, effort: "low" })).rejects.toMatchObject({
        code: "CAPABILITY_MISMATCH", retryable: false, details: { role: "review", model: "claude-opus-5-5", effort: "low", role_floor: [expect.stringContaining("effort low")] },
      });
      await expect(runner.run({ ...continuation, role: "docs" })).rejects.toMatchObject({ code: "INVALID_INPUT", details: { missing: ["role"] } });
      expect(runner.listJobs({ planId: "cont-floor" }).map((job) => job.job_id)).toEqual([parent.job_id]);

      // Negative control: at an effort the review floor allows it runs as that node's attempt, under that node's role.
      expect(await runner.run(continuation)).toMatchObject({ status: "completed", subtask_id: "audit", role: "review", effort: "medium" });
    });
  });

  describe("route admission on the effort the CLI really runs at", () => {
    const NEON = "agy-gemini-4-neon";
    /** The catalog's Antigravity model under a CLI model name that pins `suffix` as its effort. */
    const pinnedNeon = (suffix: string) => `\n[models.${JSON.stringify(NEON)}]\ncli_model = "gemini-4-neon-${suffix}"`;
    const onNeon = (effort: string) => ({ cwd: repo, mode: "readonly" as const, model: NEON, effort, prompt: script(say("ok")) });
    async function restartWith(config: string): Promise<void> {
      await runner.shutdown();
      runner = await makeRunner(config);
    }

    it("holds defaults.max_effort against the effort an Antigravity model name pins, whatever effort the call names", async () => {
      await restartWith(`max_effort = "medium"${pinnedNeon("high")}`);
      for (const effort of ["low", "medium"]) {
        await expect(runner.run(onNeon(effort)), effort).rejects.toMatchObject({
          code: "CAPABILITY_MISMATCH", retryable: false,
          details: { model: NEON, effort: "high", policy: [expect.objectContaining({ policy: "max_effort" })] },
        });
      }
      expect(runner.listJobs()).toEqual([]);
      expect(invocations).toEqual([]);

      // Negative controls: a pinned effort within the ceiling runs, and so does the same model without a suffix at an allowed effort.
      await restartWith(`max_effort = "medium"${pinnedNeon("low")}`);
      expect(await runner.run(onNeon("medium"))).toMatchObject({ status: "completed", model: NEON });
      await restartWith('max_effort = "medium"');
      expect(await runner.run(onNeon("medium"))).toMatchObject({ status: "completed", model: NEON });
      // Only Antigravity reads the suffix: on another driver the catalog effort is the one that runs.
      await restartWith('max_effort = "medium"\n[models."claude-opus-5-5"]\ncli_model = "claude-opus-5-5-high"');
      expect(await runner.run({ ...onNeon("medium"), model: "claude-opus-5-5" })).toMatchObject({ status: "completed", effort: "medium" });
    });

    it("holds a role's effort floor against the pinned effort, so a suffix cannot run a verdict role below it", async () => {
      // The call names an effort that meets the review floor; the model name would run it at low.
      await restartWith(pinnedNeon("low"));
      await expect(runner.run({ ...onNeon("high"), role: "review" })).rejects.toMatchObject({
        code: "CAPABILITY_MISMATCH", retryable: false,
        details: { role: "review", model: NEON, effort: "low", role_floor: [expect.stringContaining("effort low")] },
      });
      expect(invocations).toEqual([]);

      // Negative control: pinned at an effort that meets the floor, the same role runs even though the call names a lower one.
      await restartWith(pinnedNeon("high"));
      expect(await runner.run({ ...onNeon("high"), role: "review" })).toMatchObject({ status: "completed", role: "review", model: NEON });
    });
  });

  describe("tournament angles with upstream packets and blind judging", () => {
    const ANGLE = "ANGLE-ONE minimise the diff";
    const OTHER_ANGLE = "ANGLE-TWO rewrite for clarity";

    it("still gives a candidate its angle when an upstream inputs packet exists, and scrubs an echoed angle from the judge's evidence", async () => {
      const judgeRow = readonlyItem("pick.judge", {
        tournament_group: "pick", is_judge: true, judge_candidates: ["pick@1", "pick@2"], depends_on: ["pick@1", "pick@2"], output: "judge",
        prompt: script(say(fence({
          winner: "A", ranking: ["A", "B"],
          per_candidate: {
            A: { spec_compliance: 8, correctness: 8, risk: 2, test_evidence: "none" },
            B: { spec_compliance: 5, correctness: 5, risk: 4, test_evidence: "none" },
          },
        }))),
      });
      savePlan({
        plan_id: "angle-packet", cwd: repo,
        items: [
          readonlyItem("upstream", { prompt: script(say("UPSTREAM-FINDINGS: use the cache")) }),
          // The candidate echoes its raw angle into the patch it produces.
          writeItem("pick@1", {
            tournament_group: "pick", candidate_index: 1, approach_angle: ANGLE, depends_on: ["upstream"], inputs: [{ from: "upstream", part: "summary" }],
            prompt: script(writeFileCode("answer.txt", `${ANGLE}\n`) + say(`I followed: ${ANGLE}`)),
          }),
          writeItem("pick@2", {
            tournament_group: "pick", candidate_index: 2, approach_angle: OTHER_ANGLE, depends_on: ["upstream"], inputs: [{ from: "upstream", part: "summary" }],
            prompt: script(writeFileCode("answer.txt", "second\n") + say("two")),
          }),
          judgeRow,
        ],
      });
      await runner.run({ plan_id: "angle-packet", subtask_id: "upstream" });
      await runner.run({ plan_id: "angle-packet", subtask_id: "pick@1" });
      await runner.run({ plan_id: "angle-packet", subtask_id: "pick@2" });
      const [, first, second] = invocations.map((invocation) => invocation.prompt);
      for (const [prompt, angle] of [[first, ANGLE], [second, OTHER_ANGLE]] as const) {
        expect(prompt).toContain("UPSTREAM-FINDINGS: use the cache");
        expect(prompt).toContain(`${ANGLE_HEADING}${angle}`);
      }

      const judge = await runner.run({ plan_id: "angle-packet", subtask_id: "pick.judge" });
      expect(judge).toMatchObject({ status: "completed", result: { contract: "valid" } });
      const seen = [invocations.at(-1)!.prompt, invocations.at(-1)!.systemContext ?? "", await judgeDirectoryText(join(judge.log_path, "judge"))].join("\n");
      expect(seen).not.toContain(ANGLE);
      expect(seen).not.toContain(OTHER_ANGLE);
    });

    it("never hands a non-judge job's context to a blind judge, and refuses to continue one from it", async () => {
      savePlan({
        plan_id: "judge-blind", cwd: repo,
        items: [
          readonlyItem("scout", { prompt: script(say("SCOUT-NOTES")) }),
          readonlyItem("pick.judge", {
            tournament_group: "pick", is_judge: true, judge_candidates: ["pick@1"], depends_on: ["scout"], output: "judge",
          }),
        ],
      });
      const scout = await runner.run({ plan_id: "judge-blind", subtask_id: "scout" });
      await expect(runner.run({ plan_id: "judge-blind", subtask_id: "pick.judge", continue_from_job_id: scout.job_id }))
        .rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("blind judge can only continue its own") });
    });

    async function judgeDirectoryText(directory: string): Promise<string> {
      const parts: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        parts.push(entry.isDirectory() ? await judgeDirectoryText(path) : await readFile(path, "utf8"));
      }
      return parts.join("\n");
    }
  });

  describe("MCP layer of the swarm controls", () => {
    it("refuses a contradictory passed + exit_code and an off-roots target_cwd on record_verification", async () => {
      savePlan({ plan_id: "mcp-ver", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("mcp-ver");
      const call = await connectMcp(runner);
      const base = { action: "record_verification", job_ids: [job.job_id], check_id: "npm-test" };
      const contradictory = await call("orch_integrate", { ...base, status: "passed", exit_code: 1 });
      expect(contradictory).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });
      expect(contradictory.data.error.message).toContain('cannot record status "passed" with exit_code 1');
      expect(runner.getJob(job.job_id)?.verification).toBeUndefined();

      const previous = process.env.ORCH_ALLOWED_ROOTS;
      process.env.ORCH_ALLOWED_ROOTS = join(root, "elsewhere");
      try {
        const refused = await call("orch_integrate", { ...base, status: "passed", target_cwd: repo });
        expect(refused).toMatchObject({ isError: true, data: { error: { code: "INVALID_CWD" } } });
      } finally {
        if (previous === undefined) delete process.env.ORCH_ALLOWED_ROOTS;
        else process.env.ORCH_ALLOWED_ROOTS = previous;
      }
      expect(runner.getJob(job.job_id)?.verification).toBeUndefined();
    });

    it("refuses record_verification at the recursion depth limit before touching anything", async () => {
      savePlan({ plan_id: "mcp-depth", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("mcp-depth");
      const nested = await makeRunner("orch_max_depth = 1", { env: { ORCH_DEPTH: "1" } });
      const call = await connectMcp(nested);
      const reply = await call("orch_integrate", { action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: "npm-test" });
      expect(reply).toMatchObject({ isError: true, data: { error: { code: "RECURSION_BLOCKED" } } });
      expect(runner.getJob(job.job_id)?.verification).toBeUndefined();
    });

    it("keeps the verification outcome and provenance in the reply even at a tiny response budget", async () => {
      savePlan({ plan_id: "mcp-tight", cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature("mcp-tight");
      const stage = await runner.integrate({ action: "stage", plan_id: "mcp-tight" });
      const tight = await makeRunner("max_mcp_output_bytes = 1");
      const call = await connectMcp(tight);
      const reply = await call("orch_integrate", {
        action: "record_verification", integration_id: stage.integration_id, status: "passed", check_id: "npm-test", summary: "x".repeat(900),
      });
      expect(reply.isError).toBe(false);
      expect(reply.data.verification).toMatchObject({ status: "passed", source: "host" });
      expect(reply.data.error).toBeUndefined();
      expect(job.status).toBe("completed");
    });

    it("shows the same native_effort of a pinned-suffix Antigravity model in the full and the compact preview and on the job record", async () => {
      const NEON = "agy-gemini-4-neon";
      const pinned = await makeRunner(`\n[models.${JSON.stringify(NEON)}]\ncli_model = "gemini-4-neon-low"\n`);
      const call = await connectMcp(pinned);
      const subtask = { id: "design", title: "Design", task_type: "architecture", model: NEON, effort: "medium", prompt: script(say("designed")) };
      const rowOf = (data: Record<string, any>) => (data.items as Array<Record<string, any>>).find((item) => item.id === "design")!;

      const full = await call("orch_plan_preview", { cwd: repo, subtasks: [subtask] });
      expect(full.isError, full.text).toBe(false);
      expect(rowOf(full.data)).toMatchObject({ model: NEON, effort: "medium", native_effort: "low" });

      // A budget only the shed-detail steps fit in: they drop alternatives, the prompt and warnings, never native_effort.
      const tightBytes = Buffer.byteLength(full.text) - 1;
      const compactRunner = await makeRunner(`max_mcp_output_bytes = ${tightBytes}\n[models.${JSON.stringify(NEON)}]\ncli_model = "gemini-4-neon-low"\n`);
      const compact = await (await connectMcp(compactRunner))("orch_plan_preview", { cwd: repo, subtasks: [subtask] });
      expect(compact.isError, compact.text).toBe(false);
      expect(Buffer.byteLength(compact.text)).toBeLessThan(Buffer.byteLength(full.text));
      expect(rowOf(compact.data).native_effort).toBe(rowOf(full.data).native_effort);

      // The job that runs the saved row records the very same native effort, and a route that is not pinned records none.
      const job = await pinned.run({ plan_id: full.data.plan_id, subtask_id: "design", prompt: subtask.prompt });
      expect(job).toMatchObject({ status: "completed", model: NEON, effort: "medium", native_effort: rowOf(full.data).native_effort });
      expect(await readPlanTimeline({ planId: full.data.plan_id, plansDir: join(root, "runs", "plans") })).toMatchObject({
        events: expect.arrayContaining([expect.objectContaining({ kind: "job_admitted", job_id: job.job_id, effort: "medium", native_effort: "low" })]),
      });
      savePlan({ plan_id: "plain-effort", cwd: repo, items: [readonlyItem("plain")] });
      expect(await runner.run({ plan_id: "plain-effort", subtask_id: "plain" })).not.toHaveProperty("native_effort");
    }, 30_000);

    it("rejects tournament angles that are not a JSON array of non-blank strings, before any coercion", async () => {
      const call = await connectMcp(runner);
      const preview = (angles: unknown) => call("orch_plan_preview", {
        cwd: repo, subtasks: [{ id: "solve", task_type: "implementation", prompt: "Implement it", candidates: 2, angles }],
      });
      for (const angles of [["first angle", null], ["first angle", 5], ["first angle", "   "], "first angle,second angle", { 0: "first angle" }]) {
        const reply = await preview(angles);
        expect(reply, JSON.stringify(angles)).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });
        expect(reply.data.error.message).toContain("angles must be a JSON array of non-blank strings");
      }
      const workflow = await call("orch_plan_preview", { cwd: repo, workflow: { kind: "tournament", subject: "Pick", author_prompt: "Do it", candidates: 2, angles: ["one angle", null] } });
      expect(workflow).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });
    });

    it("answers a stopped plan's batch launch and status with typed, compact budget and halt markers at a tiny budget", async () => {
      savePlan({
        plan_id: "mcp-stop", cwd: repo, kill_after_consecutive_failures: 1, budget_policy: { max_jobs: 10, wind_down_ratio: 0.9 }, auto_advance: false,
        items: [readonlyItem("boom"), readonlyItem("later")],
      });
      await runner.run({ plan_id: "mcp-stop", subtask_id: "boom", prompt: script("process.exit(1);") });
      expect((await persisted("mcp-stop")).halt_state).toMatchObject({ reason: "consecutive_failures" });
      const tight = await makeRunner("max_mcp_output_bytes = 1");
      const call = await connectMcp(tight);
      const launch = await call("orch_run", { plan_id: "mcp-stop", launch: "ready" });
      expect(launch).toMatchObject({ isError: true, data: { error: { code: "PLAN_HALTED", retryable: false, details: { next_step: "ask_user" } } } });
      expect(launch.data.error.code).not.toBe("OVERSIZED");

      const status = await call("orch_status", { plan_id: "mcp-stop", wait_ms: 0 });
      expect(status.isError).toBe(false);
      expect(status.data.plan_progress).toMatchObject({
        halted: { reason: "consecutive_failures", next_step: "ask_user" }, budget: { state: "ok", cost_coverage: expect.any(String) },
      });
    });
  });

  describe("plan event journal", () => {
    it("records the whole plan flow in order, privately, with an exact cost total", async () => {
      runner = await makeRunner("require_verified_apply = true");
      savePlan({ plan_id: "journal", cwd: repo, budget_policy: { max_jobs: 10, wind_down_ratio: 0.9 }, items: [writeItem("feat")] });
      const job = await runner.run({
        plan_id: "journal", subtask_id: "feat",
        prompt: script(writeFileCode("feature.txt", "feature\n") + usage({ cost_usd: 0.25, output_tokens: 120 }) + say("built")),
      });
      expect(job.status).toBe("completed");
      await runner.integrate({ action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: "npm-test", exit_code: 0 });
      const stage = await runner.integrate({ action: "stage", plan_id: "journal" });
      const integrationId = stage.integration_id!;
      await expect(runner.integrate({ action: "apply", integration_id: integrationId })).rejects.toMatchObject({ code: "VERIFICATION_REQUIRED" });
      await runner.integrate({ action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test" });
      await runner.integrate({ action: "apply", integration_id: integrationId });
      await persisted("journal");

      const journalPath = join(plansDir(), "events", "journal.jsonl");
      expect((await stat(journalPath)).mode & 0o777).toBe(0o600);
      expect(await readdir(join(plansDir(), "events"))).toEqual(["journal.jsonl"]);

      const timeline = await readPlanTimeline({ planId: "journal", plansDir: plansDir() });
      expect(timeline).toMatchObject({ source: "event_log", truncated: false, total_cost_usd: 0.25, cost_coverage: "complete", jobs_with_cost: 1, jobs_without_cost: 0 });
      expect(timeline.events.map((event) => event.kind)).toEqual([
        "plan_created", "job_admitted", "job_finished", "verification_recorded", "integration_staged", "integration_denied",
        "verification_recorded", "integration_applied",
      ]);
      expect(timeline.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      const byKind = (kind: string) => timeline.events.filter((event) => event.kind === kind);
      expect(byKind("plan_created")[0].detail).toContain("max_jobs=10");
      expect(byKind("job_admitted")[0]).toMatchObject({ job_id: job.job_id, subtask_id: "feat", harness: "claude", model: "claude-sonnet-5-5", mode: "write" });
      expect(byKind("job_finished")[0]).toMatchObject({
        job_id: job.job_id, status: "completed", exit_code: 0, cost_usd: 0.25, output_tokens: 120, duration_ms: expect.any(Number),
      });
      expect(byKind("verification_recorded")[0]).toMatchObject({
        job_id: job.job_id, status: "passed", source: "host", check_id: "npm-test", exit_code: 0, candidate_sha: job.worktree?.result_commit,
      });
      expect(byKind("integration_staged")[0]).toMatchObject({ integration_id: integrationId });
      expect(byKind("integration_denied")[0]).toMatchObject({ integration_id: integrationId, error_code: "VERIFICATION_REQUIRED" });
      expect(byKind("verification_recorded")[1]).toMatchObject({ integration_id: integrationId, status: "passed" });
      expect(byKind("integration_applied")[0]).toMatchObject({ integration_id: integrationId });
      // Metadata only: no prompt, summary or diff reaches the journal.
      expect(await readFile(journalPath, "utf8")).not.toContain("feature.txt");

      // A discarded stage is journaled too, and a plan without a journal falls back to reconstruction instead of failing.
      savePlan({ plan_id: "journal-discard", cwd: repo, items: [writeItem("feat")] });
      await buildFeature("journal-discard");
      const second = await runner.integrate({ action: "stage", plan_id: "journal-discard" });
      await runner.integrate({ action: "discard", integration_id: second.integration_id });
      await persisted("journal-discard");
      expect(await timelineKinds("journal-discard")).toEqual([
        "plan_created", "job_admitted", "job_finished", "integration_staged", "integration_discarded",
      ]);
    });

    it("journals an auto-reroute-free failure with its error code and redacts secrets from details", async () => {
      savePlan({ plan_id: "journal-fail", cwd: repo, items: [readonlyItem("boom")] });
      const secret = "sk-ant-api03-" + "Z".repeat(40);
      const failed = await runner.run({
        plan_id: "journal-fail", subtask_id: "boom", prompt: script(`console.error(${JSON.stringify(`failed with ${secret}`)}); process.exit(1);`),
      });
      expect(failed.status).toBe("failed");
      await persisted("journal-fail");
      const events = (await readPlanTimeline({ planId: "journal-fail", plansDir: plansDir() })).events;
      expect(events.find((event) => event.kind === "job_finished")).toMatchObject({ status: "failed", error_code: "NON_ZERO_EXIT" });
      expect(await readFile(join(plansDir(), "events", "journal-fail.jsonl"), "utf8")).not.toContain(secret);
      expect((await readPlanTimeline({ planId: "journal-fail", plansDir: plansDir() })).cost_coverage).toBe("none");
    });
  });

  describe("repair round 2 hardening: stage lock, provenance, roots, ledger fail-closed and replay durability", () => {
    /** Private runner methods the regression tests drive directly (the public entry points cannot reach these states deterministically). */
    const internals = (target: OrchestratorRunner) => target as unknown as Record<string, (...args: any[]) => Promise<any>>;
    const descriptorPath = (id: string) => join(plansDir(), ".stages", `${id}.json`);
    const readDescriptor = async (id: string) => JSON.parse(await readFile(descriptorPath(id), "utf8")) as Record<string, any>;
    const writeDescriptor = (id: string, descriptor: Record<string, unknown>) => writeFile(descriptorPath(id), JSON.stringify(descriptor) + "\n");
    const planFile = (planId: string) => join(plansDir(), `${planId}.json`);
    const editPlanFile = async (planId: string, edit: (plan: Record<string, any>) => void) => {
      const plan = JSON.parse(await readFile(planFile(planId), "utf8")) as Record<string, any>;
      edit(plan);
      await writeFile(planFile(planId), JSON.stringify(plan) + "\n");
    };
    const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

    async function stageFeature(planId: string) {
      savePlan({ plan_id: planId, cwd: repo, items: [writeItem("feat")] });
      const job = await buildFeature(planId, "feat");
      const stage = await runner.integrate({ action: "stage", plan_id: planId });
      expect(stage.stage).toMatchObject({ ok: true });
      return { job, integrationId: stage.integration_id!, candidateSha: (stage.stage as { candidate_sha: string }).candidate_sha };
    }

    describe("stage lock containment", () => {
      it("rejects a malformed or traversing integration_id before any path is built or any file is touched", async () => {
        const bad = ["../escape", "foo/bar", "integration-../../x", "..", "job-not-a-stage", `integration-${"x".repeat(200)}`];
        for (const integrationId of bad) {
          await expect(internals(runner).withStageLock(integrationId, async () => "ran"), integrationId).rejects.toMatchObject({
            code: "INVALID_INPUT", message: "Invalid integration_id.",
          });
          await expect(runner.integrate({ action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test" }), integrationId)
            .rejects.toMatchObject({ code: "INVALID_INPUT" });
          await expect(runner.integrate({ action: "discard", integration_id: integrationId }), integrationId).rejects.toMatchObject({ code: "INVALID_INPUT" });
        }
        // Nothing was created, in the lock directory or beside it.
        await expect(stat(join(plansDir(), ".locks"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readdir(root)).not.toContain("escape.stage.lock");
      });

      it("refuses to create a lock file when the lock directory is a symbolic link", async () => {
        const planted = join(root, "planted-locks");
        await mkdir(planted);
        await mkdir(plansDir(), { recursive: true, mode: 0o700 });
        await symlink(planted, join(plansDir(), ".locks"));
        await expect(internals(runner).withStageLock("integration-0123456789", async () => "ran")).rejects.toMatchObject({
          code: "SANDBOX_POLICY_VIOLATION",
        });
        expect(await readdir(planted)).toEqual([]);
      });
    });

    describe("delegated source provenance", () => {
      async function buildAndInspect(planId: string) {
        savePlan({
          plan_id: planId, cwd: repo,
          items: [writeItem("build"), readonlyItem("inspect", { depends_on: ["build"], cwd_from: "build", role: "testing", prompt: script(say("tests green")) })],
        });
        const build = await buildFeature(planId, "build");
        const inspect = await runner.run({ plan_id: planId, subtask_id: "inspect" });
        expect(inspect.status).toBe("completed");
        return { build, inspect };
      }

      it("refuses a later source job on a reused worktree that a newer continuation changed after the candidate", async () => {
        const { build, inspect } = await buildAndInspect("deleg-reuse");
        const rebuilt = await runner.run({
          continue_from_job_id: build.job_id, prompt: script(writeFileCode("second.txt", "second\n") + say("rebuilt")),
        });
        expect(rebuilt.worktree?.path).toBe(build.worktree!.path);
        expect(rebuilt.worktree?.result_commit).not.toBe(build.worktree?.result_commit);
        // The inspect job started after `build` finished, in the very directory `build` used: only HEAD says the artifact moved on.
        await expect(runner.integrate({
          action: "record_verification", job_ids: [build.job_id], status: "passed", check_id: "sandbox-tests", source_job_id: inspect.job_id,
        })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("cannot vouch for this artifact") });
        expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
        expect(await readFile(join(build.log_path, "meta.json"), "utf8")).not.toContain('"verification"');
      });

      it("fails closed, never falling back to lexical equality, when a path cannot be resolved", async () => {
        const { build, inspect } = await buildAndInspect("deleg-gone");
        await rm(build.worktree!.path, { recursive: true, force: true });
        await expect(runner.integrate({
          action: "record_verification", job_ids: [build.job_id], status: "passed", check_id: "sandbox-tests", source_job_id: inspect.job_id,
        })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("Could not resolve") });
        expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
      });
    });

    describe("stored verification", () => {
      it("rejects a persisted verification with a malformed exit_code, so require_verified_apply refuses the apply", async () => {
        runner = await makeRunner("require_verified_apply = true");
        const { integrationId } = await stageFeature("exit-malformed");
        await runner.integrate({ action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test", exit_code: 0 });
        for (const malformed of [1.5, "0", -1]) {
          const descriptor = await readDescriptor(integrationId);
          descriptor.verification.exit_code = malformed;
          await writeDescriptor(integrationId, descriptor);
          await runner.shutdown();
          runner = await makeRunner("require_verified_apply = true");
          // The whole damaged record is dropped, not stripped down to an omitted exit code that would look clean.
          await expect(runner.integrate({ action: "apply", integration_id: integrationId }), String(malformed)).rejects.toMatchObject({
            code: "VERIFICATION_REQUIRED", details: { current_verification: "none" },
          });
        }
        await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("loads a legacy stage descriptor without artifact_digest, upgrades it through record_verification, and refuses cleanly without the commit", async () => {
        const { integrationId, candidateSha } = await stageFeature("legacy-digest");
        const tree = git(repo, "rev-parse", `${candidateSha}^{tree}`);
        const legacy = await readDescriptor(integrationId);
        expect(legacy.worktree.artifact_digest).toBe(tree);
        delete legacy.worktree.artifact_digest;
        delete legacy.target_repo_path;
        await writeDescriptor(integrationId, legacy);
        const fresh = await makeRunner();
        const recorded = await fresh.integrate({ action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test" });
        expect(recorded.verification).toMatchObject({ candidate_sha: candidateSha, artifact_digest: tree, status: "passed" });
        expect((await readDescriptor(integrationId)).worktree.artifact_digest).toBe(tree);

        const second = await stageFeature("legacy-missing");
        const damaged = await readDescriptor(second.integrationId);
        delete damaged.worktree.artifact_digest;
        damaged.candidate_sha = "1".repeat(40);
        damaged.worktree.result_commit = "1".repeat(40);
        await writeDescriptor(second.integrationId, damaged);
        await expect((await makeRunner()).integrate({
          action: "record_verification", integration_id: second.integrationId, status: "passed", check_id: "npm-test",
        })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("legacy staged integration") });
      });

      it("takes the stage lock in replayApplySettlement and reloads the descriptor so a fresh verification is never clobbered", async () => {
        const { integrationId } = await stageFeature("replay-lock");
        // Another process revokes the stage's evidence; this process still caches the stage without any.
        await (await makeRunner()).integrate({
          action: "record_verification", integration_id: integrationId, status: "failed", check_id: "npm-test", exit_code: 1,
        });
        const marker = { integration_id: integrationId, applied: true, lineages: [] };
        let release: (() => void) | undefined;
        const holding = internals(runner).withStageLock(integrationId, () => new Promise<void>((resolveHold) => { release = resolveHold; }));
        await waitFor(() => release !== undefined || undefined, "the stage lock to be held");
        let settled = false;
        const replay = internals(runner).replayApplySettlement(integrationId, marker).then(() => { settled = true; });
        await sleep(400);
        expect(settled).toBe(false);
        release!();
        await holding;
        await replay;
        expect(settled).toBe(true);
        expect(await readDescriptor(integrationId)).toMatchObject({ status: "applied", verification: { status: "failed", exit_code: 1 } });
      });
    });

    describe("allowed roots", () => {
      it("persists the target repository on the stage and authorizes it, even when a tampered descriptor points it outside the roots", async () => {
        const { integrationId } = await stageFeature("roots-target");
        expect((await readDescriptor(integrationId)).target_repo_path).toBe(repo);
        const outside = await realpath(await mkdtemp(join(tmpdir(), "orch-outside-")));
        try {
          git(outside, "init", "-q");
          await writeFile(join(outside, "x.txt"), "x\n");
          git(outside, "add", ".");
          git(outside, "commit", "-qm", "Initial");
          const tampered = await readDescriptor(integrationId);
          tampered.target_repo_path = outside;
          await writeDescriptor(integrationId, tampered);
          // The plan and the owners are inside the roots; only the persisted target repository is not.
          await expect((await makeRunner()).integrate({
            action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test",
          })).rejects.toMatchObject({ code: "INVALID_CWD" });
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      });

      it("requires target_cwd to be the staged repository's own git top-level, not another checkout of its object store", async () => {
        const { integrationId } = await stageFeature("roots-linked");
        const linked = join(root, "linked-checkout");
        git(repo, "worktree", "add", "-q", linked, "-b", "linked-branch");
        const base = { action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test" } as const;
        await expect(runner.integrate({ ...base, target_cwd: linked })).rejects.toMatchObject({
          code: "INVALID_INPUT", message: expect.stringContaining("target_cwd is not the repository"),
        });
        await expect(runner.integrate({ ...base, target_cwd: repo })).resolves.toMatchObject({ verification: { status: "passed" } });
      });

      it("fails closed when no repository can be established, and authorizes the git top-level of every directory", async () => {
        const guard = internals(runner);
        const request = { action: "record_verification" };
        await expect(guard.assertVerificationRepositories(request, { directories: [] })).rejects.toMatchObject({ code: "INVALID_CWD" });
        await expect(guard.assertVerificationRepositories(request, { directories: [undefined], commonDir: join(root, "bare-store") }))
          .rejects.toMatchObject({ code: "INVALID_CWD" });
        // A common dir named `.git` names its working tree.
        await expect(guard.assertVerificationRepositories(request, { directories: [], commonDir: join(repo, ".git") })).resolves.toBeUndefined();

        // A directory inside the roots whose repository root lies outside them is not authorized (job cwd and source job alike).
        await mkdir(join(repo, "sub"));
        const confined = await makeRunner("", { allowedRoots: [join(repo, "sub")] });
        await expect(internals(confined).assertVerificationRepositories(request, { directories: [join(repo, "sub")] }))
          .rejects.toMatchObject({ code: "INVALID_CWD" });
      });

      it("authorizes the git top-level of an integration target, not only the subdirectory that was named", async () => {
        const { job, integrationId } = await stageFeature("roots-top");
        const sub = join(repo, "sub");
        await mkdir(sub);
        // Negative control: with the whole repository allowed, a subdirectory names its checkout.
        expect(await runner.integrate({ action: "check", job_ids: [job.job_id], target_cwd: sub })).toMatchObject({ check: { ok: true } });

        // Only the subdirectory is allowed: Git would run from the top-level and patch its sibling paths.
        const confined = await makeRunner("", { allowedRoots: [sub, join(root, "worktrees"), join(root, "runs")] });
        const targets: Array<Parameters<OrchestratorRunner["integrate"]>[0]> = [
          { action: "check", job_ids: [job.job_id], target_cwd: sub },
          { action: "stage", job_ids: [job.job_id], target_cwd: sub },
          { action: "apply", integration_id: integrationId, target_cwd: sub },
        ];
        for (const request of targets) {
          await expect(confined.integrate(request), request.action).rejects.toMatchObject({ code: "INVALID_CWD" });
        }
        await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
        expect((await persisted("roots-top")).integrations?.map((entry) => entry.integration_id)).toEqual([integrationId]);
      });
    });

    describe("integration target identity", () => {
      it("applies a stage to the checkout it was staged for, by default and never to another checkout of the repository", async () => {
        savePlan({ plan_id: "target-id", cwd: repo, items: [writeItem("feat")] });
        await buildFeature("target-id");
        const linked = join(root, "linked-checkout");
        git(repo, "worktree", "add", "-q", linked, "-b", "linked-branch");
        const stage = await runner.integrate({ action: "stage", plan_id: "target-id", target_cwd: linked });
        expect(stage.stage).toMatchObject({ ok: true });
        const integrationId = stage.integration_id!;
        expect((await readDescriptor(integrationId)).target_repo_path).toBe(linked);

        // The plan's own checkout shares the object store, but it is not the tree the stage (and its verification) described.
        await expect(runner.integrate({ action: "apply", integration_id: integrationId, target_cwd: repo })).rejects.toMatchObject({
          code: "INVALID_INPUT", message: expect.stringContaining("not the checkout this integration was staged for"), details: { missing: ["target_cwd"] },
        });
        await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(stat(join(linked, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });

        // Without target_cwd the apply goes where it was staged, not to the plan's cwd.
        const applied = await runner.integrate({ action: "apply", integration_id: integrationId });
        expect(applied.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
        expect(await readFile(join(linked, "feature.txt"), "utf8")).toBe("feature\n");
        await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("refuses a stage that does not record its checkout while verified apply is required, and applies it once that is off", async () => {
        const strict = "require_verified_apply = true";
        await runner.shutdown();
        runner = await makeRunner(strict);
        const { integrationId, candidateSha } = await stageFeature("legacy-target");
        await runner.integrate({ action: "record_verification", integration_id: integrationId, status: "passed", check_id: "npm-test" });
        // A stage saved before the target checkout was recorded: its verification cannot be bound to any checkout.
        const legacy = await readDescriptor(integrationId);
        delete legacy.target_repo_path;
        await writeDescriptor(integrationId, legacy);
        await runner.shutdown();
        runner = await makeRunner(strict);

        for (const target of [{}, { target_cwd: repo }]) {
          await expect(runner.integrate({ action: "apply", integration_id: integrationId, ...target })).rejects.toMatchObject({
            code: "VERIFICATION_REQUIRED", retryable: false,
            details: { integration_id: integrationId, candidate_sha: candidateSha, reason: "target_unidentified" },
          });
        }
        await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
        const denied = (await readPlanTimeline({ planId: "legacy-target", plansDir: plansDir() })).events.filter((event) => event.kind === "integration_denied");
        expect(denied).toHaveLength(2);
        expect(denied[0]).toMatchObject({ integration_id: integrationId, error_code: "VERIFICATION_REQUIRED", reason: "target_unidentified" });

        // Negative control: the same legacy stage applies when the operator does not require a verified apply.
        await runner.shutdown();
        runner = await makeRunner();
        expect((await runner.integrate({ action: "apply", integration_id: integrationId })).apply).toMatchObject({ applied: true });
        expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
      });
    });

    describe("job record updates", () => {
      it("refuses to attach evidence when the reloaded meta.json no longer holds the attested commit and digest", async () => {
        savePlan({ plan_id: "meta-cas", cwd: repo, items: [writeItem("feat")] });
        const job = await buildFeature("meta-cas");
        const metaPath = join(job.log_path, "meta.json");
        const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, any>;
        meta.worktree.artifact_digest = "2".repeat(meta.worktree.artifact_digest.length);
        await writeFile(metaPath, JSON.stringify(meta));
        await expect(runner.integrate({ action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: "npm-test" }))
          .rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("changed or disappeared") });
        expect(await readFile(metaPath, "utf8")).not.toContain('"verification"');
        expect((await readdir(join(plansDir(), ".locks"))).filter((name) => name.startsWith("job-meta-"))).toEqual([]);
      });
    });

    describe("plan ledger fail-closed admission", () => {
      it("fails closed with PLAN_NOT_FOUND for an explicit plan or governed bare continuation whose durable ledger is gone", async () => {
        savePlan({
          plan_id: "ledger-gone", cwd: repo, budget_policy: { max_jobs: 4, wind_down_ratio: 0.9 },
          items: [readonlyItem("a"), readonlyItem("b")],
        });
        const first = await runner.run({ plan_id: "ledger-gone", subtask_id: "a" });
        expect(first.plan_governed).toBe(true);
        await persisted("ledger-gone");
        (runner as unknown as { plans: Map<string, unknown> }).plans.delete("ledger-gone");
        await rm(planFile("ledger-gone"));
        await expect(runner.run({ plan_id: "ledger-gone", subtask_id: "b" })).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
        await expect(runner.run({ continue_from_job_id: first.job_id, prompt: script(say("again")) })).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
        expect(runner.listJobs({ planId: "ledger-gone" })).toHaveLength(1);
        // An ungoverned plan still fails closed on explicit plan_id when its file is missing.
        savePlan({ plan_id: "ledger-gone-plain", cwd: repo, items: [readonlyItem("a"), readonlyItem("b")] });
        await persisted("ledger-gone-plain");
        await rm(planFile("ledger-gone-plain"));
        await expect(runner.run({ plan_id: "ledger-gone-plain", subtask_id: "b" })).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
        // A run that names no plan is unaffected.
        await expect(runner.run({ ...BASE_ITEM, cwd: repo, mode: "readonly", prompt: script(say("plain")) })).resolves.toMatchObject({ status: "completed" });
      });

      it("does not latch a pause during a read-only launch probe", async () => {
        savePlan({ plan_id: "probe-latch", cwd: repo, budget_policy: { max_jobs: 1, wind_down_ratio: 0.9 }, auto_advance: false, items: [readonlyItem("a"), readonlyItem("b")] });
        await runner.run({ plan_id: "probe-latch", subtask_id: "a" });
        await persisted("probe-latch");
        // The spent budget exists without a recorded halt (the first real admission records it): another process's view.
        await editPlanFile("probe-latch", (plan) => {
          delete plan.halt_state;
          delete plan.paused_by_halt;
          plan.auto_advance_paused = false;
        });
        const other = await makeRunner();
        const before = await readFile(planFile("probe-latch"), "utf8");
        await expect(other.launchReady("probe-latch")).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
        expect(await (other as unknown as { isAdvancePaused(planId: string): Promise<boolean> }).isAdvancePaused("probe-latch")).toBe(false);
        expect(other.getPlan("probe-latch")?.auto_advance_paused).not.toBe(true);
        expect(await readFile(planFile("probe-latch"), "utf8")).toBe(before);
      });

      it("syncs the cached pause on rollback without clearing an independent manual pause", async () => {
        const ledger = (target: OrchestratorRunner) => (target as unknown as { planLedger: import("../../src/runtime/plan-ledger.js").PlanLedger }).planLedger;
        const rollback = (target: OrchestratorRunner, planId: string, jobId: string) =>
          internals(target).releaseHold({ rounds: [], committed: false, planAdmission: { planId, jobId } });
        const isPaused = (target: OrchestratorRunner, planId: string) =>
          (target as unknown as { isAdvancePaused(planId: string): Promise<boolean> }).isAdvancePaused(planId);
        const halted = async (planId: string) => {
          savePlan({ plan_id: planId, cwd: repo, budget_policy: { max_jobs: 2, wind_down_ratio: 0.9 }, items: [readonlyItem("a")] });
          await persisted(planId);
          // The second admission is pending when the first job finishes: 2 of 2 jobs halts the plan (a false halt once it is given back).
          await ledger(runner).reservePlanAdmission(planId, { jobId: "job-one" });
          await ledger(runner).reservePlanAdmission(planId, { jobId: "job-two" });
          await ledger(runner).recordPlanTerminalUsage(planId, { jobId: "job-one", status: "completed" });
          expect((await persisted(planId)).halt_state).toMatchObject({ reason: "budget_exhausted", triggering_metric: "jobs" });
          (runner as unknown as { plans: Map<string, { auto_advance_paused?: boolean }> }).plans.get(planId)!.auto_advance_paused = true;
        };

        await halted("rollback-auto");
        await rollback(runner, "rollback-auto", "job-two");
        expect((await persisted("rollback-auto")).halt_state).toBeUndefined();
        expect((await persisted("rollback-auto")).auto_advance_paused).toBe(false);
        expect(await isPaused(runner, "rollback-auto")).toBe(false);

        await halted("rollback-manual");
        await runner.cancelPlan("rollback-manual");
        await rollback(runner, "rollback-manual", "job-two");
        expect((await persisted("rollback-manual")).halt_state).toBeUndefined();
        expect((await persisted("rollback-manual")).auto_advance_paused).toBe(true);
        expect(await isPaused(runner, "rollback-manual")).toBe(true);
      });
    });

    describe("request replay durability on a breaker-only plan", () => {
      const breakerPlan = (planId: string): StoredPlan => ({
        plan_id: planId, cwd: repo, kill_after_consecutive_failures: 2, auto_advance: false, items: [readonlyItem("a")],
      });

      it("deduplicates a client_request_id across processes and refuses a changed payload fingerprint", async () => {
        savePlan(breakerPlan("breaker-replay"));
        const first = await runner.run({ plan_id: "breaker-replay", subtask_id: "a", client_request_id: "req-breaker" });
        const other = await makeRunner();
        const again = await other.run({ plan_id: "breaker-replay", subtask_id: "a", client_request_id: "req-breaker" });
        expect(again.job_id).toBe(first.job_id);
        await expect(other.run({
          plan_id: "breaker-replay", subtask_id: "a", client_request_id: "req-breaker", prompt: script(say("a different payload")),
        })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", retryable: false });
        expect(other.listJobs({ planId: "breaker-replay" }).filter((job) => job.job_id !== first.job_id)).toEqual([]);
        expect((await persisted("breaker-replay")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [first.job_id] });
      });

      const ledgerOf = (target: OrchestratorRunner) => (target as unknown as { planLedger: PlanLedger }).planLedger;
      const stillInitializing = { code: "CONCURRENCY_LIMIT", retryable: true, message: expect.stringContaining("still initializing") };

      /** A process on this host that stays alive until the test ends it. */
      async function withLiveProcess<T>(work: (pid: number) => Promise<T>): Promise<T> {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
        await once(child, "spawn");
        try {
          return await work(child.pid!);
        } finally {
          child.kill();
          await once(child, "exit");
        }
      }

      async function exitedPid(): Promise<number> {
        const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
        await once(child, "exit");
        return child.pid!;
      }

      it("answers a durable replay of a job that is not yet readable with a retryable CONCURRENCY_LIMIT, never a duplicate spawn", async () => {
        savePlan(breakerPlan("breaker-init"));
        await persisted("breaker-init");
        // Another process admitted the request; its job's meta.json does not exist yet.
        await ledgerOf(runner).reservePlanAdmission("breaker-init", { jobId: "ghost-job", clientRequestId: "req-ghost" });
        const other = await makeRunner();
        await expect(other.run({ plan_id: "breaker-init", subtask_id: "a", client_request_id: "req-ghost" })).rejects.toMatchObject(stillInitializing);
        expect(other.listJobs({ planId: "breaker-init" })).toEqual([]);
        expect((await persisted("breaker-init")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["ghost-job"] });
      });

      it("gives back the admission of an initializer that died before its job existed, so neither its request nor its budget slot is stranded", async () => {
        // One job is all this plan may ever admit: a stranded admission would close it for good.
        savePlan({ ...breakerPlan("breaker-dead"), budget_policy: { max_jobs: 1, wind_down_ratio: 0.9 } });
        await persisted("breaker-dead");
        const owner = { pid: await exitedPid(), host_id: currentHostId() };
        // Another process admitted the request and died before the job's node reservation or meta.json existed.
        await ledgerOf(runner).reservePlanAdmission("breaker-dead", { jobId: "ghost-job", clientRequestId: "req-ghost", owner });
        expect((await persisted("breaker-dead")).budget_usage).toMatchObject({
          admitted_jobs: 1, admitted_job_ids: ["ghost-job"], admission_owners: { "ghost-job": { ...owner, admitted_at: expect.any(String) } },
        });

        const other = await makeRunner();
        const job = await other.run({ plan_id: "breaker-dead", subtask_id: "a", client_request_id: "req-ghost" });
        expect(job).toMatchObject({ status: "completed", plan_id: "breaker-dead", subtask_id: "a" });
        expect(job.job_id).not.toBe("ghost-job");
        // The dead admission is gone from every list; the request now names the job that really ran (read once the runner
        // that ran it has landed its ledger writes).
        const usage = (await other.getPersistedPlan("breaker-dead"))?.budget_usage;
        expect(usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [job.job_id], counted_job_ids: [job.job_id] });
        expect(usage?.admitted_request_ids?.["req-ghost"]).toMatchObject({ job_id: job.job_id });
        expect(usage?.admission_owners ?? {}).toEqual({});
        expect(await timelineKinds("breaker-dead")).toContain("admission_denied");
        // A replay of the same request is answered with that job, never with a third one.
        expect((await other.run({ plan_id: "breaker-dead", subtask_id: "a", client_request_id: "req-ghost" })).job_id).toBe(job.job_id);
      });

      /** A dead peer's admission of `jobId`: counted in the plan's budget, with no node reservation and no meta.json. */
      async function admitAsDeadPeer(planId: string, jobId: string): Promise<void> {
        const owner = { pid: await exitedPid(), host_id: currentHostId() };
        await ledgerOf(runner).reservePlanAdmission(planId, { jobId, clientRequestId: `req-${jobId}`, owner });
      }

      it("launch: ready recovers a dead peer's orphaned admission of the last max_jobs slot before it judges the budget", async () => {
        savePlan({ ...breakerPlan("ready-exhausted"), budget_policy: { max_jobs: 1, wind_down_ratio: 0.9 } });
        await persisted("ready-exhausted");
        await admitAsDeadPeer("ready-exhausted", "ghost-job");
        expect((await persisted("ready-exhausted")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["ghost-job"] });

        const other = await makeRunner();
        const batch = await other.launchReady("ready-exhausted");
        expect(batch.skipped).toEqual([]);
        expect(batch.launched.map((job) => job.subtask_id)).toEqual(["a"]);
        await waitFor(async () => (await other.getJob(batch.launched[0].job_id))?.status === "completed" || undefined, "the launched node");
        const usage = (await other.getPersistedPlan("ready-exhausted"))?.budget_usage;
        expect(usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [batch.launched[0].job_id] });
        expect(usage?.admitted_job_ids).not.toContain("ghost-job");
        expect(await timelineKinds("ready-exhausted")).toContain("admission_denied");
      });

      it("launch: ready recovers a dead peer's orphaned admission that crossed wind_down_ratio, and starts the new node", async () => {
        // One orphaned admission is 50% of two jobs: past the 40% wind-down ratio, so a new node would be skipped for wind-down.
        savePlan({ ...breakerPlan("ready-wind"), budget_policy: { max_jobs: 2, wind_down_ratio: 0.4 } });
        await persisted("ready-wind");
        await admitAsDeadPeer("ready-wind", "ghost-job");
        expect((await persisted("ready-wind")).budget_usage).toMatchObject({ admitted_jobs: 1 });

        const other = await makeRunner();
        const batch = await other.launchReady("ready-wind");
        expect(batch.skipped).toEqual([]);
        expect(batch.launched.map((job) => job.subtask_id)).toEqual(["a"]);
        await waitFor(async () => (await other.getJob(batch.launched[0].job_id))?.status === "completed" || undefined, "the launched node");
        expect((await other.getPersistedPlan("ready-wind"))?.budget_usage?.admitted_job_ids).toEqual([batch.launched[0].job_id]);
      });

      it("auto_advance recovers a dead peer's orphaned admission and its budget_exhausted halt, then launches the dependent node", async () => {
        const gate = join(root, "auto-dead.gate");
        savePlan({
          plan_id: "auto-dead", cwd: repo, auto_advance: true, budget_policy: { max_jobs: 2, wind_down_ratio: 0.9 },
          items: [
            readonlyItem("a", {
              prompt: script(`const fs = require("fs"); while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);` + say("a done")),
            }),
            readonlyItem("b", { depends_on: ["a"], prompt: script(say("b done")) }),
          ],
        });
        const first = await runner.run({ plan_id: "auto-dead", subtask_id: "a", async: true });
        await waitFor(() => runner.getJob(first.job_id)?.status === "running" || undefined, "node a running");

        // Dead peer consumes the 2nd (last) slot and a subsequent admission attempt halts the plan with paused_by_halt.
        await admitAsDeadPeer("auto-dead", "ghost-job");
        expect(await ledgerOf(runner).reservePlanAdmission("auto-dead", { jobId: "probe-halt" }))
          .toMatchObject({ allowed: false, reason: "budget_exhausted" });
        expect(await persisted("auto-dead")).toMatchObject({
          auto_advance_paused: true, paused_by_halt: true, halt_state: { reason: "budget_exhausted" },
        });

        await writeFile(gate, "go\n");
        const second = await waitFor(
          () => runner.listJobs({ planId: "auto-dead" }).find((job) => job.subtask_id === "b" && job.status === "completed"),
          "auto_advance launching and completing node b after dead-peer recovery",
        );
        const after = await runner.getPersistedPlan("auto-dead");
        // Node b was launched and completed only because the dead peer's slot and its halt were cleared before auto_advance ran;
        // once b finishes, real usage reaches 2 of 2 (with ghost-job gone).
        expect(after?.budget_usage?.admitted_job_ids).toEqual([first.job_id, second.job_id]);
        expect(after?.budget_usage?.admitted_job_ids).not.toContain("ghost-job");
        expect(after?.budget_usage?.admitted_jobs).toBe(2);
        expect(await timelineKinds("auto-dead")).toContain("admission_denied");
      });

      it("keeps refusing launch: ready while a LIVE peer's admission holds the last max_jobs slot", async () => {
        savePlan({ ...breakerPlan("ready-live"), budget_policy: { max_jobs: 1, wind_down_ratio: 0.9 } });
        await persisted("ready-live");
        await withLiveProcess(async (pid) => {
          await ledgerOf(runner).reservePlanAdmission("ready-live", { jobId: "ghost-job", clientRequestId: "req-ghost", owner: { pid, host_id: currentHostId() } });
          const other = await makeRunner();
          await expect(other.launchReady("ready-live")).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
        });
        expect((await persisted("ready-live")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["ghost-job"] });
      });

      it("never gives back the admission of an initializer that is alive, on another host, or recorded without an owner", async () => {
        const replay = async (planId: string) => {
          const other = await makeRunner();
          await expect(other.run({ plan_id: planId, subtask_id: "a", client_request_id: "req-ghost" })).rejects.toMatchObject(stillInitializing);
          expect(other.listJobs({ planId })).toEqual([]);
          expect((await persisted(planId)).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["ghost-job"] });
        };
        const admitted = async (planId: string, owner: { pid: number; host_id: string }) => {
          savePlan({ ...breakerPlan(planId), budget_policy: { max_jobs: 1, wind_down_ratio: 0.9 } });
          await persisted(planId);
          await ledgerOf(runner).reservePlanAdmission(planId, { jobId: "ghost-job", clientRequestId: "req-ghost", owner });
        };

        // A live initializer in another process on this host.
        await withLiveProcess(async (pid) => {
          await admitted("breaker-live", { pid, host_id: currentHostId() });
          await replay("breaker-live");
        });
        // A PID that is gone here proves nothing about a process on another host.
        await admitted("breaker-remote", { pid: await exitedPid(), host_id: "another-host" });
        await replay("breaker-remote");
        // A plan written before owners were recorded: nothing proves its initializer dead.
        await admitted("breaker-legacy", { pid: await exitedPid(), host_id: currentHostId() });
        await editPlanFile("breaker-legacy", (plan) => { delete plan.budget_usage.admission_owners; });
        await replay("breaker-legacy");
        // A dead initializer whose job record does exist is settled from that record, never refunded as if it had not run.
        await admitted("breaker-started", { pid: await exitedPid(), host_id: currentHostId() });
        await mkdir(join(root, "runs", "ghost-job"), { recursive: true });
        await writeFile(join(root, "runs", "ghost-job", "meta.json"), "{ not a job record");
        const other = await makeRunner();
        await expect(other.run({ plan_id: "breaker-started", subtask_id: "a", client_request_id: "req-ghost" })).rejects.toThrow();
        expect((await persisted("breaker-started")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["ghost-job"] });
      });
    });

    describe("terminal accounting recovery", () => {
      it("settles a terminal meta.json the ledger never counted before the next admission, enforcing the breaker", async () => {
        savePlan({ plan_id: "crash-gap", cwd: repo, kill_after_consecutive_failures: 2, auto_advance: false, items: [readonlyItem("a")] });
        const failing = script("process.exit(1);");
        const one = await runner.run({ plan_id: "crash-gap", subtask_id: "a", prompt: failing });
        const two = await runner.run({ plan_id: "crash-gap", subtask_id: "a", prompt: failing });
        expect([one.status, two.status]).toEqual(["failed", "failed"]);
        expect((await persisted("crash-gap")).halt_state).toMatchObject({ reason: "consecutive_failures" });
        // The crash window: the second job's meta.json is terminal, but its ledger settlement never happened.
        await editPlanFile("crash-gap", (plan) => {
          plan.budget_usage.counted_job_ids = plan.budget_usage.counted_job_ids.filter((id: string) => id !== two.job_id);
          plan.budget_usage.consecutive_failures = 1;
          plan.budget_usage.recent_failure_job_ids = [one.job_id];
          delete plan.halt_state;
          delete plan.paused_by_halt;
          plan.auto_advance_paused = false;
        });
        const restarted = await makeRunner();
        await expect(restarted.run({ plan_id: "crash-gap", subtask_id: "a", prompt: script(say("must not start")) })).rejects.toMatchObject({
          code: "PLAN_HALTED", details: { plan_id: "crash-gap" },
        });
        const after = await persisted("crash-gap");
        expect(after.halt_state).toMatchObject({ reason: "consecutive_failures", count: 2 });
        expect(after.budget_usage?.counted_job_ids).toEqual(expect.arrayContaining([one.job_id, two.job_id]));
        expect(restarted.listJobs({ planId: "crash-gap" })).toEqual([]);
      });
    });

    describe("orch_status quorum under a minimum output budget", () => {
      it("keeps the decisive budget and halted markers even when rows and quorum metadata must be omitted", async () => {
        const tight = await makeRunner("max_mcp_output_bytes = 1");
        tight.savePlan({
          plan_id: "quorum-stop", cwd: repo, kill_after_consecutive_failures: 1, budget_policy: { max_jobs: 10, wind_down_ratio: 0.9 }, auto_advance: false,
          items: [readonlyItem("ok"), readonlyItem("boom")],
        });
        const ok = await tight.run({ plan_id: "quorum-stop", subtask_id: "ok" });
        await tight.run({ plan_id: "quorum-stop", subtask_id: "boom", prompt: script("process.exit(1);") });
        expect(ok.status).toBe("completed");
        expect((await tight.getPersistedPlan("quorum-stop"))?.halt_state).toMatchObject({ reason: "consecutive_failures" });
        const call = await connectMcp(tight);
        const status = await call("orch_status", { plan_id: "quorum-stop", until: "quorum", min_completed: 1, wait_ms: 0 });
        expect(status.isError).toBe(false);
        expect(status.data.error).toBeUndefined();
        expect(status.data.plan_progress).toMatchObject({ halted: { reason: "consecutive_failures", next_step: "ask_user" }, budget: { state: "ok" } });
      });

      it("keeps BOTH the stop markers and the whole REVIEW_EXHAUSTED pointer (full_packet_path) when a halted plan holds an exhausted review", async () => {
        const tight = await makeRunner("max_mcp_output_bytes = 1");
        tight.savePlan({
          plan_id: "stop-and-exhausted", cwd: repo, kill_after_consecutive_failures: 1, budget_policy: { max_jobs: 10, wind_down_ratio: 0.9 },
          auto_advance: false, items: [readonlyItem("ok"), readonlyItem("boom")],
        });
        const ok = await tight.run({ plan_id: "stop-and-exhausted", subtask_id: "ok" });
        await tight.run({ plan_id: "stop-and-exhausted", subtask_id: "boom", prompt: script("process.exit(1);") });
        expect((await tight.getPersistedPlan("stop-and-exhausted"))?.halt_state).toMatchObject({ reason: "consecutive_failures" });
        // A review of this plan exhausted its lineage: the live record carries the packet with its offloaded full copy.
        const fullPacketPath = `/${"p".repeat(300)}/review-exhausted.json`;
        const live = (tight as unknown as { jobs: Map<string, { record: any }> }).jobs.get(ok.job_id)!.record;
        live.result = {
          ...live.result,
          review_exhausted: { lineage_id: "lineage-r3-0123456789abcdef", reason: "budget_exhausted", full_packet_path: fullPacketPath, next_step: "ask_user" },
        };
        const call = await connectMcp(tight);
        const status = await call("orch_status", { plan_id: "stop-and-exhausted", wait_ms: 0 });
        expect(status.isError).toBe(false);
        expect(status.data.error).toBeUndefined();
        expect(status.data.plan_progress).toMatchObject({ halted: { reason: "consecutive_failures", next_step: "ask_user" }, budget: { state: "ok" } });
        const row = (status.data.jobs as Array<{ result?: { review_exhausted?: Record<string, unknown> } }>).find((job) => job.result?.review_exhausted);
        expect(row?.result?.review_exhausted).toMatchObject({
          code: "REVIEW_EXHAUSTED", lineage_id: "lineage-r3-0123456789abcdef", full_packet_path: fullPacketPath, next_step: "ask_user",
        });
      });
    });

    describe("round 3 delta-review fixes", () => {
      const internals = (target: OrchestratorRunner) => target as unknown as Record<string, (...args: any[]) => Promise<any>>;
      const ledgerOf = (target: OrchestratorRunner) => (target as unknown as { planLedger: PlanLedger }).planLedger;
      const liveJobs = (target: OrchestratorRunner) => (target as unknown as { jobs: Map<string, { record: any }> }).jobs;
      const planFile = (planId: string) => join(plansDir(), `${planId}.json`);
      const editPlanFile = async (planId: string, edit: (plan: Record<string, any>) => void) => {
        const plan = JSON.parse(await readFile(planFile(planId), "utf8")) as Record<string, any>;
        edit(plan);
        await writeFile(planFile(planId), JSON.stringify(plan) + "\n");
      };
      const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
      const readMeta = async (job: { log_path: string }) => JSON.parse(await readFile(join(job.log_path, "meta.json"), "utf8")) as Record<string, any>;

      describe("durable request fingerprint", () => {
        it("conflicts on any changed execution-relevant field under a reused client_request_id, across processes, and replays an identical one", async () => {
          savePlan({ plan_id: "fp-r3", cwd: repo, kill_after_consecutive_failures: 2, auto_advance: false, items: [readonlyItem("a")] });
          const base = { plan_id: "fp-r3", subtask_id: "a", client_request_id: "req-fp-r3" } as const;
          const first = await runner.run(base);
          const other = await makeRunner();
          for (const change of [
            { base_ref: git(repo, "rev-parse", "HEAD") }, { timeout_sec: 3 }, { strict_timeout: true }, { inherit_mcp: false },
            { system_context: "extra" }, { output: "findings" }, { scope: ["src/**"] }, { acceptance: ["it works"] },
            { fresh: true },
          ] as const) {
            await expect(other.run({ ...base, ...change } as never), JSON.stringify(change)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", retryable: false });
          }
          // Nothing was started by the conflicting calls, and the unchanged request is still a plain replay of the first job.
          expect(other.listJobs({ planId: "fp-r3" }).filter((job) => job.job_id !== first.job_id)).toEqual([]);
          expect((await other.run(base)).job_id).toBe(first.job_id);
        });
      });

      describe("absent versus malformed plan ledger on a bare continuation", () => {
        async function ungovernedParent(planId: string) {
          savePlan({ plan_id: planId, context_id: `ctx-${planId}`, cwd: repo, auto_advance: false, items: [readonlyItem("a")] });
          const parent = await runner.run({ plan_id: planId, subtask_id: "a", context_id: `ctx-${planId}` });
          expect(parent).toMatchObject({ status: "completed", plan_governed: false });
          expect((await readMeta(parent)).plan_governed).toBe(false);
          await runner.getPersistedPlan(planId);
          (runner as unknown as { plans: Map<string, unknown> }).plans.delete(planId);
          return parent;
        }
        const continuation = (parentId: string) => ({ continue_from_job_id: parentId, prompt: script(say("follow up")) });

        it("keeps a bare continuation of an explicitly ungoverned plan whose ledger is provably absent", async () => {
          const parent = await ungovernedParent("gov-absent");
          await rm(planFile("gov-absent"));
          const next = await runner.run(continuation(parent.job_id));
          expect(next).toMatchObject({ status: "completed", plan_governed: false });
        });

        it("fails closed when the governance of the parent is unknown (plan_governed undefined)", async () => {
          const parent = await ungovernedParent("gov-unknown");
          await rm(planFile("gov-unknown"));
          delete liveJobs(runner).get(parent.job_id)!.record.plan_governed;
          await expect(runner.run(continuation(parent.job_id))).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
        });

        it("fails closed when the ledger exists but is malformed or unreadable, even for an ungoverned bare continuation", async () => {
          const parent = await ungovernedParent("gov-malformed");
          await writeFile(planFile("gov-malformed"), "{ not a plan ledger");
          await expect(runner.run(continuation(parent.job_id))).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
          // A directory standing where the ledger belongs is unreadable too, never "absent".
          await rm(planFile("gov-malformed"));
          await mkdir(planFile("gov-malformed"));
          await expect(runner.run(continuation(parent.job_id))).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
          expect(runner.listJobs({ planId: "gov-malformed" })).toHaveLength(1);
        });
      });

      describe("rollbackable halts are never latched in process memory", () => {
        it("lets a second runner that observed a temporary halt advance again once the first runner rolls it back", async () => {
          savePlan({ plan_id: "rollback-two", cwd: repo, budget_policy: { max_jobs: 2, wind_down_ratio: 0.9 }, items: [readonlyItem("a")] });
          await runner.getPersistedPlan("rollback-two");
          // The second admission is pending when the first job finishes: 2 of 2 jobs halts the plan (a false halt once it is given back).
          await ledgerOf(runner).reservePlanAdmission("rollback-two", { jobId: "job-one" });
          await ledgerOf(runner).reservePlanAdmission("rollback-two", { jobId: "job-two" });
          await ledgerOf(runner).recordPlanTerminalUsage("rollback-two", { jobId: "job-one", status: "completed" });
          expect((await runner.getPersistedPlan("rollback-two"))?.halt_state).toMatchObject({ reason: "budget_exhausted", triggering_metric: "jobs" });

          const observer = await makeRunner();
          await expect(observer.run({ plan_id: "rollback-two", subtask_id: "a" })).rejects.toMatchObject({
            code: expect.stringMatching(/^(BUDGET_EXHAUSTED|PLAN_HALTED)$/),
          });
          const paused = (target: OrchestratorRunner) => internals(target).isAdvancePaused("rollback-two");
          // While the ledger records the halt, the observer is paused; the refusal itself latched nothing in its memory.
          expect(await paused(observer)).toBe(true);
          expect((observer as unknown as { pausedPlans: Set<string> }).pausedPlans.has("rollback-two")).toBe(false);

          // The first runner gives the pending admission back: the halt is lifted in the ledger.
          await internals(runner).releaseHold({ rounds: [], committed: false, planAdmission: { planId: "rollback-two", jobId: "job-two" } });
          expect((await runner.getPersistedPlan("rollback-two"))?.halt_state).toBeUndefined();
          expect(await paused(observer)).toBe(false);
          expect(await paused(runner)).toBe(false);

          // A manual pause (cancelPlan) stays paused regardless.
          await observer.cancelPlan("rollback-two");
          expect(await paused(observer)).toBe(true);
        });
      });

      describe("terminal accounting", () => {
        const failing = script("process.exit(1);");
        const uncount = (jobIds: string[], extra: (plan: Record<string, any>) => void = () => undefined) => (plan: Record<string, any>) => {
          plan.budget_usage.counted_job_ids = plan.budget_usage.counted_job_ids.filter((id: string) => !jobIds.includes(id));
          plan.budget_usage.consecutive_failures = 0;
          plan.budget_usage.recent_failure_job_ids = [];
          delete plan.halt_state;
          delete plan.paused_by_halt;
          plan.auto_advance_paused = false;
          extra(plan);
        };

        it("settles an unsettled terminal job beyond the newest 64 admissions", async () => {
          savePlan({ plan_id: "deep-gap", cwd: repo, kill_after_consecutive_failures: 1, auto_advance: false, items: [readonlyItem("a")] });
          const lost = await runner.run({ plan_id: "deep-gap", subtask_id: "a", prompt: failing });
          expect(lost.status).toBe("failed");
          // Its settlement is lost, and 70 later admissions (of jobs that never started) push it beyond the old 64-entry window.
          await runner.getPersistedPlan("deep-gap");
          await editPlanFile("deep-gap", uncount([lost.job_id], (plan) => {
            plan.budget_usage.admitted_job_ids = [lost.job_id, ...Array.from({ length: 70 }, (_unused, index) => `never-started-${index}`)];
            plan.budget_usage.admitted_jobs = 71;
          }));
          const restarted = await makeRunner();
          await expect(restarted.run({ plan_id: "deep-gap", subtask_id: "a", prompt: script(say("must not start")) })).rejects.toMatchObject({
            code: "PLAN_HALTED",
          });
          const after = await restarted.getPersistedPlan("deep-gap");
          expect(after?.halt_state).toMatchObject({ reason: "consecutive_failures", count: 1 });
          expect(after?.budget_usage?.counted_job_ids).toContain(lost.job_id);
          expect(restarted.listJobs({ planId: "deep-gap" })).toEqual([]);
        });

        it("fails closed, non-retryably, when an unsettled job's terminal meta.json is unreadable", async () => {
          savePlan({ plan_id: "bad-meta", cwd: repo, kill_after_consecutive_failures: 5, auto_advance: false, items: [readonlyItem("a"), readonlyItem("b")] });
          const lost = await runner.run({ plan_id: "bad-meta", subtask_id: "a", prompt: failing });
          await runner.getPersistedPlan("bad-meta");
          await editPlanFile("bad-meta", uncount([lost.job_id]));
          await writeFile(join(lost.log_path, "meta.json"), "{ corrupted");
          const restarted = await makeRunner();
          await expect(restarted.run({ plan_id: "bad-meta", subtask_id: "b", prompt: script(say("must not start")) })).rejects.toMatchObject({
            code: "INTERNAL_ERROR", retryable: false, message: expect.stringContaining("missing or unreadable"),
          });
          expect(restarted.listJobs({ planId: "bad-meta" }).filter((job) => job.subtask_id === "b")).toEqual([]);
        });

        /** An orphaned job of a dead process: running on disk, its node running, its usage never counted. */
        async function orphanOf(planId: string) {
          savePlan({ plan_id: planId, cwd: repo, kill_after_consecutive_failures: 1, auto_advance: false, items: [readonlyItem("a")] });
          const done = await runner.run({ plan_id: planId, subtask_id: "a" });
          await runner.getPersistedPlan(planId);
          await editPlanFile(planId, uncount([done.job_id], (plan) => {
            plan.nodes.a.state.status = "running";
          }));
          const meta = await readMeta(done);
          const { finished_at: _finished, result: _result, ...rest } = meta;
          const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
          await once(dead, "exit");
          await writeFile(join(done.log_path, "meta.json"), JSON.stringify({ ...rest, status: "running", owner: { pid: dead.pid, host_id: currentHostId() } }));
          return done;
        }

        it("settles an interrupted startup job's node and usage in ONE atomic ledger transaction", async () => {
          // The fresh runner finishes its own startup pass BEFORE the orphan exists, so the spies see the settlement of the later pass.
          const fresh = await makeRunner();
          await (fresh as unknown as { startupReconcile: Promise<unknown> }).startupReconcile;
          const orphan = await orphanOf("startup-atomic");
          const settle = vi.spyOn(ledgerOf(fresh), "settlePlanNodeTerminal");
          const separate = vi.spyOn(ledgerOf(fresh), "reconcileInterruptedJob");
          // A fresh pass picks the orphan up (the first startup pass may already have: both converge on the same single settlement).
          await fresh.reconcileOrphanedJobs(true);
          const plan = await fresh.getPersistedPlan("startup-atomic");
          expect(plan?.nodes.a.state.status).toBe("failed");
          expect(plan?.budget_usage?.counted_job_ids).toContain(orphan.job_id);
          expect(separate).not.toHaveBeenCalled();
          expect(settle).toHaveBeenCalledTimes(1);
          for (const call of settle.mock.calls) expect(call[5]).toMatchObject({ record: { job_id: orphan.job_id } });
        });

        it("refuses plan admission while startup recovery keeps failing, and admits again once it succeeds", async () => {
          const fresh = await makeRunner();
          await (fresh as unknown as { startupReconcile: Promise<unknown> }).startupReconcile;
          const orphan = await orphanOf("startup-failed");
          const real = ledgerOf(fresh).settlePlanNodeTerminal.bind(ledgerOf(fresh));
          const settle = vi.spyOn(ledgerOf(fresh), "settlePlanNodeTerminal").mockRejectedValue(new Error("disk full"));
          await fresh.reconcileOrphanedJobs(true);
          await expect(fresh.run({ plan_id: "startup-failed", subtask_id: "a", prompt: script(say("must not start")) })).rejects.toMatchObject({
            code: "INTERNAL_ERROR", retryable: false,
          });
          expect(fresh.listJobs({ planId: "startup-failed" })).toEqual([]);
          settle.mockImplementation(real);
          // Recovery now succeeds; the dead job's failure is counted (and halts the breaker), so the plan answers PLAN_HALTED, not INTERNAL_ERROR.
          await expect(fresh.run({ plan_id: "startup-failed", subtask_id: "a", prompt: script(say("must not start")) })).rejects.toMatchObject({
            code: "PLAN_HALTED",
          });
          expect((await fresh.getPersistedPlan("startup-failed"))?.budget_usage?.counted_job_ids).toContain(orphan.job_id);
        });
      });

      describe("staged verification repositories", () => {
        it("never substitutes an owner or plan directory for a stage's repository: a stage without a git top-level fails closed", async () => {
          const guard = internals(runner);
          const request = { action: "record_verification" };
          const plain = join(root, "plain-dir");
          await mkdir(join(plain, ".git"), { recursive: true });
          // Allowed owner and plan directories exist (the real repo), yet a common dir naming no Git repository authorizes nothing.
          await expect(guard.assertVerificationRepositories(request, { directories: [repo, repo], commonDir: join(root, "bare-store") }))
            .rejects.toMatchObject({ code: "INVALID_CWD" });
          // A common dir `.git` whose parent is a plain directory (not a Git checkout) is rejected, never accepted as a top-level.
          await expect(guard.assertVerificationRepositories(request, { directories: [repo], commonDir: join(plain, ".git") }))
            .rejects.toMatchObject({ code: "INVALID_CWD" });
          await expect(guard.assertVerificationRepositories(request, { directories: [repo], commonDir: join(repo, ".git"), targetRepoPath: plain }))
            .rejects.toMatchObject({ code: "INVALID_CWD" });
          // The recorded target repository must belong to the stage's own Git common dir.
          const other = join(root, "other-repo");
          await mkdir(other);
          git(other, "init", "-q");
          await expect(guard.assertVerificationRepositories(request, { directories: [repo], commonDir: join(repo, ".git"), targetRepoPath: other }))
            .rejects.toMatchObject({ code: "INVALID_CWD" });
          // The matching repository is accepted, with or without an explicit target path.
          await expect(guard.assertVerificationRepositories(request, { directories: [repo], commonDir: join(repo, ".git") })).resolves.toBeUndefined();
          await expect(guard.assertVerificationRepositories(request, { directories: [repo], commonDir: join(repo, ".git"), targetRepoPath: repo }))
            .resolves.toBeUndefined();
        });
      });

      describe("delegated source provenance (verified_checkout)", () => {
        async function buildAndInspect(planId: string) {
          savePlan({
            plan_id: planId, cwd: repo,
            items: [writeItem("build"), readonlyItem("inspect", { depends_on: ["build"], cwd_from: "build", role: "testing", prompt: script(say("tests green")) })],
          });
          const build = await buildFeature(planId, "build");
          return { build, run: () => runner.run({ plan_id: planId, subtask_id: "inspect" }) };
        }
        const verify = (build: { job_id: string }, inspect: { job_id: string }) => runner.integrate({
          action: "record_verification", job_ids: [build.job_id], status: "passed", check_id: "sandbox-tests", source_job_id: inspect.job_id,
        });
        const REFUSED = { code: "INVALID_INPUT", message: expect.stringContaining("did not record having run in a clean checkout of exactly this artifact") };

        it("records the observed checkout, persists it in meta.json and accepts a source that matches the artifact", async () => {
          const { build, run } = await buildAndInspect("vc-ok");
          const inspect = await run();
          expect(inspect.status).toBe("completed");
          expect(inspect.verified_checkout).toEqual({
            cwd: await realpath(inspect.effective_cwd), head: build.worktree!.result_commit, tree: build.worktree!.artifact_digest,
          });
          expect((await readMeta(inspect)).verified_checkout).toEqual(inspect.verified_checkout);
          await expect(verify(build, inspect)).resolves.toMatchObject({ verification: { source: "delegated_sandbox", source_job_id: inspect.job_id } });
        });

        it("refuses a source without verified_checkout, or whose recorded head, tree or directory differs from the attested artifact", async () => {
          const { build, run } = await buildAndInspect("vc-refuse");
          const inspect = await run();
          const record = liveJobs(runner).get(inspect.job_id)!.record;
          const original = structuredClone(record.verified_checkout);
          for (const [what, tamper] of [
            ["missing", () => { delete record.verified_checkout; }],
            ["head", () => { record.verified_checkout = { ...original, head: "1".repeat(40) }; }],
            ["tree", () => { record.verified_checkout = { ...original, tree: "2".repeat(40) }; }],
            ["directory", () => { record.verified_checkout = { ...original, cwd: repo }; }],
          ] as const) {
            tamper();
            await expect(verify(build, inspect), what).rejects.toMatchObject(REFUSED);
          }
          expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
          record.verified_checkout = original;
          await expect(verify(build, inspect)).resolves.toMatchObject({ verification: { source: "delegated_sandbox" } });
        });

        it("never lets a check vouch for a checkout it dirtied while running, even when the checkout is cleaned afterwards", async () => {
          savePlan({
            plan_id: "vc-dirty", cwd: repo,
            items: [writeItem("build"), readonlyItem("inspect", { depends_on: ["build"], cwd_from: "build", role: "testing" })],
          });
          const build = await buildFeature("vc-dirty", "build");
          // The check itself leaves an uncommitted file in the checkout it runs in.
          const inspect = await runner.run({
            plan_id: "vc-dirty", subtask_id: "inspect",
            prompt: script(writeFileCode("stray.txt", "uncommitted edit made during the check\n") + say("tests green")),
          });
          const stray = join(build.worktree!.path, "stray.txt");
          await rm(stray, { force: true });
          expect(inspect.verified_checkout).toBeUndefined();
          await expect(verify(build, inspect)).rejects.toMatchObject(REFUSED);
          expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
        });

        it("refuses to start a check on an upstream worktree that already holds uncommitted changes", async () => {
          const { build, run } = await buildAndInspect("vc-predirty");
          await writeFile(join(build.worktree!.path, "stray.txt"), "uncommitted edit before the check\n");
          const inspect = await run();
          expect(inspect).toMatchObject({ status: "failed", error: { code: "WORKTREE_ERROR" } });
          await expect(verify(build, inspect)).rejects.toMatchObject({ code: "INVALID_INPUT" });
          expect(runner.getJob(build.job_id)?.verification).toBeUndefined();
        });
      });

      describe("job meta and node verification ordering", () => {
        it("serializes recordIntegrationJobs with attachJobVerification: both integrated and verification survive", async () => {
          savePlan({ plan_id: "meta-race", cwd: repo, items: [writeItem("feat")] });
          const job = await buildFeature("meta-race", "feat");
          // recordIntegrationJobs waits for the per-job meta lock that attachJobVerification also takes.
          let release!: () => void;
          const hold = internals(runner).withJobMetaLock(job.job_id, () => new Promise<void>((resolveHold) => { release = resolveHold; }));
          await waitFor(() => release !== undefined || undefined, "the job meta lock to be held");
          let settled = false;
          const recording = internals(runner).recordIntegrationJobs([job.job_id], new Set<string>(), true).then(() => { settled = true; });
          await sleep(300);
          expect(settled).toBe(false);
          expect((await readMeta(job)).worktree.integrated).toBeUndefined();
          release();
          await hold;
          await recording;
          expect((await readMeta(job)).worktree.integrated).toBe(true);

          // The other order, and truly concurrent: neither writer clobbers the other.
          const second = await buildFeature("meta-race", "feat", "second.txt", "second\n");
          await Promise.all([
            internals(runner).recordIntegrationJobs([second.job_id], new Set([second.job_id]), true),
            runner.integrate({ action: "record_verification", job_ids: [second.job_id], status: "passed", check_id: "npm-test" }),
          ]);
          const meta = await readMeta(second);
          expect(meta.worktree).toMatchObject({ integrated: true, cleaned: true });
          expect(meta.verification).toMatchObject({ status: "passed", check_id: "npm-test" });
        });

        it("stamps the node with the evidence time, refuses an older record, and starts a new attempt unverified", async () => {
          savePlan({ plan_id: "node-order", cwd: repo, items: [writeItem("feat")] });
          const job = await buildFeature("node-order", "feat");
          const recorded = await runner.integrate({ action: "record_verification", job_ids: [job.job_id], status: "passed", check_id: "npm-test" });
          const at = recorded.verification!.recorded_at;
          await runner.getPersistedPlan("node-order");
          expect((await runner.getPersistedPlan("node-order"))?.nodes.feat.state).toMatchObject({ verification_status: "passed", verification_recorded_at: at });
          const guard = { expectedJobId: job.job_id, expectedCommit: job.worktree!.result_commit!, recordedAt: new Date(Date.parse(at) - 60_000).toISOString() };
          expect(await ledgerOf(runner).recordNodeVerification("node-order", "feat", "failed", guard)).toBe(false);
          expect((await runner.getPersistedPlan("node-order"))?.nodes.feat.state.verification_status).toBe("passed");
          // A new attempt of the node never inherits the older attempt's status or its stamp.
          const rerun = await runner.run({ plan_id: "node-order", subtask_id: "feat", prompt: script(writeFileCode("again.txt", "again\n") + say("again")) });
          expect(rerun.status).toBe("completed");
          const state = (await runner.getPersistedPlan("node-order"))!.nodes.feat.state;
          expect(state.latest_job_id).toBe(rerun.job_id);
          expect(state.verification_status).toBeUndefined();
          expect(state.verification_recorded_at).toBeUndefined();
        });
      });
    });
  });
});
