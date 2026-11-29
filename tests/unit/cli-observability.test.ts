import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.js";
import { formatCost, formatDuration, runRunsCommand, runStatsCommand, runWorktreesCommand, type RunsCommandDeps } from "../../src/cli/runs-cmd.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { buildPlanPreview, type PlanSubtaskInput } from "../../src/planner/preview.js";
import { validateCwd } from "../../src/runtime/guard.js";
import { JobStore } from "../../src/runtime/job-store.js";
import { PlanLedger, buildPersistedPlanRecord } from "../../src/runtime/plan-ledger.js";
import {
  collectPlans, collectRuns, collectStats, collectWorktrees, readRunLogExcerpt,
} from "../../src/runtime/telemetry.js";
import { cleanWorktrees } from "../../src/runtime/worktree-cleanup.js";
import { captureWorktreeArtifact, createWorktree } from "../../src/runtime/worktree.js";
import type { JobRecord, RunMode } from "../../src/types.js";

const NOW = Date.parse("2026-06-10T12:00:00Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SECRET = "sk-live1234567890abcdefXYZ";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const config = new ConfigManager({
  defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
  userPath: join(import.meta.dirname, "__no_user_config__.toml"),
  now: () => new Date(NOW),
}).load();

function planRecord(subtasks: PlanSubtaskInput[]) {
  return buildPersistedPlanRecord(buildPlanPreview({ config, subtasks }));
}

describe("telemetry and observability CLI", () => {
  let root: string;
  let runsDir: string;
  let worktreesDir: string;
  let locksDir: string;
  let repo: string;
  let store: JobStore;
  let deps: RunsCommandDeps;
  let counter = 0;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-observability-")));
    runsDir = join(root, "runs");
    worktreesDir = join(root, "worktrees");
    locksDir = join(root, "locks");
    repo = join(root, "source");
    store = new JobStore(runsDir);
    deps = { runsDir, worktreesDir, locksDir, now: NOW };
    counter = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  /** Persists a job; its directory mtime follows `created`, so "newest" is unambiguous. */
  async function addJob(patch: Partial<JobRecord> & { age_ms?: number } = {}): Promise<JobRecord> {
    const { age_ms = 0, ...fields } = patch;
    const jobId = fields.job_id ?? `job-${String(++counter).padStart(4, "0")}`;
    const created = new Date(NOW - age_ms);
    const job = {
      job_id: jobId, version: 1, status: "completed", harness: "claude", driver: "claude", model: "opus", cli_model: "opus",
      effort: "medium", mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: repo, effective_cwd: repo,
      created_at: created.toISOString(), log_path: join(runsDir, jobId), warnings: [], ...fields,
    } as JobRecord;
    await store.initialize(jobId);
    await store.persistJobMeta(job);
    await utimes(store.getJobDir(jobId), created, created);
    return job;
  }

  const usage = (input: number, output: number, cost: number, cached = 0) => ({
    summary: "", truncated: false, total_output_bytes: 0, exit_code: 0, duration_ms: 0,
    usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cost_usd: cost },
  });
  const result = (duration: number, extra: Record<string, unknown> = {}) => ({ ...usage(0, 0, 0), duration_ms: duration, ...extra });

  async function initRepo(): Promise<void> {
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-q");
    await writeFile(join(repo, "file.txt"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
  }

  /** A real worktree and its job metadata. `capture` writes and captures a file; `integrated` marks it integrated. */
  async function addWorktreeJob(
    jobId: string, mode: RunMode, status: JobRecord["status"], options: { capture?: boolean; integrated?: boolean } = {},
  ): Promise<string> {
    const created = await createWorktree({ ...await validateCwd(repo, []), jobId, mode, worktreesDir, locksDir });
    let worktree = created.worktree;
    if (options.capture) {
      await writeFile(join(worktree.path, `${jobId}.txt`), "work\n");
      const inspection = await captureWorktreeArtifact(worktree, { gitCommonDir: join(repo, ".git"), jobId, locksDir });
      worktree = {
        ...worktree, dirty: inspection.dirty, changed_files: inspection.changed_files, result_commit: inspection.result_commit,
        artifact_digest: inspection.artifact_digest, ...(options.integrated ? { integrated: true } : {}),
      };
    }
    await addJob({ job_id: jobId, status, mode, isolation: "worktree", effective_cwd: worktree.path, worktree });
    return worktree.path;
  }

  describe("collectRuns", () => {
    it("lists runs newest first, filters by plan and active state, and honors the limit", async () => {
      await addJob({ job_id: "old", age_ms: 3 * DAY_MS, plan_id: "plan-a" });
      await addJob({ job_id: "mid", age_ms: DAY_MS, status: "running", plan_id: "plan-a", subtask_id: "step" });
      await addJob({ job_id: "new", age_ms: HOUR_MS, status: "queued" });
      await mkdir(join(runsDir, "plans"), { recursive: true });
      await mkdir(join(runsDir, "no-meta"), { recursive: true });

      expect((await collectRuns({ runsDir })).map((run) => run.job_id)).toEqual(["new", "mid", "old"]);
      expect((await collectRuns({ runsDir, limit: 2 })).map((run) => run.job_id)).toEqual(["new", "mid"]);
      expect((await collectRuns({ runsDir, planId: "plan-a" })).map((run) => run.job_id)).toEqual(["mid", "old"]);
      expect((await collectRuns({ runsDir, activeOnly: true })).map((run) => run.job_id)).toEqual(["new", "mid"]);
      expect((await collectRuns({ runsDir, activeOnly: true, planId: "plan-a" })).map((run) => run.job_id)).toEqual(["mid"]);
      expect(await collectRuns({ runsDir: join(root, "missing") })).toEqual([]);
    });

    it("maps a run to a compact record and redacts secrets from labels, errors, summaries and paths", async () => {
      await addJob({
        job_id: "detailed", status: "failed", role: "implementation", label: `deploy with ${SECRET}`,
        started_at: new Date(NOW - 5_000).toISOString(), finished_at: new Date(NOW).toISOString(),
        result: result(4_200, { usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 2, cost_usd: 0.25 }, contract: "invalid", exit_code: 3 }),
        error: { code: "RUN_FAILED", message: `failed: Authorization: Bearer ${SECRET}`, retryable: false },
        stall_signal: { pattern: "repeated_error", count: 3, action: "warn", detected_at: new Date(NOW).toISOString(), summary: `loop on ${SECRET}` },
        verification: { status: "failed", source: "host", summary: `token ${SECRET}`, recorded_at: new Date(NOW).toISOString() },
        warnings: ["one", "two"],
        worktree: {
          path: `${repo}/wt?token=${SECRET}`, branch: "orch/detailed", base_commit: "a".repeat(40), dirty: true,
          changed_files: ["a.ts", "[... 7 more file(s) omitted ...]"], diff_stat: ` a.ts | 2 +-\n ${SECRET}`, result_commit: "b".repeat(40),
        },
      });
      const [run] = await collectRuns({ runsDir });
      expect(run).toMatchObject({
        job_id: "detailed", status: "failed", harness: "claude", model: "opus", role: "implementation", exit_code: 3,
        duration_ms: 4_200, contract: "invalid", warnings_count: 2, usage: { input_tokens: 10, cost_usd: 0.25 },
        worktree: { changed_files_count: 8, dirty: true, result_commit: "b".repeat(40) },
      });
      expect(JSON.stringify(run)).not.toContain(SECRET);
      expect(run.label).toContain("[REDACTED]");
      expect(run.error_code).toBe("RUN_FAILED");
    });

    it("derives the duration from timestamps when no result exists and skips metadata without a valid status", async () => {
      await addJob({ job_id: "timed", status: "cancelled", started_at: new Date(NOW - 9_000).toISOString(), finished_at: new Date(NOW - 4_000).toISOString() });
      await addJob({ job_id: "broken", status: "weird" as JobRecord["status"] });
      const runs = await collectRuns({ runsDir });
      expect(runs.map((run) => run.job_id)).toEqual(["timed"]);
      expect(runs[0].duration_ms).toBe(5_000);
    });
  });

  describe("collectPlans", () => {
    it("computes DAG progress and sums usage of the runs that belong to each plan", async () => {
      const record = planRecord([
        { id: "author", title: `Write it with ${SECRET}`, task_type: "implementation", prompt: `secret prompt ${SECRET}` },
        { id: "review", title: "Review it", task_type: "review", depends_on: ["author"], prompt: "review prompt" },
      ]);
      await new PlanLedger(store.getPlansDir()).savePlan(record);
      await addJob({
        job_id: "author-job", plan_id: record.plan_id, subtask_id: "author", status: "completed", result: result(1_000, { usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10, cost_usd: 0.4 } }),
      });
      await addJob({
        job_id: "review-job", plan_id: record.plan_id, subtask_id: "review", status: "running", age_ms: HOUR_MS,
        result: result(500, { usage: { input_tokens: 50, output_tokens: 5, cost_usd: 0.1 } }),
      });
      await addJob({ job_id: "unrelated", plan_id: "another-plan", result: result(1, { usage: { cost_usd: 9 } }) });

      const [plan] = await collectPlans({ runsDir });
      expect(plan).toMatchObject({
        plan_id: record.plan_id, total_nodes: 2, completed_nodes: 1, running_nodes: 1, failed_nodes: 0, pending_nodes: 0,
        unintegrated_count: 0, unverified_count: 1, total_cost_usd: 0.5, total_input_tokens: 150, total_output_tokens: 25,
        total_cached_tokens: 10, total_duration_ms: 1_500,
      });
      expect(plan.nodes.map((node) => [node.id, node.state.status])).toEqual([["author", "completed"], ["review", "running"]]);
      expect(plan.waves).toEqual(record.waves);
      expect(JSON.stringify(plan)).not.toContain(SECRET);
      expect(JSON.stringify(plan.progress.next_actions)).not.toContain("prompt");
    });

    it("reports pending subtasks with no runs and an empty list without a ledger", async () => {
      expect(await collectPlans({ runsDir })).toEqual([]);
      const record = planRecord([{ id: "only", title: "Only", task_type: "review" }]);
      await new PlanLedger(store.getPlansDir()).savePlan(record);
      const [plan] = await collectPlans({ runsDir, limit: 5 });
      expect(plan).toMatchObject({ total_nodes: 1, completed_nodes: 0, pending_nodes: 1, total_cost_usd: 0 });
      expect(plan.progress.ready).toEqual(["only"]);
    });

    it("uses the ledger's latest attempt for the node and progress even when another attempt sorts newer", async () => {
      const record = planRecord([
        { id: "recorded", title: "Recorded attempt", task_type: "review" },
        { id: "pruned", title: "Pruned attempt", task_type: "review" },
      ]);
      record.nodes.recorded.state = { latest_job_id: "recorded-job", status: "queued" };
      record.nodes.pruned.state = { latest_job_id: "pruned-job", status: "completed" };
      await new PlanLedger(store.getPlansDir()).savePlan(record);
      await addJob({ job_id: "recorded-job", plan_id: record.plan_id, subtask_id: "recorded", status: "running", age_ms: HOUR_MS });
      await addJob({ job_id: "other-attempt", plan_id: record.plan_id, subtask_id: "recorded", status: "failed" });
      await addJob({ job_id: "old-attempt", plan_id: record.plan_id, subtask_id: "pruned", status: "failed" });

      const [plan] = await collectPlans({ runsDir });
      expect(plan).toMatchObject({
        completed_nodes: 1, running_nodes: 1, failed_nodes: 0,
        progress: { completed_nodes: 1, running_nodes: 1, failed_nodes: 0 },
        nodes: [
          { state: { latest_job_id: "recorded-job", status: "running" } },
          { state: { latest_job_id: "pruned-job", status: "completed" } },
        ],
      });
    });
  });

  describe("collectStats", () => {
    beforeEach(async () => {
      await addJob({ job_id: "s1", age_ms: DAY_MS, harness: "claude", model: "opus", role: "implementation", result: result(60_000, { usage: { input_tokens: 1_000, output_tokens: 200, cached_input_tokens: 100, cost_usd: 0.5 } }) });
      await addJob({
        job_id: "s2", age_ms: 2 * DAY_MS, harness: "claude", model: "opus", role: "implementation", status: "failed",
        result: result(30_000, { usage: { input_tokens: 500, output_tokens: 50, cost_usd: 0.25 } }),
        stall_signal: { pattern: "repeated_error", count: 3, action: "warn", detected_at: new Date(NOW).toISOString(), summary: "loop" },
      });
      await addJob({ job_id: "s3", age_ms: 3 * DAY_MS, harness: "codex", model: "gpt", role: "review", plan_id: "plan-1", result: result(10_000, { usage: { input_tokens: 40, output_tokens: 10, cost_usd: 1 } }) });
      await addJob({ job_id: "s4", age_ms: 10 * DAY_MS, harness: "codex", model: "gpt", status: "timed_out", result: result(20_000, { usage: { cost_usd: 5 } }) });
      await addJob({ job_id: "s5", age_ms: HOUR_MS, harness: "gemini", model: "pro", status: "running", plan_id: "plan-1" });
    });

    it("aggregates tokens, cost, duration, stalls and outcomes by harness, model, role and plan within the window", async () => {
      const stats = await collectStats({ runsDir, days: 7, now: NOW });
      expect(stats.window_days).toBe(7);
      expect(stats.generated_at).toBe(new Date(NOW).toISOString());
      expect(stats.totals).toEqual({
        runs: 4, active: 1, completed: 2, failed: 1, timed_out: 0, cancelled: 0, stalls: 1, plans: 1, input_tokens: 1_540,
        cached_input_tokens: 100, output_tokens: 260, cost_usd: 1.75, total_duration_ms: 100_000,
      });
      expect(stats.by_harness.map((row) => [row.key, row.runs, row.cost_usd])).toEqual([["codex", 1, 1], ["claude", 2, 0.75], ["gemini", 1, 0]]);
      expect(stats.by_harness.find((row) => row.key === "claude")).toMatchObject({
        completed: 1, failed: 1, stalls: 1, input_tokens: 1_500, cached_input_tokens: 100, output_tokens: 250, total_duration_ms: 90_000, avg_duration_ms: 45_000,
      });
      expect(stats.by_model.map((row) => row.key)).toEqual(["gpt", "opus", "pro"]);
      expect(stats.by_role.map((row) => [row.key, row.runs])).toEqual([["review", 1], ["implementation", 2], ["(none)", 1]]);
      expect(stats.by_plan).toEqual([expect.objectContaining({ plan_id: "plan-1", runs: 2, cost_usd: 1, input_tokens: 40, output_tokens: 10, duration_ms: 10_000 })]);
      expect(stats.by_plan[0].created_at).toBeDefined();
      expect(stats.truncated).toBe(false);
    });

    it("counts every stored run when the window is 0 or unset", async () => {
      for (const days of [0, undefined]) {
        const stats = await collectStats({ runsDir, days, now: NOW });
        expect(stats.window_days).toBeNull();
        expect(stats.totals).toMatchObject({ runs: 5, timed_out: 1, cost_usd: 6.75 });
      }
      // The window start is inclusive: the run created exactly one day ago still counts.
      expect((await collectStats({ runsDir, days: 1, now: NOW })).totals.runs).toBe(2);
    });

    it("returns zeroed stats for an empty store", async () => {
      const stats = await collectStats({ runsDir: join(root, "missing"), now: NOW });
      expect(stats.totals).toMatchObject({ runs: 0, cost_usd: 0, plans: 0 });
      expect(stats.by_harness).toEqual([]);
    });
  });

  describe("readRunLogExcerpt", () => {
    it("returns a bounded, redacted page of a stored part and refuses other parts", async () => {
      await addJob({ job_id: "logged" });
      await store.saveResult("logged", `Summary with ${SECRET} inside and more text`);
      const chunk = await readRunLogExcerpt("logged", "summary", { runsDir, limitBytes: 1_000 });
      expect(chunk.text).toContain("[REDACTED]");
      expect(chunk.text).not.toContain(SECRET);
      expect(chunk.eof).toBe(true);
      expect((await readRunLogExcerpt("logged", "summary", { runsDir, limitBytes: 5 })).text).toHaveLength(5);
      expect((await readRunLogExcerpt("logged", "diff", { runsDir })).total_bytes).toBe(0);
      await expect(readRunLogExcerpt("../escape", "summary", { runsDir })).rejects.toThrow("Invalid job ID");
      await expect(readRunLogExcerpt("logged", "stdout" as "summary", { runsDir })).rejects.toThrow("Unsupported log part");
    });

    it.each([0, 10_000])("redacts both sides of a UTF-8 page boundary with %i surrounding log lines", async (lines) => {
      await addJob({ job_id: "logged" });
      const before = "начало ";
      const after = " конец 🐈";
      const surrounding = "данные 🐈\n".repeat(lines);
      const raw = `${surrounding}${before}${SECRET}${after}\n${surrounding}`;
      await store.saveResult("logged", raw);
      const start = Buffer.byteLength(surrounding);
      const middle = start + Buffer.byteLength(before) + 12;
      const end = start + Buffer.byteLength(`${before}${SECRET}${after}\n`);
      const total = Buffer.byteLength(raw);
      const first = await readRunLogExcerpt("logged", "summary", { runsDir, offsetBytes: start, limitBytes: middle - start });
      const next = await readRunLogExcerpt("logged", "summary", { runsDir, offsetBytes: first.next_offset_bytes, limitBytes: end - middle });

      expect(first).toMatchObject({ offset_bytes: start, next_offset_bytes: middle, total_bytes: total, eof: false });
      expect(next).toMatchObject({ offset_bytes: middle, next_offset_bytes: end, total_bytes: total, eof: end === total });
      expect(first.text + next.text).toBe(`${before}[REDACTED]${after}\n`);
    });
  });

  describe("worktrees", () => {
    let paths: { running: string; unintegrated: string; integrated: string; readonly: string; busy: string };

    beforeEach(async () => {
      await initRepo();
      paths = {
        running: await addWorktreeJob("wt-running", "write", "running"),
        unintegrated: await addWorktreeJob("wt-unintegrated", "write", "completed", { capture: true }),
        integrated: await addWorktreeJob("wt-integrated", "write", "completed", { capture: true, integrated: true }),
        readonly: await addWorktreeJob("wt-readonly", "readonly", "completed"),
        busy: await addWorktreeJob("wt-busy", "readonly", "completed"),
      };
      // An active job working inside a finished job's worktree keeps it alive.
      await addJob({ job_id: "continuation", status: "running", effective_cwd: paths.busy });
    });

    it("lists every manifest with the job state and whether a plain clean may remove it", async () => {
      const entries = Object.fromEntries((await collectWorktrees({ runsDir, worktreesDir })).map((entry) => [entry.job_id, entry]));
      expect(Object.keys(entries).sort()).toEqual(["wt-busy", "wt-integrated", "wt-readonly", "wt-running", "wt-unintegrated"]);
      expect(entries["wt-running"]).toMatchObject({ job_status: "running", cleanable: false, exists_on_disk: true, blocked_reason: "job is running" });
      expect(entries["wt-unintegrated"]).toMatchObject({ job_status: "completed", cleanable: false });
      expect(entries["wt-unintegrated"]).not.toHaveProperty("integrated");
      expect(entries["wt-unintegrated"].result_commit).toMatch(/^[0-9a-f]{40}$/);
      expect(entries["wt-unintegrated"].blocked_reason).toMatch(/not integrated/);
      expect(entries["wt-integrated"]).toMatchObject({ cleanable: true, integrated: true });
      expect(entries["wt-readonly"]).toMatchObject({ cleanable: true, branch: "HEAD" });
      expect(entries["wt-busy"]).toMatchObject({ cleanable: false, blocked_reason: "in use by active job continuation" });
    });

    it("dry run previews removals without touching anything", async () => {
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir, dryRun: true });
      expect(outcome).toMatchObject({ inspected: 5, dry_run: true });
      expect(outcome.removed.map((entry) => entry.job_id).sort()).toEqual(["wt-integrated", "wt-readonly"]);
      for (const path of Object.values(paths)) expect(existsSync(path)).toBe(true);
    });

    it("removes integrated and clean worktrees, and keeps active and unintegrated ones without force", async () => {
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir });
      expect(outcome.dry_run).toBe(false);
      expect(outcome.removed.map((entry) => entry.job_id).sort()).toEqual(["wt-integrated", "wt-readonly"]);
      expect(outcome.skipped.map((entry) => entry.job_id).sort()).toEqual(["wt-busy", "wt-running", "wt-unintegrated"]);
      expect(outcome.skipped.find((entry) => entry.job_id === "wt-unintegrated")!.reason).toMatch(/use force/);
      expect(existsSync(paths.integrated)).toBe(false);
      expect(existsSync(paths.readonly)).toBe(false);
      expect(git(repo, "branch", "--list", "orch/wt-integrated")).toBe("");
      for (const path of [paths.running, paths.unintegrated, paths.busy]) expect(existsSync(path)).toBe(true);
      expect(git(repo, "branch", "--list", "orch/wt-unintegrated")).not.toBe("");
      expect((await collectWorktrees({ runsDir, worktreesDir })).map((entry) => entry.job_id).sort()).toEqual(["wt-busy", "wt-running", "wt-unintegrated"]);
    });

    it("force discards unintegrated work but never a queued or running job's worktree", async () => {
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir, force: true });
      expect(outcome.removed.map((entry) => entry.job_id).sort()).toEqual(["wt-integrated", "wt-readonly", "wt-unintegrated"]);
      expect(outcome.skipped.map((entry) => entry.job_id).sort()).toEqual(["wt-busy", "wt-running"]);
      expect(existsSync(paths.unintegrated)).toBe(false);
      expect(existsSync(paths.running)).toBe(true);
      expect(existsSync(paths.busy)).toBe(true);
    });

    it("protects an old queued job's checkout past both recent-run listing caps", async () => {
      const queued = await addJob({ job_id: "old-queued", status: "queued", effective_cwd: paths.readonly, age_ms: DAY_MS });
      const filler = JSON.stringify({ status: "completed", created_at: new Date(NOW).toISOString() });
      const recentJobs = 2_001;
      const batchSize = 32;
      for (let start = 0; start < recentJobs; start += batchSize) {
        await Promise.all(Array.from({ length: Math.min(batchSize, recentJobs - start) }, async (_, offset) => {
          const dir = store.getJobDir(`recent-${start + offset}`);
          await mkdir(dir);
          await writeFile(join(dir, "meta.json"), filler);
          await utimes(dir, new Date(NOW), new Date(NOW));
        }));
      }

      const entries = await collectWorktrees({ runsDir, worktreesDir });
      expect(entries.find((entry) => entry.job_id === "wt-readonly")).toMatchObject({
        cleanable: false, blocked_reason: `in use by active job ${queued.job_id}`,
      });
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir, force: true });
      expect(outcome.skipped).toContainEqual(expect.objectContaining({ job_id: "wt-readonly", reason: expect.stringContaining(queued.job_id) }));
      expect(existsSync(paths.readonly)).toBe(true);
    }, 15_000);

    it("protects a continuation's checkout when only its active worktree sidecar is readable", async () => {
      const worktree = (await store.readStoredJobMeta("wt-readonly"))!.worktree!;
      const job = await addJob({ job_id: "active-sidecar", status: "running", worktree });
      await writeFile(join(job.log_path, "meta.json"), "{");
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir, force: true });
      expect(outcome.skipped).toContainEqual(expect.objectContaining({
        job_id: "wt-readonly", reason: expect.stringContaining(job.job_id),
      }));
      expect(existsSync(paths.readonly)).toBe(true);
    });

    describe("a continuation that reused an integrated checkout", () => {
      let newerCommit: string;

      /** The continuation captures new work into the integrated job's checkout, as a reused worktree does. */
      async function continueIntegratedCheckout(): Promise<NonNullable<JobRecord["worktree"]>> {
        const owner = (await store.readStoredJobMeta("wt-integrated"))!.worktree!;
        await writeFile(join(paths.integrated, "follow-up.txt"), "newer work\n");
        const newer = await captureWorktreeArtifact(owner, { gitCommonDir: join(repo, ".git"), jobId: "wt-follow-up", locksDir });
        newerCommit = newer.result_commit!;
        expect(newerCommit).not.toBe(owner.result_commit);
        const { integrated: _inherited, ...rest } = owner;
        return { ...rest, result_commit: newer.result_commit, artifact_digest: newer.artifact_digest, dirty: true };
      }

      it("is not cleanable without force while the newest capture is unintegrated", async () => {
        const worktree = await continueIntegratedCheckout();
        const followUp = await addJob({ job_id: "wt-follow-up", status: "completed", mode: "write", isolation: "worktree", effective_cwd: paths.integrated, worktree });

        const entry = (await collectWorktrees({ runsDir, worktreesDir })).find((item) => item.job_id === "wt-integrated");
        expect(entry).toMatchObject({ cleanable: false, integrated: false, result_commit: newerCommit, blocked_reason: expect.stringMatching(/not integrated/) });
        const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir });
        expect(outcome.skipped).toContainEqual(expect.objectContaining({ job_id: "wt-integrated", reason: expect.stringMatching(/use force/) }));
        expect(existsSync(join(paths.integrated, "follow-up.txt"))).toBe(true);
        expect(git(repo, "rev-parse", "refs/heads/orch/wt-integrated")).toBe(newerCommit);

        // Once the continuation's own capture is integrated, the checkout is free again.
        await store.persistJobMeta({ ...followUp, worktree: { ...worktree, integrated: true } });
        expect((await collectWorktrees({ runsDir, worktreesDir })).find((item) => item.job_id === "wt-integrated"))
          .toMatchObject({ cleanable: true, integrated: true });
        expect((await cleanWorktrees({ runsDir, worktreesDir, locksDir })).removed.map((item) => item.job_id)).toContain("wt-integrated");
        expect(existsSync(paths.integrated)).toBe(false);
      });

      it("is not cleanable when only the parent's older integrated capture is on record", async () => {
        await continueIntegratedCheckout(); // The continuation's metadata is gone; the manifest still names its newer commit.
        expect((await collectWorktrees({ runsDir, worktreesDir })).find((item) => item.job_id === "wt-integrated"))
          .toMatchObject({ cleanable: false, integrated: false, result_commit: newerCommit });
        const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir });
        expect(outcome.removed.map((item) => item.job_id)).not.toContain("wt-integrated");
        expect(existsSync(join(paths.integrated, "follow-up.txt"))).toBe(true);
      });
    });

    it("an integrated worktree with extra uncommitted edits is still refused", async () => {
      await writeFile(join(paths.integrated, "late.txt"), "late edit\n");
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir });
      expect(outcome.skipped.find((entry) => entry.job_id === "wt-integrated")!.reason).toMatch(/changes/);
      expect(existsSync(paths.integrated)).toBe(true);
    });

    it("treats a worktree whose job metadata is gone as needing force, and a vanished checkout as stale", async () => {
      await rm(store.getJobDir("wt-readonly"), { recursive: true });
      await rm(paths.integrated, { recursive: true });
      const entries = Object.fromEntries((await collectWorktrees({ runsDir, worktreesDir })).map((entry) => [entry.job_id, entry]));
      expect(entries["wt-readonly"]).toMatchObject({ cleanable: false });
      expect(entries["wt-readonly"]).not.toHaveProperty("job_status");
      expect(entries["wt-integrated"]).toMatchObject({ cleanable: true, exists_on_disk: false });
      const outcome = await cleanWorktrees({ runsDir, worktreesDir, locksDir });
      expect(outcome.skipped.map((entry) => entry.job_id)).toContain("wt-readonly");
      expect(existsSync(paths.readonly)).toBe(true);
    });
  });

  describe("CLI commands", () => {
    function capture(): { out: string[]; err: string[]; io: RunsCommandDeps } {
      const out: string[] = [];
      const err: string[] = [];
      return { out, err, io: { ...deps, stdout: (text) => out.push(text), stderr: (text) => err.push(text) } };
    }

    it("prints a table of recent runs, with plan and active filters and JSON output", async () => {
      await addJob({ job_id: "11111111-aaaa", plan_id: "plan-x", subtask_id: "step", role: "review", result: result(65_000, { contract: "valid", usage: { cost_usd: 0.1234 } }), worktree: { path: "/w", branch: "b", base_commit: "c", result_commit: "d" } });
      await addJob({ job_id: "22222222-bbbb", status: "running", age_ms: HOUR_MS });

      const table = capture();
      expect(await runRunsCommand([], table.io)).toBe(0);
      const text = table.out.join("\n");
      expect(text).toMatch(/JOB\s+STATUS\s+HARNESS\/MODEL\s+ROLE\s+DURATION\s+COST\s+BADGES\s+PLAN/);
      expect(text).toMatch(/11111111\s+completed\s+claude\/opus\s+review\s+1m05s\s+\$0\.12\s+contract:ok,unintegrated\s+plan-x:step/);
      expect(text).toContain("22222222");

      const active = capture();
      expect(await runRunsCommand(["--active", "--json"], active.io)).toBe(0);
      expect((JSON.parse(active.out.join("")) as { runs: Array<{ job_id: string }> }).runs.map((run) => run.job_id)).toEqual(["22222222-bbbb"]);

      const plan = capture();
      expect(await runRunsCommand(["--plan", "plan-x", "--limit", "5", "--json"], plan.io)).toBe(0);
      expect((JSON.parse(plan.out.join("")) as { runs: unknown[] }).runs).toHaveLength(1);

      const none = capture();
      expect(await runRunsCommand(["--plan", "nope"], none.io)).toBe(0);
      expect(none.out).toEqual(["No runs found."]);
    });

    it("prints plan summaries with --plans", async () => {
      const record = planRecord([{ id: "only", title: "Only", task_type: "review" }]);
      await new PlanLedger(store.getPlansDir()).savePlan(record);
      const plans = capture();
      expect(await runRunsCommand(["--plans"], plans.io)).toBe(0);
      expect(plans.out.join("\n")).toMatch(/PLAN\s+WORKFLOW\s+WAVES\s+PROGRESS/);
      expect(plans.out.join("\n")).toContain(record.plan_id);
      const json = capture();
      expect(await runRunsCommand(["--plans", "--json"], json.io)).toBe(0);
      expect((JSON.parse(json.out.join("")) as { plans: Array<{ plan_id: string }> }).plans[0].plan_id).toBe(record.plan_id);
    });

    it("prints stats with the default 7-day window, a custom window and JSON", async () => {
      await addJob({ job_id: "recent", result: result(2_000, { usage: { input_tokens: 1_200, output_tokens: 300, cost_usd: 0.75 } }) });
      await addJob({ job_id: "ancient", age_ms: 30 * DAY_MS, status: "failed", result: result(1, { usage: { cost_usd: 2 } }) });

      const defaults = capture();
      expect(await runStatsCommand([], defaults.io)).toBe(0);
      const text = defaults.out.join("\n");
      expect(text).toContain("Window: last 7 day(s)");
      expect(text).toContain("Success rate: 100.0% of 1 finished");
      expect(text).toContain("Tokens: 1,200 in (0 cached), 300 out");
      expect(text).toContain("Cost: $0.75");
      expect(text).toMatch(/By harness\n\s+KEY\s+RUNS/);
      expect(text).toContain("By role");

      const all = capture();
      expect(await runStatsCommand(["--days", "0", "--json"], all.io)).toBe(0);
      const parsed = JSON.parse(all.out.join("")) as { window_days: number | null; totals: { runs: number; cost_usd: number } };
      expect(parsed.window_days).toBeNull();
      expect(parsed.totals).toMatchObject({ runs: 2, cost_usd: 2.75 });
    });

    it("lists and cleans worktrees through the command", async () => {
      await initRepo();
      const clean = await addWorktreeJob("cli-clean", "readonly", "completed");
      const kept = await addWorktreeJob("cli-active", "write", "running");

      const list = capture();
      expect(await runWorktreesCommand([], list.io)).toBe(0);
      expect(list.out.join("\n")).toMatch(/cli-clea\s+completed\s+yes\s+-\s+yes/);
      expect(list.out.join("\n")).toMatch(/cli-acti\s+running\s+yes\s+-\s+no \(job is running\)/);

      const dry = capture();
      expect(await runWorktreesCommand(["clean", "--dry-run"], dry.io)).toBe(0);
      expect(dry.out.join("\n")).toContain("Would remove 1, skipped 1");
      expect(existsSync(clean)).toBe(true);

      const real = capture();
      expect(await runWorktreesCommand(["clean", "--json"], real.io)).toBe(0);
      expect(JSON.parse(real.out.join(""))).toMatchObject({ inspected: 2, dry_run: false, removed: [{ job_id: "cli-clean" }], skipped: [{ job_id: "cli-active" }] });
      expect(existsSync(clean)).toBe(false);
      expect(existsSync(kept)).toBe(true);

      const empty = capture();
      await rm(kept, { recursive: true, force: true });
      expect(await runWorktreesCommand(["list", "--json"], { ...empty.io, worktreesDir: join(root, "none") })).toBe(0);
      expect(JSON.parse(empty.out.join(""))).toEqual({ worktrees: [] });
    });

    it.each([
      ["runs", ["--bogus"]],
      ["runs", ["--limit", "abc"]],
      ["runs", ["--limit", "0"]],
      ["runs", ["--limit", "5000"]],
      ["runs", ["stray"]],
      ["runs", ["--plans", "--plan", "x"]],
      ["stats", ["--days", "-1"]],
      ["stats", ["--days", "x"]],
      ["stats", ["--bogus"]],
      ["stats", ["extra"]],
      ["worktrees", ["frobnicate"]],
      ["worktrees", ["list", "--force"]],
      ["worktrees", ["clean", "extra"]],
      ["worktrees", ["--nope"]],
    ] as const)("%s %j fails with a one-line error and a non-zero exit code", async (command, args) => {
      const { out, err, io } = capture();
      const run = { runs: runRunsCommand, stats: runStatsCommand, worktrees: runWorktreesCommand }[command];
      expect(await run([...args], io)).toBe(1);
      expect(out).toEqual([]);
      expect(err).toHaveLength(1);
      expect(err[0]).toMatch(/^agrmcp: /);
    });

    it.each([["runs", /Usage: agrmcp runs/], ["stats", /Usage: agrmcp stats/], ["worktrees", /Usage: agrmcp worktrees/]] as const)(
      "%s --help and -h print usage and succeed", async (command, usage) => {
        const run = { runs: runRunsCommand, stats: runStatsCommand, worktrees: runWorktreesCommand }[command];
        for (const flag of ["--help", "-h"]) {
          const { out, io } = capture();
          expect(await run([flag], io)).toBe(0);
          expect(out.join("\n")).toMatch(usage);
        }
      });

    it("formats durations and costs compactly", () => {
      expect([0, 450, 5_400, 65_000, 3_700_000, undefined].map(formatDuration)).toEqual(["0ms", "450ms", "5s", "1m05s", "1h01m", "-"]);
      expect([0, 0.004, 0.1234, 12, undefined].map(formatCost)).toEqual(["$0.00", "$0.0040", "$0.12", "$12.00", "-"]);
    });
  });

  describe("runCli wiring", () => {
    function stubState(): { lines: string[]; errors: string[] } {
      vi.stubEnv("ORCH_STATE_DIR", join(root, "state"));
      const lines: string[] = [];
      const errors: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { errors.push(String(chunk)); return true; });
      return { lines, errors };
    }

    async function exitCodeOf(argv: string[]): Promise<number | string | undefined> {
      const previous = process.exitCode;
      process.exitCode = undefined;
      try {
        await runCli(argv);
        return process.exitCode;
      } finally {
        process.exitCode = previous;
      }
    }

    it.each([["runs"], ["stats"], ["worktrees", "list"]])("agrmcp %s --json succeeds on an empty state directory", async (...argv) => {
      const { lines } = stubState();
      expect(await exitCodeOf([...argv, "--json"])).toBe(0);
      expect(() => JSON.parse(lines.join("\n"))).not.toThrow();
    });

    it("reads the state directory from the environment", async () => {
      const { lines } = stubState();
      const stateStore = new JobStore(join(root, "state", "runs"));
      await stateStore.initialize("from-env");
      await stateStore.persistJobMeta({ job_id: "from-env", version: 1, status: "completed", harness: "codex", model: "gpt", created_at: new Date(NOW).toISOString(), warnings: [] } as unknown as JobRecord);
      expect(await exitCodeOf(["runs", "--json"])).toBe(0);
      expect((JSON.parse(lines.join("\n")) as { runs: Array<{ job_id: string }> }).runs.map((run) => run.job_id)).toEqual(["from-env"]);
    });

    it.each([["runs", "--bogus"], ["stats", "--days", "x"], ["worktrees", "nope"]])("agrmcp %s fails for invalid arguments", async (...argv) => {
      const { errors } = stubState();
      expect(await exitCodeOf(argv)).toBe(1);
      expect(errors.join("")).toMatch(/^agrmcp: /);
    });

    it("lists the new commands in the top-level help", async () => {
      const { lines } = stubState();
      expect(await exitCodeOf(["--help"])).toBeUndefined(); // top-level help leaves the exit code untouched
      const help = lines.join("\n");
      expect(help).toMatch(/^ {2}runs \[--plan <id>\]/m);
      expect(help).toMatch(/^ {2}stats \[--days <N>\] \[--json\] {2,}Token, cost/m);
      expect(help).toMatch(/^ {2}worktrees \[list\|clean\]/m);
    });
  });
});
