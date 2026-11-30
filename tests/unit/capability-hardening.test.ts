import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildInvocationInput, CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { OrchestratorRunner, type RunJobRequest, type StoredPlan, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { HarnessHealth, StructuredError } from "../../src/types.js";

const CODEX_MODEL = "gpt-6.2-sol";
const CLAUDE_MODEL = "claude-sonnet-5-5";

const claudeItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ harness: "claude", model: CLAUDE_MODEL, effort: "low", id, mode: "readonly", isolation: "shared", prompt: "inspect", ...extra });
const codexItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ harness: "codex", model: CODEX_MODEL, effort: "medium", id, mode: "readonly", isolation: "shared", prompt: "inspect", ...extra });

async function catchStructured(promise: Promise<unknown>): Promise<StructuredError> {
  try {
    await promise;
  } catch (cause) {
    return cause as StructuredError;
  }
  throw new Error("expected the run to be refused");
}

describe("runner capability gate: saved plans, continuations, worktrees and zero-cost refusals", () => {
  let root: string;
  let repo: string;
  let runner: OrchestratorRunner;
  let invocations: BuildInvocationInput[];
  let buildInvocation: ReturnType<typeof vi.fn>;
  let probeHarness: ReturnType<typeof vi.fn>;
  let adapterProbe: ReturnType<typeof vi.fn>;
  /** When set, the next worker sleeps instead of finishing, so a short `timeout_sec` ends it as timed_out. */
  let slowWorker = false;
  let restorePath: (() => void) | undefined;
  let gitLog: string;
  let cachedHealth: Record<string, HarnessHealth>;

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
  }

  function ready(id: string, driver: HarnessHealth["driver"]): HarnessHealth {
    return {
      harness: id, driver, enabled: true, installed: true, auth_status: "ready",
      security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
    };
  }

  async function configure(defaults = ""): Promise<void> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, `[defaults]\nallow_unsandboxed_write = true\n${defaults}\n`);
    buildInvocation = vi.fn(async (input: BuildInvocationInput) => {
      invocations.push(input);
      const script = slowWorker ? "setTimeout(() => {}, 60000)" : "console.log(JSON.stringify('done'))";
      return { command: process.execPath, args: ["-e", script], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [] };
    });
    probeHarness = vi.fn(async () => { throw new Error("No live probe expected"); });
    adapterProbe = vi.fn(async () => { throw new Error("No live probe expected"); });
    const adapter: CliAdapter = {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      mapEffort: (effort) => effort,
      probe: adapterProbe,
      buildInvocation,
      createStreamParser: () => ({ pushLine() { /* ignored */ }, finish: () => ({ ok: true, summary: "done" }) }),
    };
    runner = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: { get: () => adapter, probeHarness, getCachedHealth: (id) => cachedHealth[id] },
      runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, terminateGraceMs: 80, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
  }

  const planOf = (id: string, items: StoredPlanItem[], extra: Partial<StoredPlan> = {}): StoredPlan => ({ plan_id: id, cwd: repo, items, ...extra });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-cap-hardening-")));
    repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-q");
    await writeFile(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    invocations = [];
    cachedHealth = { claude: ready("claude", "claude"), codex: ready("codex", "codex"), dsh: ready("dsh", "dsh") };
  });

  /** Puts a `git` in front of PATH that records every call before running the real Git; returns the number of calls so far. */
  async function spyOnGit(): Promise<() => Promise<number>> {
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const shimDir = join(root, "git-shim");
    gitLog = join(root, "git-calls.log");
    await mkdir(shimDir);
    await writeFile(gitLog, "");
    const shim = join(shimDir, "git");
    await writeFile(shim, `#!/bin/sh\necho "$1" >> ${JSON.stringify(gitLog)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
    await chmod(shim, 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${shimDir}:${previous ?? ""}`;
    restorePath = () => { process.env.PATH = previous; };
    return async () => (await readFile(gitLog, "utf8")).split("\n").filter(Boolean).length;
  }

  afterEach(async () => {
    restorePath?.();
    restorePath = undefined;
    slowWorker = false;
    try {
      await runner?.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("zero-cost refusal", () => {
    it("refuses a static mismatch with a cold health cache before the cwd is inspected, a probe runs or an invocation is built", async () => {
      await configure();
      cachedHealth = {};
      // The directory does not exist: only a refusal that precedes `validateCwd` (and its Git discovery) can still report the mismatch.
      const missing = join(root, "does-not-exist");
      const error = await catchStructured(runner.run({
        cwd: missing, prompt: "audit", model: CLAUDE_MODEL, mode: "readonly", requires: { external_read_paths: [join(root, "elsewhere")] },
      }));
      expect(error).toMatchObject({ code: "CAPABILITY_MISMATCH", retryable: false, failure_scope: "harness", safe_to_reroute: true });
      expect(error.details).toMatchObject({ missing: ["read_scope: host_readable"], requires: { external_read_paths: [join(root, "elsewhere")] } });
      expect(error).not.toHaveProperty("delegation_state");
      expect(buildInvocation).not.toHaveBeenCalled();
      expect(probeHarness).not.toHaveBeenCalled();
      expect(runner.listJobs()).toHaveLength(0);
    });

    it("refuses a static mismatch in a real Git working directory with zero Git calls, zero probes and zero workers (cold cache)", async () => {
      await configure();
      cachedHealth = {};
      const gitCalls = await spyOnGit();
      const requires = { external_read_paths: [join(root, "elsewhere")] };
      const error = await catchStructured(runner.run({ cwd: repo, prompt: "audit", model: CLAUDE_MODEL, mode: "readonly", requires }));
      expect(error).toMatchObject({ code: "CAPABILITY_MISMATCH", retryable: false, failure_scope: "harness", safe_to_reroute: true });
      expect(await gitCalls()).toBe(0);
      expect(probeHarness).not.toHaveBeenCalled();
      expect(adapterProbe).not.toHaveBeenCalled();
      expect(buildInvocation).not.toHaveBeenCalled();
      expect(invocations).toHaveLength(0);
      expect(runner.listJobs()).toHaveLength(0);
      // Negative control: a harness that fits the same requirement does reach Git and the worker, so the spy is live.
      const served = await runner.run({ cwd: repo, prompt: "audit", model: CODEX_MODEL, mode: "readonly", requires });
      expect(served.status).toBe("completed");
      expect(await gitCalls()).toBeGreaterThan(0);
      expect(invocations).toHaveLength(1);
    });

    it("does not start Git to look for a timed-out parent before a static refusal", async () => {
      await configure();
      runner.savePlan(planOf("auto-parent", [codexItem("one", { requires: { shell: "readonly" } })]));
      slowWorker = true;
      const first = await runner.run({ plan_id: "auto-parent", subtask_id: "one", timeout_sec: 1 });
      expect(first.status).toBe("timed_out");
      slowWorker = false;
      // The same plan id is saved again with a harness whose envelope has no shell: the retry must be refused statically.
      runner.savePlan(planOf("auto-parent", [claudeItem("one", { requires: { shell: "readonly" } })]));
      const gitCalls = await spyOnGit();
      const invocationsBefore = invocations.length;
      const error = await catchStructured(runner.run({ plan_id: "auto-parent", subtask_id: "one" }));
      expect(error.code).toBe("CAPABILITY_MISMATCH");
      expect(await gitCalls()).toBe(0);
      expect(invocations).toHaveLength(invocationsBefore);
    }, 15_000);

    it("still enforces the working directory for a harness that fits the requirements", async () => {
      await configure();
      const error = await catchStructured(runner.run({
        cwd: join(root, "does-not-exist"), prompt: "audit", model: CODEX_MODEL, mode: "readonly", requires: { shell: "readonly" },
      }));
      expect(error.code).not.toBe("CAPABILITY_MISMATCH");
      expect(buildInvocation).not.toHaveBeenCalled();
    });
  });

  describe("saved plan subtasks keep their own requires", () => {
    it("hydrates requires for a strict single-item call that omits subtask_id and refuses a different one", async () => {
      await configure("require_plan_id = true");
      const outside = join(root, "logs");
      await mkdir(outside);
      runner.savePlan(planOf("strict-plan", [codexItem("only", { requires: { external_read_paths: [outside] } })]));
      const changed = await catchStructured(runner.run({
        plan_id: "strict-plan", cwd: repo, prompt: "go", model: CODEX_MODEL, mode: "readonly", requires: { shell: "readonly" },
      }));
      expect(changed).toMatchObject({ code: "INVALID_INPUT" });
      const job = await runner.run({ plan_id: "strict-plan", cwd: repo, prompt: "go", model: CODEX_MODEL, mode: "readonly" });
      expect(job.status).toBe("completed");
      expect(job.requires).toEqual({ external_read_paths: [outside] });
    });

    it("gates a strict single-item call that omits subtask_id on the saved requires", async () => {
      await configure("require_plan_id = true");
      runner.savePlan(planOf("strict-claude", [claudeItem("only", { requires: { shell: "readonly" } })]));
      const error = await catchStructured(runner.run({
        plan_id: "strict-claude", cwd: repo, prompt: "go", model: CLAUDE_MODEL, effort: "low", mode: "readonly",
      }));
      expect(error.code).toBe("CAPABILITY_MISMATCH");
      expect(buildInvocation).not.toHaveBeenCalled();
    });

    it("never lets a continuation parent add requires to a saved item that declared none", async () => {
      await configure();
      runner.savePlan(planOf("continued", [codexItem("step")], { context_id: "task-1" }));
      const parent = await runner.run({
        cwd: repo, prompt: "first", model: CODEX_MODEL, mode: "readonly", context_id: "task-1", requires: { shell: "readonly" },
      });
      expect(parent.requires).toEqual({ shell: "readonly" });
      const child = await runner.run({ plan_id: "continued", subtask_id: "step", continue_from_job_id: parent.job_id });
      expect(child.status).toBe("completed");
      expect(child.requires).toBeUndefined();
    });

    it("resolves the plan and subtask of a bare continuation before freezing requires, so a saved item stays authoritative", async () => {
      await configure();
      runner.savePlan(planOf("joined", [codexItem("step")]));
      const parent = await runner.run({ plan_id: "joined", subtask_id: "step" });
      expect(parent.status).toBe("completed");
      // No plan_id or subtask_id: the continuation joins the saved item, which declared no requires and so accepts none.
      const refused = await catchStructured(runner.run({ continue_from_job_id: parent.job_id, requires: { shell: "readonly" } }));
      expect(refused).toMatchObject({ code: "INVALID_INPUT" });
      expect(refused.message).toMatch(/saved plan subtask/);
      const child = await runner.run({ continue_from_job_id: parent.job_id });
      expect(child).toMatchObject({ status: "completed", plan_id: "joined", subtask_id: "step", continued_from: parent.job_id });
      expect(child.requires).toBeUndefined();
    });

    it("gives a bare continuation of a saved item that has requires exactly those requires, fingerprinted the same way each time", async () => {
      await configure();
      runner.savePlan(planOf("joined-requires", [codexItem("step", { requires: { shell: "readonly" }, prompt: "original task prompt" })]));
      const parent = await runner.run({ plan_id: "joined-requires", subtask_id: "step" });
      expect(parent.requires).toEqual({ shell: "readonly" });
      const child = await runner.run({ continue_from_job_id: parent.job_id, client_request_id: "bare-continuation-1" });
      expect(child).toMatchObject({ plan_id: "joined-requires", subtask_id: "step", requires: { shell: "readonly" } });
      // A retry of the same bare call is a replay; explicit plan_id/subtask_id uses the SAME default continuation prompt & fingerprint.
      const again = await runner.run({ continue_from_job_id: parent.job_id, client_request_id: "bare-continuation-1" });
      expect(again.job_id).toBe(child.job_id);
      const explicitScope = await runner.run({
        plan_id: "joined-requires", subtask_id: "step", continue_from_job_id: parent.job_id, client_request_id: "bare-continuation-1",
      });
      expect(explicitScope.job_id).toBe(child.job_id);
      const echoed = await runner.run({ continue_from_job_id: parent.job_id, client_request_id: "bare-continuation-1", requires: { shell: "readonly" } });
      expect(echoed.job_id).toBe(child.job_id);
      const changed = await catchStructured(runner.run({ continue_from_job_id: parent.job_id, client_request_id: "bare-continuation-1", requires: { external_read_paths: [join(root, "x")] } }));
      expect(changed.code).toBe("INVALID_INPUT");
    });

    it("validates supplied requires when an evicted plan's call is replayed, including frozen paths dropped against effective cwd", async () => {
      await configure();
      const inside = join(repo, "docs");
      await mkdir(inside, { recursive: true });
      runner.savePlan(planOf("evicted", [codexItem("one", { requires: { shell: "readonly" } })]));
      const first = await runner.run({ plan_id: "evicted", subtask_id: "one", client_request_id: "evicted-1" });
      expect(first.status).toBe("completed");
      (runner as unknown as { plans: Map<string, unknown> }).plans.delete("evicted");
      const echoed = await runner.run({ plan_id: "evicted", subtask_id: "one", client_request_id: "evicted-1", requires: { shell: "readonly" } });
      expect(echoed.job_id).toBe(first.job_id);
      expect((await runner.run({ plan_id: "evicted", subtask_id: "one", client_request_id: "evicted-1" })).job_id).toBe(first.job_id);
      const changed = await catchStructured(runner.run({
        plan_id: "evicted", subtask_id: "one", client_request_id: "evicted-1", requires: { external_read_paths: [join(root, "elsewhere")] },
      }));
      expect(changed).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      const added = await catchStructured(runner.run({
        plan_id: "evicted", subtask_id: "one", client_request_id: "evicted-1", requires: { shell: "readonly", read_scope: "host_readable" },
      }));
      expect(added).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

      // Frozen saved path dropped against effective cwd still replays cleanly when echoed after plan eviction.
      runner.savePlan(planOf("evicted-local", [codexItem("one", { requires: { external_read_paths: [inside] } })]));
      const localJob = await runner.run({ plan_id: "evicted-local", subtask_id: "one", client_request_id: "evicted-local-1" });
      expect(localJob.requires).toBeUndefined();
      (runner as unknown as { plans: Map<string, unknown> }).plans.delete("evicted-local");
      const echoedFrozen = await runner.run({
        plan_id: "evicted-local", subtask_id: "one", client_request_id: "evicted-local-1", requires: { external_read_paths: [inside] },
      });
      expect(echoedFrozen.job_id).toBe(localJob.job_id);
    });

    it("reports a continuation's wrong working directory before an incompatible harness envelope", async () => {
      await configure();
      const parent = await runner.run({ cwd: repo, prompt: "first", model: CODEX_MODEL, mode: "readonly" });
      const other = join(root, "other-repo");
      await mkdir(other);
      git(other, "init", "-q");
      const refused = await catchStructured(runner.run({
        cwd: other, continue_from_job_id: parent.job_id, model: CLAUDE_MODEL, mode: "readonly", requires: { shell: "readonly" },
      }));
      expect(refused.code).toBe("INVALID_INPUT");
      expect(refused.message).toMatch(/different working directory/);
      // Control: in the parent's directory the same call is refused for its envelope, so the order is what decided above.
      const sameDirectory = await catchStructured(runner.run({
        cwd: repo, continue_from_job_id: parent.job_id, model: CLAUDE_MODEL, mode: "readonly", requires: { shell: "readonly" },
      }));
      expect(sameDirectory.code).toBe("CAPABILITY_MISMATCH");
    });

    it("still lets a continuation of a direct run inherit its parent's requires", async () => {
      await configure();
      const parent = await runner.run({ cwd: repo, prompt: "first", model: CODEX_MODEL, mode: "readonly", requires: { shell: "readonly" } });
      const child = await runner.run({ cwd: repo, continue_from_job_id: parent.job_id });
      expect(child.requires).toEqual({ shell: "readonly" });
    });

    it("judges a continuation's scope before its requirements", async () => {
      await configure();
      const parent = await runner.run({ cwd: repo, prompt: "first", model: CODEX_MODEL, mode: "readonly", context_id: "task-a" });
      const strangerScope = await catchStructured(runner.run({
        cwd: repo, continue_from_job_id: parent.job_id, model: CLAUDE_MODEL, mode: "readonly", context_id: "task-b", requires: { shell: "readonly" },
      }));
      // A different context is a scope error, reported ahead of the capability mismatch.
      expect(strangerScope.code).toBe("INVALID_INPUT");
      expect(strangerScope.message).toMatch(/different context_id/);
      const other = join(root, "other");
      await mkdir(other);
      git(other, "init", "-q");
      const elsewhere = await catchStructured(runner.run({
        cwd: other, continue_from_job_id: parent.job_id, model: CODEX_MODEL, mode: "readonly", context_id: "task-a", requires: { shell: "readonly" },
      }));
      expect(elsewhere.code).toBe("INVALID_INPUT");
      expect(elsewhere.message).toMatch(/different working directory/);
    });
  });

  describe("readonly workers that read another checkout", () => {
    it("keeps a source-checkout path for a readonly run in an isolated worktree, so a cwd_only harness is refused", async () => {
      await configure();
      const inside = join(repo, "docs");
      await mkdir(inside);
      const refused = await catchStructured(runner.run({
        cwd: repo, prompt: "audit", model: CLAUDE_MODEL, mode: "readonly", isolation: "worktree", requires: { external_read_paths: [inside] },
      }));
      expect(refused).toMatchObject({ code: "CAPABILITY_MISMATCH", details: { missing: ["read_scope: host_readable"] } });
      expect(buildInvocation).not.toHaveBeenCalled();
      // The same path in a shared run is inside cwd, always readable, and dropped.
      const shared = await runner.run({ cwd: repo, prompt: "audit", model: CLAUDE_MODEL, mode: "readonly", requires: { external_read_paths: [inside] } });
      expect(shared.status).toBe("completed");
      expect(shared.requires).toBeUndefined();
    });

    it("runs a host-readable readonly worker in a worktree with the source path still required", async () => {
      await configure();
      const job = await runner.run({
        cwd: repo, prompt: "audit", model: CODEX_MODEL, mode: "readonly", isolation: "worktree", requires: { external_read_paths: [repo] },
      });
      expect(job.status).toBe("completed");
      expect(job.requires).toEqual({ external_read_paths: [repo] });
      expect(job.effective_cwd).not.toBe(repo);
      expect(job.effective_cwd.startsWith(join(root, "worktrees"))).toBe(true);
    });

    it("resolves a cwd_from reader's upstream worktree before judging requires: the source checkout is external to it", async () => {
      await configure();
      const writer = claudeItem("build", { mode: "write", isolation: "worktree", prompt: "build" });
      runner.savePlan(planOf("reader-claude", [
        writer, claudeItem("inspect", { depends_on: ["build"], cwd_from: "build", requires: { external_read_paths: [repo] } }),
      ]));
      runner.savePlan(planOf("reader-codex", [
        { ...writer }, codexItem("inspect", { depends_on: ["build"], cwd_from: "build", requires: { external_read_paths: [repo] } }),
      ]));
      const built = await runner.run({ plan_id: "reader-claude", subtask_id: "build" });
      expect(built.status).toBe("completed");
      const refused = await catchStructured(runner.run({ plan_id: "reader-claude", subtask_id: "inspect" }));
      expect(refused).toMatchObject({ code: "CAPABILITY_MISMATCH", details: { missing: ["read_scope: host_readable"] } });
      const invocationsBefore = invocations.length;
      const builtAgain = await runner.run({ plan_id: "reader-codex", subtask_id: "build" });
      expect(builtAgain.status).toBe("completed");
      const inspected = await runner.run({ plan_id: "reader-codex", subtask_id: "inspect", client_request_id: "reader-codex-inspect-1" });
      expect(inspected.status).toBe("completed");
      expect(inspected.requires).toEqual({ external_read_paths: [repo] });
      expect(inspected.effective_cwd.startsWith(builtAgain.worktree!.path)).toBe(true);
      expect(invocations.length).toBeGreaterThan(invocationsBefore);
      // After evicting the plan from memory, admission-stored cwd_from normalization context still replays equivalent duplicate paths.
      (runner as unknown as { plans: Map<string, unknown> }).plans.delete("reader-codex");
      const replayed = await runner.run({
        plan_id: "reader-codex", subtask_id: "inspect", client_request_id: "reader-codex-inspect-1",
        requires: { external_read_paths: [repo, `${repo}/`] },
      });
      expect(replayed.job_id).toBe(inspected.job_id);
    });
  });

  it("judges path-independent requires of a cwd_from reader before the upstream worktree exists", async () => {
    await configure();
    const build = claudeItem("build", { mode: "write", isolation: "worktree", prompt: "build" });
    runner.savePlan(planOf("static-host", [build, claudeItem("inspect", { depends_on: ["build"], cwd_from: "build", requires: { read_scope: "host_readable" } })]));
    runner.savePlan(planOf("static-cwd", [{ ...build, harness: "codex", model: CODEX_MODEL, effort: "medium" },
      codexItem("inspect", { depends_on: ["build"], cwd_from: "build", requires: { read_scope: "cwd_only" } })]));
    runner.savePlan(planOf("static-shell", [build, claudeItem("inspect", { depends_on: ["build"], cwd_from: "build", requires: { shell: "readonly" } })]));
    // `build` never ran, yet the reader is refused for its envelope (not for the unmet dependency), at no cost.
    for (const [planId, missing] of [["static-host", "read_scope: host_readable"], ["static-cwd", "read_scope: cwd_only"], ["static-shell", "shell: readonly"]]) {
      const error = await catchStructured(runner.run({ plan_id: planId, subtask_id: "inspect" }));
      expect(error, planId).toMatchObject({ code: "CAPABILITY_MISMATCH", details: { missing: [missing] } });
    }
    expect(buildInvocation).not.toHaveBeenCalled();
    expect(runner.listJobs()).toHaveLength(0);
  });

  it("keeps the notes and warnings of a direct run even when normalization drops every path", async () => {
    await configure();
    const inside = join(repo, "docs");
    await mkdir(inside);
    const job = await runner.run({ cwd: repo, prompt: "audit", model: CODEX_MODEL, mode: "readonly", requires: { external_read_paths: [inside] } });
    expect(job.status).toBe("completed");
    expect(job.requires).toBeUndefined();
    expect(job.warnings.some((warning) => /inside the working directory and was dropped/.test(warning))).toBe(true);
  });

  it("keeps the normalization notes of a direct run in its warnings", async () => {
    await configure();
    const inside = join(repo, "docs");
    await mkdir(inside);
    const job = await runner.run({ cwd: repo, prompt: "audit", model: CODEX_MODEL, mode: "readonly", requires: { external_read_paths: [inside, join(root, "missing-dir")] } });
    expect(job.warnings.some((warning) => /inside the working directory and was dropped/.test(warning))).toBe(true);
    expect(job.warnings.some((warning) => /does not exist or could not be resolved/.test(warning))).toBe(true);
  });
});
