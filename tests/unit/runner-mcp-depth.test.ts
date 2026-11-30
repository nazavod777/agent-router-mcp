import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry, DRIVER_ECOSYSTEM_ENVELOPES, harnessEcosystemEnvelopes } from "../../src/adapters/registry.js";
import type { BuildInvocationInput, CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { mergeMcpTightening, OrchestratorRunner, type RunJobRequest, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { DriverKind, JobRecord } from "../../src/types.js";

const OK_SCRIPT = 'console.log(JSON.stringify("done"))';
const IDLE_SCRIPT = "setInterval(() => {}, 1_000)";
/** Exit code the mock parser reports as a reroutable, model-scoped PROMPT_TOO_LARGE failure (no cooldown on the harness). */
const OVERLOADED_EXIT = 75;
const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION" };
const BLOCKED = { code: "RECURSION_BLOCKED" };
const TERMINAL = ["completed", "failed", "cancelled", "timed_out"];

describe("runner: tighten-only MCP policy and depth gates", () => {
  let root: string;
  let configPath: string;
  let runner: OrchestratorRunner | undefined;
  let invocations: BuildInvocationInput[];
  /** Read on every call by the runner, so a test can raise ORCH_DEPTH after a job started. */
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-runner-mcp-")));
    configPath = join(root, "override.toml");
    invocations = [];
    env = {};
  });

  afterEach(async () => {
    try {
      env.ORCH_DEPTH = "0";
      await runner?.shutdown();
    } finally {
      runner = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * A sandboxed mock codex (so MCP, not the sandbox, decides) and a mock pi that cannot filter MCP servers, each declaring its
   * stock ecosystem envelopes; `undeclared` drivers omit them, like a replacement adapter that predates the field.
   */
  async function configure(toml: string, undeclared: readonly DriverKind[] = []): Promise<OrchestratorRunner> {
    await writeFile(configPath, toml);
    const adapterFor = (driver: DriverKind): CliAdapter => ({
      driver,
      ...(undeclared.includes(driver) ? {} : { ecosystemEnvelopes: DRIVER_ECOSYSTEM_ENVELOPES[driver] }),
      securityGuarantees: { readonly: "os_sandbox", write: "os_sandbox" },
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        invocations.push(input);
        return { command: process.execPath, args: ["-e", input.prompt], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [] };
      },
      createStreamParser() {
        const lines: string[] = [];
        return {
          pushLine(line) { if (line) lines.push(JSON.parse(line) as string); },
          finish(input) {
            if (input.exitCode === OVERLOADED_EXIT) {
              return { ok: false, summary: "", error: { code: "PROMPT_TOO_LARGE", message: "The prompt is too large for this model.", retryable: false, failure_scope: "model" } };
            }
            return { ok: input.exitCode === 0, summary: lines.join("\n") };
          },
        };
      },
    } as unknown as CliAdapter);
    const adapters = { codex: adapterFor("codex"), pi: adapterFor("pi") } as Partial<Record<DriverKind, CliAdapter>>;
    runner = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: {
        get(driver) {
          const adapter = adapters[driver];
          if (!adapter) throw new Error("Unknown mock driver");
          return adapter;
        },
        async probeHarness() { throw new Error("No live probe expected"); },
        // Only the mocked drivers count as ready, so an auto_advance reroute can only pick one of them.
        getCachedHealth: (id, harness) => adapters[harness.driver] ? ({
          harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
          security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
        }) : undefined,
      },
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"),
      allowedCwdRoots: [root],
      env,
      terminateGraceMs: 80,
      cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    return runner;
  }

  const writeRun = (extra: Partial<RunJobRequest> = {}): RunJobRequest => ({
    cwd: root, prompt: OK_SCRIPT, harness: "codex", model: "gpt-5.5", mode: "write", ...extra,
  });

  async function modelOf(harness: string): Promise<string> {
    const config = new ConfigManager({ userPath: configPath }).reloadIfChanged();
    return Object.entries(config.models).find(([, model]) => model.harness === harness)![0];
  }

  async function finished(job: JobRecord): Promise<JobRecord> {
    let current = runner!.getJob(job.job_id)!;
    while (!TERMINAL.includes(current.status)) {
      [current] = await runner!.waitForStatus({ jobIds: [job.job_id], sinceVersion: current.version, waitMs: 2_000 });
    }
    return current;
  }

  /** Waits (bounded) until the plan's node has a terminal job, since auto_advance starts it in the background. */
  async function waitForJob(planId: string, subtaskId: string, deadlineMs = 10_000): Promise<JobRecord> {
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      const job = runner!.listJobs({ planId }).find((candidate) => candidate.subtask_id === subtaskId);
      if (job) return finished(job);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No job for ${planId}/${subtaskId} within ${deadlineMs} ms`);
  }

  /** Waits until every in-flight auto_advance step of the plan has settled (the runner tracks them per plan). */
  async function settleAdvance(planId: string): Promise<void> {
    const admissions = (runner as unknown as { inFlightPlanAdmissions: Map<string, Set<Promise<unknown>>> }).inFlightPlanAdmissions;
    for (let pending = admissions.get(planId); pending?.size; pending = admissions.get(planId)) {
      await Promise.allSettled([...pending]);
    }
  }

  describe("MCP policy resolution", () => {
    it("passes the configured policy to the adapter and lets a run narrow it", async () => {
      await configure('[harnesses.codex]\ninherit_mcp = true\nmcp_allowlist = ["github", "docs"]\n');
      const model = await modelOf("codex");
      await finished(await runner!.run(writeRun({ model })));
      await finished(await runner!.run(writeRun({ model, mcp_allowlist: ["docs"] })));
      await finished(await runner!.run(writeRun({ model, inherit_mcp: false })));
      await finished(await runner!.run(writeRun({ model, mode: "readonly" })));
      expect(invocations.map(({ inheritMcp, mcpAllowlist }) => ({ inheritMcp, mcpAllowlist }))).toEqual([
        { inheritMcp: true, mcpAllowlist: ["github", "docs"] },
        { inheritMcp: true, mcpAllowlist: ["docs"] },
        { inheritMcp: false, mcpAllowlist: undefined },
        { inheritMcp: false, mcpAllowlist: undefined },
      ]);
    });

    it("refuses every widening before the working directory is even inspected", async () => {
      await configure('[harnesses.codex]\ninherit_mcp = true\nmcp_allowlist = ["github"]\n\n[harnesses.pi]\ninherit_mcp = false\n');
      const model = await modelOf("codex");
      // A missing directory would fail later with its own error; the policy refusal must come first.
      const missingCwd = join(root, "does-not-exist");
      await expect(runner!.run(writeRun({ model, cwd: missingCwd, mcp_allowlist: ["github", "shell"] }))).rejects.toMatchObject(VIOLATION);
      await expect(runner!.run(writeRun({ model, cwd: missingCwd, mcp_allowlist: ["agent-router"] }))).rejects.toMatchObject(VIOLATION);
      await expect(runner!.run(writeRun({ model, cwd: missingCwd, mode: "readonly", inherit_mcp: true }))).rejects.toMatchObject(VIOLATION);
      await expect(runner!.run(writeRun({ model, cwd: missingCwd, mode: "readonly", mcp_allowlist: ["github"] }))).rejects.toMatchObject(VIOLATION);
      const piModel = await modelOf("pi");
      await expect(runner!.run(writeRun({ harness: "pi", model: piModel, cwd: missingCwd, inherit_mcp: true }))).rejects.toMatchObject(VIOLATION);
      expect(invocations).toEqual([]);
      // No job directory was created either.
      expect(await readdir(join(root, "runs")).catch(() => [])).toEqual([]);
    });

    it("refuses effective MCP in a write run when allow_unsandboxed_write is false", async () => {
      await configure("[defaults]\nallow_unsandboxed_write = false\ninherit_mcp = true\n");
      const model = await modelOf("codex");
      await expect(runner!.run(writeRun({ model }))).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("allow_unsandboxed_write") });
      await finished(await runner!.run(writeRun({ model, inherit_mcp: false })));
      await finished(await runner!.run(writeRun({ model, mode: "readonly" })));
      expect(invocations.map(({ inheritMcp }) => inheritMcp)).toEqual([false, false]);
    });

    it("refuses an allowlist on a driver or wrapper harness that cannot filter MCP servers one by one", async () => {
      // A binary path override makes the stock codex harness a wrapper: its envelope is no longer verified.
      await configure(["[defaults]", "inherit_mcp = true", 'mcp_allowlist = ["github"]', "", "[harnesses.codex]", 'binary = "/custom/bin/codex"', ""].join("\n"));
      await expect(runner!.run(writeRun({ harness: "pi", model: await modelOf("pi") })))
        .rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("selective MCP allowlist") });
      await expect(runner!.run(writeRun({ model: await modelOf("codex") })))
        .rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("selective MCP allowlist") });
      // Switching MCP off for the run is always possible.
      await finished(await runner!.run(writeRun({ harness: "pi", model: await modelOf("pi"), mcp_allowlist: [] })));
      expect(invocations.map(({ harnessId, inheritMcp }) => [harnessId, inheritMcp])).toEqual([["pi", false]]);
    });

    it("refuses an allowlist on a replacement adapter that declares no ecosystem envelopes instead of trusting the stock driver", async () => {
      const undeclared = { driver: "codex", securityGuarantees: { readonly: "os_sandbox", write: "os_sandbox" } } as unknown as CliAdapter;
      const registry = new AdapterRegistry({ adapters: [undeclared] });
      const harness = { driver: "codex" as const, binary: "codex" };
      expect(harnessEcosystemEnvelopes(registry.get("codex"), harness).write)
        .toEqual({ instructions: "unknown", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" });
      // The stock adapter still declares its verified selective allowlist.
      expect(harnessEcosystemEnvelopes(new AdapterRegistry().get("codex"), harness).write.mcp_isolation).toBe("selective_allowlist");

      await configure('[harnesses.codex]\ninherit_mcp = true\nmcp_allowlist = ["github", "docs"]\n', ["codex"]);
      const model = await modelOf("codex");
      await expect(runner!.run(writeRun({ model }))).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("selective MCP allowlist") });
      await expect(runner!.run(writeRun({ model, mcp_allowlist: ["docs"] }))).rejects.toMatchObject(VIOLATION);
      // Switching MCP off needs no claim.
      await finished(await runner!.run(writeRun({ model, inherit_mcp: false })));
      expect(invocations.map(({ inheritMcp }) => inheritMcp)).toEqual([false]);
    });

    it("keeps a request's MCP arguments in the idempotency fingerprint", async () => {
      await configure('[harnesses.codex]\ninherit_mcp = true\nmcp_allowlist = ["github", "docs"]\n');
      const model = await modelOf("codex");
      const first = await finished(await runner!.run(writeRun({ model, client_request_id: "mcp-1", mcp_allowlist: ["docs"] })));
      const replay = await runner!.run(writeRun({ model, client_request_id: "mcp-1", mcp_allowlist: ["docs"] }));
      expect(replay.job_id).toBe(first.job_id);
      await expect(runner!.run(writeRun({ model, client_request_id: "mcp-1", mcp_allowlist: ["github"] }))).rejects.toThrow();
      expect(invocations).toHaveLength(1);
    });
  });

  describe("plan batch launch and evicted-plan replay", () => {
    const CONFIG = '[harnesses.codex]\ninherit_mcp = true\nmcp_allowlist = ["github", "docs"]\n';
    const item = (id: string, harness: string, model: string): StoredPlanItem =>
      ({ id, harness, model, effort: "low", mode: "write", isolation: "shared", prompt: `console.log(JSON.stringify(${JSON.stringify(id)}))` } as StoredPlanItem);

    it("checks launch=ready MCP tightening against every node before any node starts", async () => {
      await configure(CONFIG);
      runner!.savePlan({ plan_id: "mixed", cwd: root, items: [item("a", "codex", await modelOf("codex")), item("b", "pi", await modelOf("pi"))] });
      // pi keeps MCP off in config, so an allowlist would widen it there: the whole batch is refused, codex included.
      await expect(runner!.launchReady("mixed", { mcp_allowlist: ["docs"] })).rejects.toMatchObject(VIOLATION);
      // An allowlist outside codex's own configured one is a widening too.
      await expect(runner!.launchReady("mixed", { mcp_allowlist: ["shell"] })).rejects.toMatchObject(VIOLATION);
      expect(invocations).toEqual([]);
      expect(runner!.listJobs({})).toEqual([]);
    });

    it("applies launch=ready MCP tightening to every launched write node, leaving readonly nodes with MCP off", async () => {
      await configure(CONFIG);
      const model = await modelOf("codex");
      runner!.savePlan({ plan_id: "narrow", cwd: root, items: [item("w", "codex", model), { ...item("r", "codex", model), mode: "readonly" }] });
      const batch = await runner!.launchReady("narrow", { mcp_allowlist: ["docs"] });
      expect(batch.skipped).toEqual([]);
      expect(batch.launched).toHaveLength(2);
      await Promise.all(batch.launched.map(finished));
      runner!.savePlan({ plan_id: "off", cwd: root, items: [item("o", "codex", model)] });
      await Promise.all((await runner!.launchReady("off", { inherit_mcp: false })).launched.map(finished));
      const bySubtask = Object.fromEntries(invocations.map((input) => [JSON.parse(/JSON\.stringify\(("\w+")\)/.exec(input.prompt)![1]) as string,
        { inheritMcp: input.inheritMcp, mcpAllowlist: input.mcpAllowlist }]));
      expect(bySubtask).toEqual({
        w: { inheritMcp: true, mcpAllowlist: ["docs"] },
        r: { inheritMcp: false, mcpAllowlist: undefined },
        o: { inheritMcp: false, mcpAllowlist: undefined },
      });
    });

    it("carries launch=ready MCP tightening through a readonly wave to every later auto_advance write wave", async () => {
      await configure(CONFIG);
      const model = await modelOf("codex");
      runner!.savePlan({
        plan_id: "waves", cwd: root, auto_advance: true,
        items: [
          { ...item("r", "codex", model), mode: "readonly" },
          { ...item("w", "codex", model), depends_on: ["r"] },
          { ...item("w2", "codex", model), depends_on: ["w"] },
        ],
      });
      const batch = await runner!.launchReady("waves", { mcp_allowlist: ["docs"] });
      expect(batch.launched.map((job) => job.subtask_id)).toEqual(["r"]);
      const last = await waitForJob("waves", "w2");
      expect(last.status).toBe("completed");
      expect(invocations.map(({ mode, inheritMcp, mcpAllowlist }) => ({ mode, inheritMcp, mcpAllowlist }))).toEqual([
        { mode: "readonly", inheritMcp: false, mcpAllowlist: undefined },
        { mode: "write", inheritMcp: true, mcpAllowlist: ["docs"] },
        { mode: "write", inheritMcp: true, mcpAllowlist: ["docs"] },
      ]);
      // Negative control: without a launch tightening the later waves get the configured allowlist.
      invocations = [];
      runner!.savePlan({
        plan_id: "plain", cwd: root, auto_advance: true,
        items: [{ ...item("r", "codex", model), mode: "readonly" }, { ...item("w", "codex", model), depends_on: ["r"] }],
      });
      await runner!.launchReady("plain");
      await waitForJob("plain", "w");
      expect(invocations.map(({ mcpAllowlist }) => mcpAllowlist)).toEqual([undefined, ["github", "docs"]]);
    });

    it("carries inherit_mcp: false from a launch through later auto_advance waves", async () => {
      await configure(CONFIG);
      const model = await modelOf("codex");
      runner!.savePlan({
        plan_id: "off-waves", cwd: root, auto_advance: true,
        items: [{ ...item("r", "codex", model), mode: "readonly" }, { ...item("w", "codex", model), depends_on: ["r"] }],
      });
      await runner!.launchReady("off-waves", { inherit_mcp: false });
      await waitForJob("off-waves", "w");
      expect(invocations.map(({ inheritMcp }) => inheritMcp)).toEqual([false, false]);
    });

    it.each([
      ["inherit_mcp: false from a launch", "launch", { inherit_mcp: false }, { inheritMcp: false, mcpAllowlist: undefined }],
      ["inherit_mcp: false from a direct run", "run", { inherit_mcp: false }, { inheritMcp: false, mcpAllowlist: undefined }],
      ["a narrower allowlist from a launch", "launch", { mcp_allowlist: ["docs"] }, { inheritMcp: true, mcpAllowlist: ["docs"] }],
    ] as const)("keeps %s on a readonly prerequisite when an unrestricted sibling finishes later and auto_advance starts the converging node",
      async (_label, how, narrowing, expected) => {
        await configure(CONFIG);
        const model = await modelOf("codex");
        const release = join(root, "release-b");
        runner!.savePlan({
          plan_id: "converge", cwd: root, auto_advance: true,
          items: [{ ...item("a", "codex", model), mode: "readonly" }, item("b", "codex", model), { ...item("w", "codex", model), depends_on: ["a", "b"] }],
        });
        // b starts first with no tightening and holds until released, so it is still running when a's auto_advance step runs.
        const holdThenSay = `const fs = require("node:fs"); const end = Date.now() + 10000; const tick = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(tick); console.log(JSON.stringify("b")); }
          else if (Date.now() > end) process.exit(3); }, 10);`;
        const sibling = await runner!.run({ plan_id: "converge", subtask_id: "b", prompt: holdThenSay, async: true });
        const narrowed = how === "launch"
          ? (await runner!.launchReady("converge", { ...narrowing })).launched
          : [await runner!.run({ plan_id: "converge", subtask_id: "a", ...narrowing })];
        expect(narrowed.map((job) => job.subtask_id)).toEqual(["a"]);
        await finished(narrowed[0]);
        // a's auto_advance step finds w still blocked on b; only b's own (untightened) wave can start w.
        await settleAdvance("converge");
        expect(runner!.listJobs({ planId: "converge" }).some((job) => job.subtask_id === "w")).toBe(false);
        await writeFile(release, "");
        expect((await finished(sibling)).status).toBe("completed");
        expect((await waitForJob("converge", "w")).status).toBe("completed");
        const converged = invocations.find((input) => input.prompt.includes('"w"'))!;
        expect({ inheritMcp: converged.inheritMcp, mcpAllowlist: converged.mcpAllowlist }).toEqual(expected);
      });

    it("re-reads the plan's merged MCP tightening after the plan read, right before admitting an auto_advance node", async () => {
      await configure(CONFIG);
      const model = await modelOf("codex");
      runner!.savePlan({
        plan_id: "overlap", cwd: root, auto_advance: true,
        items: [item("a", "codex", model), { ...item("w", "codex", model), depends_on: ["a"] }],
      });
      // Deterministic overlap: while a's auto_advance step awaits the plan read, another prerequisite's completion narrows the plan.
      const internals = runner as unknown as { notePlanMcpTightening(planId: string, tightening: object): void };
      const readPlan = runner!.getPersistedPlan.bind(runner);
      let injected = false;
      runner!.getPersistedPlan = async (planId: string) => {
        const plan = await readPlan(planId);
        const a = runner!.listJobs({ planId: "overlap" }).find((job) => job.subtask_id === "a");
        if (!injected && a?.status === "completed") {
          injected = true;
          internals.notePlanMcpTightening("overlap", { inherit_mcp: false });
        }
        return plan;
      };
      const [first] = (await runner!.launchReady("overlap")).launched;
      await finished(first);
      expect((await waitForJob("overlap", "w")).status).toBe("completed");
      expect(injected).toBe(true);
      expect(invocations.map(({ inheritMcp, mcpAllowlist }) => ({ inheritMcp, mcpAllowlist }))).toEqual([
        { inheritMcp: true, mcpAllowlist: ["github", "docs"] },
        { inheritMcp: false, mcpAllowlist: undefined },
      ]);
    });

    it("gives an automatic reroute the plan's merged MCP tightening, not only the failed job's own request", async () => {
      await configure(`${CONFIG}\n[harnesses.pi]\nenabled = false\n`);
      const model = await modelOf("codex");
      // A shared write is reroutable only from a git checkout its failed attempt left unchanged.
      const repo = join(root, "repo");
      await mkdir(repo);
      await writeFile(join(repo, "tracked.txt"), "one\n");
      for (const args of [["init", "-q"], ["add", "."], ["commit", "-qm", "Initial"]]) {
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stdio: "ignore" });
      }
      runner!.savePlan({
        plan_id: "reroute-mcp", cwd: repo, auto_advance: true,
        // f has no stored prompt, so r's own auto_advance wave skips it and only the direct run below starts it.
        items: [{ ...item("r", "codex", model), mode: "readonly" }, { ...item("f", "codex", model), prompt: undefined }],
      });
      // A readonly launch narrows the plan to MCP off; the write node then runs directly under its own (configured) policy.
      const [readonlyJob] = (await runner!.launchReady("reroute-mcp", { inherit_mcp: false })).launched;
      expect(readonlyJob.subtask_id).toBe("r");
      await finished(readonlyJob);
      await settleAdvance("reroute-mcp");
      const failed = await finished(await runner!.run({ plan_id: "reroute-mcp", subtask_id: "f", prompt: `process.exit(${OVERLOADED_EXIT})` }));
      expect(failed.error).toMatchObject({ code: "PROMPT_TOO_LARGE", safe_to_reroute: true });
      const deadline = Date.now() + 3_000;
      while (invocations.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      await settleAdvance("reroute-mcp");
      const [, own, reroute] = invocations;
      expect({ inheritMcp: own.inheritMcp, mcpAllowlist: own.mcpAllowlist }).toEqual({ inheritMcp: true, mcpAllowlist: ["github", "docs"] });
      expect(reroute, "the rerouted invocation").toBeDefined();
      expect(reroute.prompt).toBe(own.prompt);
      expect({ inheritMcp: reroute.inheritMcp, mcpAllowlist: reroute.mcpAllowlist }).toEqual({ inheritMcp: false, mcpAllowlist: undefined });
    });

    it("never evicts an active plan's MCP tightening under cache pressure", async () => {
      await configure(CONFIG);
      const internals = runner as unknown as {
        notePlanMcpTightening(planId: string, tightening: object): void;
        planMcpTightening: Map<string, object>;
        inFlightPlanAdmissions: Map<string, Set<Promise<unknown>>>;
      };
      internals.inFlightPlanAdmissions.set("pinned", new Set([new Promise(() => undefined)]));
      try {
        internals.notePlanMcpTightening("pinned", { inherit_mcp: false });
        internals.notePlanMcpTightening("idle-oldest", { mcp_allowlist: ["docs"] });
        for (let index = 0; index < 1_000; index++) internals.notePlanMcpTightening(`idle-${index}`, { mcp_allowlist: ["docs"] });
        expect(internals.planMcpTightening.get("pinned")).toEqual({ inherit_mcp: false });
        expect(internals.planMcpTightening.has("idle-oldest")).toBe(false);
        expect(internals.planMcpTightening.size).toBe(1_000);
      } finally {
        internals.inFlightPlanAdmissions.delete("pinned");
      }
    });

    it("merges MCP tightenings tightest-wins", () => {
      expect(mergeMcpTightening(undefined, undefined)).toBeUndefined();
      expect(mergeMcpTightening({ inherit_mcp: true }, {})).toBeUndefined();
      expect(mergeMcpTightening({ inherit_mcp: true }, { inherit_mcp: false })).toEqual({ inherit_mcp: false });
      expect(mergeMcpTightening({ mcp_allowlist: ["docs"] }, { inherit_mcp: false })).toEqual({ inherit_mcp: false });
      expect(mergeMcpTightening({ mcp_allowlist: ["github", "docs"] }, undefined)).toEqual({ mcp_allowlist: ["github", "docs"] });
      expect(mergeMcpTightening({ mcp_allowlist: ["github", "docs"] }, { mcp_allowlist: ["docs", "shell"] })).toEqual({ mcp_allowlist: ["docs"] });
      expect(mergeMcpTightening({ mcp_allowlist: ["github"] }, { mcp_allowlist: ["docs"] })).toEqual({ mcp_allowlist: [] });
    });

    it("refuses launch=ready without overrides before any node starts when a node's configured MCP policy is unusable", async () => {
      await configure("[defaults]\nallow_unsandboxed_write = false\n\n[harnesses.codex]\ninherit_mcp = true\n");
      const model = await modelOf("codex");
      runner!.savePlan({ plan_id: "bad-config", cwd: root, items: [{ ...item("r", "codex", model), mode: "readonly" }, item("w", "codex", model)] });
      await expect(runner!.launchReady("bad-config")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("allow_unsandboxed_write") });
      expect(invocations).toEqual([]);
      expect(runner!.listJobs({})).toEqual([]);
      // The readonly node alone is fine: it always runs with MCP off.
      runner!.savePlan({ plan_id: "readonly-only", cwd: root, items: [{ ...item("r", "codex", model), mode: "readonly" }] });
      expect((await runner!.launchReady("readonly-only")).launched).toHaveLength(1);
    });

    it("refuses an evicted-plan replay whose inherit_mcp or mcp_allowlist changed", async () => {
      await configure(CONFIG);
      runner!.savePlan({ plan_id: "evict", cwd: root, items: [item("a", "codex", await modelOf("codex"))] });
      const first = await finished(await runner!.run({ plan_id: "evict", subtask_id: "a", client_request_id: "evict-mcp", mcp_allowlist: ["docs"] }));
      // Evict the plan from memory, so the retry is answered by the evicted-plan replay path.
      (runner as unknown as { plans: Map<string, unknown> }).plans.delete("evict");
      const replay = await runner!.run({ plan_id: "evict", subtask_id: "a", client_request_id: "evict-mcp", mcp_allowlist: [" docs ", "docs"] });
      expect(replay.job_id).toBe(first.job_id);
      for (const changed of [{ mcp_allowlist: ["github"] }, {}, { inherit_mcp: false }, { inherit_mcp: true, mcp_allowlist: ["docs"] }]) {
        await expect(runner!.run({ plan_id: "evict", subtask_id: "a", client_request_id: "evict-mcp", ...changed }), JSON.stringify(changed))
          .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      }
      expect(invocations).toHaveLength(1);
    });
  });

  describe("depth gates on mutating entry points", () => {
    const AT_LIMIT = { ORCH_DEPTH: "2", ORCH_MAX_DEPTH: "2" };

    it("blocks cancelJob and cancelPlan at the depth limit without touching the job or the plan", async () => {
      await configure("[defaults]\norch_max_depth = 2\n");
      const model = await modelOf("codex");
      runner!.savePlan({ plan_id: "plan-1" } as never);
      const job = await runner!.run(writeRun({ model, mode: "readonly", prompt: IDLE_SCRIPT, async: true }));
      Object.assign(env, AT_LIMIT);
      await expect(runner!.cancelJob(job.job_id, { cleanupWorktree: true })).rejects.toMatchObject(BLOCKED);
      await expect(runner!.cancelJob("unknown-job")).rejects.toMatchObject(BLOCKED);
      await expect(runner!.cancelPlan("plan-1")).rejects.toMatchObject(BLOCKED);
      expect(TERMINAL).not.toContain(runner!.getJob(job.job_id)!.status);
      expect(runner!.getPlan("plan-1")).not.toHaveProperty("auto_advance_paused");

      env.ORCH_DEPTH = "1";
      await expect(runner!.cancelJob(job.job_id)).resolves.toMatchObject({ status: "cancelled" });
    });

    it("blocks integrate stage, apply and discard at the depth limit but still lets check run", async () => {
      await configure("[defaults]\norch_max_depth = 2\n");
      Object.assign(env, AT_LIMIT);
      for (const action of ["stage", "apply", "discard"] as const) {
        await expect(runner!.integrate({ action, plan_id: "missing", integration_id: "stage-1", target_cwd: root }), action)
          .rejects.toMatchObject(BLOCKED);
      }
      const check = await runner!.integrate({ action: "check", plan_id: "missing" }).catch((error: unknown) => error);
      expect(check).not.toMatchObject(BLOCKED);
    });

    it("lets the same calls through below the limit", async () => {
      await configure("[defaults]\norch_max_depth = 2\n");
      env.ORCH_DEPTH = "1";
      await expect(runner!.cancelJob("unknown-job")).resolves.toBeUndefined();
      const stage = await runner!.integrate({ action: "stage", plan_id: "missing" }).catch((error: unknown) => error);
      expect(stage).not.toMatchObject(BLOCKED);
    });
  });
});
