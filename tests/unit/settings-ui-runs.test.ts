import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { ConfigWriter } from "../../src/config/writer.js";
import { buildPlanPreview } from "../../src/planner/preview.js";
import { JobStore, LogBudget, type LogChunk } from "../../src/runtime/job-store.js";
import { buildPersistedPlanRecord, PlanLedger } from "../../src/runtime/plan-ledger.js";
import type {
  TelemetryPlanItem, TelemetryRunItem, TelemetryStats, TelemetryWorktreeEntry,
} from "../../src/runtime/telemetry.js";
import type { WorktreeManifest } from "../../src/runtime/worktree.js";
import { startSettingsUi, type SettingsUiHandle } from "../../src/settings-ui/server.js";
import type { JobRecord, JobResult, UsageStats } from "../../src/types.js";

const DEFAULT_CATALOG = fileURLToPath(new URL("../../defaults/catalog.toml", import.meta.url));
const DAY_MS = 86_400_000;
const SECRET = "sk-offline-settings-ui-fixture";
const PUBLIC_URL = "https://example.invalid/artifact";
const PRIVATE_URL = "https://offline-user:offline-password@example.invalid/artifact?token=offline-query#offline-fragment";
const LOGGED_JOB = "logged-job";
const LOG_ROUTE = `/api/runs/${LOGGED_JOB}/log`;

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

function send(port: number, path: string, headers: OutgoingHttpHeaders = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8"),
        }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(3_000, () => req.destroy(new Error(`GET ${path.split("?")[0]} timed out`)));
    req.end();
  });
}

async function bootstrapLogin(ui: SettingsUiHandle): Promise<{ cookie: string; csrf: string }> {
  const bootstrapToken = new URL(ui.url).searchParams.get("token");
  expect(bootstrapToken).toMatch(/^[0-9a-f]{64}$/);
  const response = await send(ui.port, `/?token=${bootstrapToken}`);
  expect(response.status).toBe(302);
  const cookie = response.headers["set-cookie"]?.[0]?.split(";")[0];
  const csrf = /^\/#t=([0-9a-f]{64})$/.exec(response.headers.location ?? "")?.[1];
  expect(cookie).toMatch(/^orch_session=[0-9a-f]{64}$/);
  expect(csrf).toBeDefined();
  return { cookie: cookie!, csrf: csrf! };
}

function result(usage: UsageStats, durationMs: number): JobResult {
  return { summary: "", truncated: false, total_output_bytes: 0, exit_code: 0, duration_ms: durationMs, usage };
}

describe("Settings UI telemetry HTTP endpoints", () => {
  let root: string | undefined;
  let ui: SettingsUiHandle | undefined;
  let store: JobStore;
  let configManager: ConfigManager;
  let worktreesDir: string;
  let cwd: string;
  let now: number;
  let auth: Awaited<ReturnType<typeof bootstrapLogin>>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-settings-ui-runs-"));
    const dir = await realpath(root);
    const runsDir = join(dir, "runs");
    worktreesDir = join(dir, "worktrees");
    const userPath = join(dir, "config", "models.toml");
    const lockDir = join(dir, "locks");
    cwd = join(dir, "source");
    now = Date.now();
    store = new JobStore(runsDir);
    configManager = new ConfigManager({ defaultPath: DEFAULT_CATALOG, userPath });
    ui = await startSettingsUi({
      openBrowser: false,
      port: 0,
      configManager,
      configWriter: new ConfigWriter(configManager),
      adapterRegistry: new AdapterRegistry(),
      runsDir,
      worktreesDir,
      lockDir,
    });
    auth = await bootstrapLogin(ui);
  });

  afterEach(async () => {
    try {
      await ui?.close();
    } finally {
      ui = undefined;
      if (root !== undefined) await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  async function addJob(jobId: string, fields: Partial<JobRecord> = {}, ageMs = 0): Promise<void> {
    const created = new Date(now - ageMs);
    const job: JobRecord = {
      job_id: jobId, version: 1, status: "completed", harness: "claude", driver: "claude", model: "opus", cli_model: "opus",
      effort: "medium", mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd, effective_cwd: cwd,
      created_at: created.toISOString(), log_path: store.getJobDir(jobId), warnings: [], ...fields,
    };
    await store.initialize(jobId);
    await store.persistJobMeta(job);
    // Listing first selects candidates by directory mtime, then orders them by creation time.
    await utimes(store.getJobDir(jobId), created, created);
  }

  function get(path: string, headers: OutgoingHttpHeaders = {
    cookie: auth.cookie, "x-orch-token": auth.csrf, "sec-fetch-site": "same-origin",
  }): Promise<RawResponse> {
    return send(ui!.port, path, headers);
  }

  function expectStatus(response: RawResponse, status: number, path: string): void {
    expect(response.status, `GET ${path}: ${response.text}`).toBe(status);
    expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("no-store");
  }

  async function getJson<T>(path: string): Promise<T> {
    const response = await get(path);
    expectStatus(response, 200, path);
    return JSON.parse(response.text) as T;
  }

  async function expectError(path: string, status: number, message: string, headers?: OutgoingHttpHeaders): Promise<void> {
    const response = await get(path, headers);
    expectStatus(response, status, path);
    expect(JSON.parse(response.text)).toEqual({ error: message });
  }

  describe.each(["/api/runs", "/api/plans", "/api/stats", "/api/worktrees", LOG_ROUTE])("GET %s security", (path) => {
    it("requires the session cookie even when the CSRF token is valid", async () => {
      await expectError(path, 401, "Unauthorized. Open the URL printed in the terminal.", { "x-orch-token": auth.csrf });
    });

    it("requires the CSRF token even when the session cookie is valid", async () => {
      await expectError(path, 403, "Forbidden: missing or invalid X-Orch-Token", { cookie: auth.cookie });
    });

    it("rejects a wrong CSRF token with a valid session cookie", async () => {
      const wrongToken = (auth.csrf[0] === "0" ? "1" : "0") + auth.csrf.slice(1);
      await expectError(path, 403, "Forbidden: missing or invalid X-Orch-Token", {
        cookie: auth.cookie, "x-orch-token": wrongToken,
      });
    });

    it("rejects a cross-site fetch with otherwise valid credentials", async () => {
      await expectError(path, 403, "Forbidden: cross-origin request", {
        cookie: auth.cookie, "x-orch-token": auth.csrf, "sec-fetch-site": "cross-site",
      });
    });

    it("rejects a foreign Host with otherwise valid same-origin headers", async () => {
      await expectError(path, 403, "Forbidden: unexpected Host header", {
        cookie: auth.cookie, "x-orch-token": auth.csrf, "sec-fetch-site": "same-origin", host: `example.invalid:${ui!.port}`,
      });
    });
  });

  it("lists runs newest-first and applies plan, active and limit filters together", async () => {
    await addJob("new", { status: "queued" });
    await addJob("old", { plan_id: "plan-a" }, 3 * DAY_MS);
    await addJob("middle", { plan_id: "plan-a", status: "running", subtask_id: "step" }, DAY_MS);
    await mkdir(store.getPlansDir());
    await store.initialize("missing-meta");

    const queries = [
      ["", ["new", "middle", "old"]],
      ["?plan_id=plan-a", ["middle", "old"]],
      ["?active=1", ["new", "middle"]],
      ["?limit=2", ["new", "middle"]],
      ["?plan_id=plan-a&active=1&limit=1", ["middle"]],
      ["?plan_id=unknown", []],
    ] as const;
    for (const [query, ids] of queries) {
      const { runs } = await getJson<{ runs: TelemetryRunItem[] }>(`/api/runs${query}`);
      expect(runs.map((run) => run.job_id), query).toEqual(ids);
    }
  });

  it("scrubs tokens and URL credentials from run labels, errors and nested telemetry", async () => {
    await addJob("failed-job", {
      status: "failed",
      label: `Preparing ${SECRET} at ${PRIVATE_URL}`,
      error: { code: "NON_ZERO_EXIT", message: `Could not read ${PRIVATE_URL}\nAuthorization: Bearer ${SECRET}`, retryable: false },
      verification: { status: "failed", source: "host", summary: `Check ${PRIVATE_URL}`, recorded_at: new Date(now).toISOString() },
    });

    const { runs } = await getJson<{ runs: TelemetryRunItem[] }>("/api/runs");
    expect(runs).toEqual([expect.objectContaining({
      job_id: "failed-job",
      status: "failed",
      label: `Preparing [REDACTED] at ${PUBLIC_URL}`,
      error_code: "NON_ZERO_EXIT",
      error_message: `Could not read ${PUBLIC_URL}\nAuthorization: [REDACTED]`,
      verification: expect.objectContaining({ summary: `Check ${PUBLIC_URL}` }),
    })]);
    expect(JSON.stringify(runs)).not.toMatch(/sk-offline-settings-ui-fixture|offline-user|offline-password|offline-query|offline-fragment/);
  });

  it("returns persisted plan waves, live node progress and usage from runs belonging to the plan", async () => {
    const plan = buildPersistedPlanRecord(buildPlanPreview({
      config: configManager.load(),
      subtasks: [
        { id: "author", title: `Implement with ${SECRET}`, task_type: "implementation" },
        { id: "review", title: "Review", task_type: "review", depends_on: ["author"] },
        { id: "publish", title: "Publish", task_type: "implementation", depends_on: ["review"] },
      ],
    }), { cwd });
    const olderPlan = buildPersistedPlanRecord(buildPlanPreview({
      config: configManager.load(),
      subtasks: [{ id: "inspect", title: "Inspect", task_type: "review", prompt: "Private plan prompt fixture" }],
    }), { cwd });
    olderPlan.created_at = olderPlan.updated_at = new Date(now - DAY_MS).toISOString();
    const ledger = new PlanLedger(store.getPlansDir());
    await ledger.savePlan(olderPlan);
    await ledger.savePlan(plan);
    await addJob("author-job", {
      plan_id: plan.plan_id, subtask_id: "author",
      result: result({ input_tokens: 100, output_tokens: 20, cached_input_tokens: 10, cost_usd: 0.4 }, 1_000),
    });
    await addJob("review-job", {
      plan_id: plan.plan_id, subtask_id: "review", status: "running",
      result: result({ input_tokens: 50, output_tokens: 5, cost_usd: 0.1 }, 500),
    });
    await addJob("other-job", {
      plan_id: olderPlan.plan_id, result: result({ input_tokens: 999, output_tokens: 999, cost_usd: 9 }, 2_000),
    });

    const { plans } = await getJson<{ plans: TelemetryPlanItem[] }>("/api/plans");
    const waves = [["author"], ["review"], ["publish"]];
    expect(plans.map((entry) => entry.plan_id)).toEqual([plan.plan_id, olderPlan.plan_id]);
    expect(plans[0]).toMatchObject({
      waves, total_nodes: 3, completed_nodes: 1, running_nodes: 1, failed_nodes: 0, pending_nodes: 1,
      total_cost_usd: 0.5, total_input_tokens: 150, total_output_tokens: 25, total_cached_tokens: 10, total_duration_ms: 1_500,
      progress: {
        plan_id: plan.plan_id, waves, total_nodes: 3, completed_nodes: 1, running_nodes: 1, queued_nodes: 0,
        failed_nodes: 0, pending_nodes: 1, ready: [], blocked: { publish: ["Dependency review is running."] },
      },
      nodes: [
        { id: "author", title: "Implement with [REDACTED]", state: { status: "completed", latest_job_id: "author-job" } },
        { id: "review", depends_on: ["author"], state: { status: "running", latest_job_id: "review-job" } },
        { id: "publish", depends_on: ["review"], state: {} },
      ],
    });
    expect(plans[0].nodes[2].state).toEqual({});
    expect(plans[1].progress.ready).toEqual(["inspect"]);
    expect(plans[1].progress.next_actions).toEqual([{
      tool: "orch_run", args: { plan_id: olderPlan.plan_id, subtask_id: "inspect", async: true },
      reason: "The subtask is ready and its prerequisites are complete.",
    }]);
    expect(JSON.stringify(plans)).not.toContain("Private plan prompt fixture");
    const limited = await getJson<{ plans: TelemetryPlanItem[] }>("/api/plans?limit=1");
    expect(limited.plans.map((entry) => entry.plan_id)).toEqual([plan.plan_id]);
  });

  it("aggregates stats and breakdowns for seven days and for all stored history", async () => {
    await addJob("completed", {
      role: "implementation", plan_id: "plan-a",
      result: result({ input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, cost_usd: 0.5 }, 1_000),
    }, DAY_MS);
    await addJob("failed", {
      status: "failed", role: "implementation", plan_id: "plan-a",
      stall_signal: { pattern: "repeated_error", count: 3, action: "warn", detected_at: new Date(now).toISOString(), summary: "Loop" },
      result: result({ input_tokens: 50, output_tokens: 5, cost_usd: 0.25 }, 500),
    }, 2 * DAY_MS);
    await addJob("running", { status: "running", harness: "codex", driver: "codex", model: "gpt", cli_model: "gpt", role: "review" });
    await addJob("old", {
      status: "timed_out", harness: "codex", driver: "codex", model: "gpt", cli_model: "gpt", role: "review", plan_id: "plan-b",
      result: result({ input_tokens: 200, cached_input_tokens: 30, output_tokens: 25, cost_usd: 2 }, 2_000),
    }, 10 * DAY_MS);

    const { stats: recent } = await getJson<{ stats: TelemetryStats }>("/api/stats?days=7");
    expect(recent).toMatchObject({ window_days: 7, runs_scanned: 4, truncated: false });
    expect(recent.totals).toEqual({
      runs: 3, active: 1, completed: 1, failed: 1, timed_out: 0, cancelled: 0, stalls: 1, plans: 1,
      input_tokens: 150, cached_input_tokens: 20, output_tokens: 15, cost_usd: 0.75, total_duration_ms: 1_500,
    });
    const recentUsage = { runs: 2, stalls: 1, input_tokens: 150, cached_input_tokens: 20, output_tokens: 15, cost_usd: 0.75 };
    expect(recent.by_harness).toMatchObject([
      { key: "claude", ...recentUsage, completed: 1, failed: 1, avg_duration_ms: 750 },
      { key: "codex", runs: 1, cost_usd: 0 },
    ]);
    expect(recent.by_model).toMatchObject([{ key: "opus", ...recentUsage }, { key: "gpt", runs: 1, cost_usd: 0 }]);
    expect(recent.by_role).toMatchObject([{ key: "implementation", ...recentUsage }, { key: "review", runs: 1, cost_usd: 0 }]);
    expect(recent.by_plan).toMatchObject([{ plan_id: "plan-a", runs: 2, cost_usd: 0.75, input_tokens: 150, output_tokens: 15 }]);

    const { stats: all } = await getJson<{ stats: TelemetryStats }>("/api/stats?days=0");
    expect(all.window_days).toBeNull();
    expect(all.totals).toEqual({
      runs: 4, active: 1, completed: 1, failed: 1, timed_out: 1, cancelled: 0, stalls: 1, plans: 2,
      input_tokens: 350, cached_input_tokens: 50, output_tokens: 40, cost_usd: 2.75, total_duration_ms: 3_500,
    });
    const olderUsage = { runs: 2, timed_out: 1, input_tokens: 200, cached_input_tokens: 30, output_tokens: 25, cost_usd: 2 };
    expect(all.by_harness).toMatchObject([{ key: "codex", ...olderUsage }, { key: "claude", ...recentUsage }]);
    expect(all.by_model).toMatchObject([{ key: "gpt", ...olderUsage }, { key: "opus", ...recentUsage }]);
    expect(all.by_role).toMatchObject([{ key: "review", ...olderUsage }, { key: "implementation", ...recentUsage }]);
    expect(all.by_plan.map((entry) => entry.plan_id)).toEqual(["plan-b", "plan-a"]);
    const defaults = await getJson<{ stats: TelemetryStats }>("/api/stats");
    expect(defaults.stats.window_days).toBe(7);
    expect(defaults.stats.totals).toEqual(recent.totals);
  });

  it("reports integrated, unintegrated and active worktrees from local manifests", async () => {
    const gitCommonDir = join(cwd, ".git");
    const repoHash = createHash("sha256").update(gitCommonDir).digest("hex").slice(0, 24);
    const repoStorage = join(worktreesDir, repoHash);
    const baseCommit = "a".repeat(40);
    const resultCommit = "b".repeat(40);
    const artifactDigest = "c".repeat(40);
    // The read endpoint uses manifests and job metadata. No Git subprocess is needed to seed either.
    for (const jobId of ["integrated", "pending", "running"]) {
      const path = join(repoStorage, jobId);
      const branch = `orch/${jobId}`;
      const captured = jobId !== "running";
      const manifest: WorktreeManifest = {
        jobId, gitCommonDir, path, branch, baseCommit, ...(captured ? { resultCommit, artifactDigest } : {}),
      };
      const metadataDir = join(repoStorage, ".metadata", jobId);
      await mkdir(path, { recursive: true });
      await mkdir(metadataDir, { recursive: true });
      await writeFile(join(metadataDir, ".orch-worktree.json"), JSON.stringify(manifest));
      await addJob(jobId, {
        status: captured ? "completed" : "running", mode: "write", isolation: "worktree", effective_cwd: path,
        worktree: {
          path, branch, base_commit: baseCommit,
          ...(captured ? { result_commit: resultCommit, integrated: jobId === "integrated" } : {}),
        },
      });
    }
    await mkdir(join(repoStorage, "unowned"));

    const { worktrees } = await getJson<{ worktrees: TelemetryWorktreeEntry[] }>("/api/worktrees");
    expect(worktrees).toEqual([
      {
        job_id: "integrated", path: join(repoStorage, "integrated"), branch: "orch/integrated",
        base_commit: baseCommit, git_common_dir: gitCommonDir, result_commit: resultCommit, artifact_digest: artifactDigest,
        exists_on_disk: true, job_status: "completed", integrated: true, cleanable: true,
      },
      {
        job_id: "pending", path: join(repoStorage, "pending"), branch: "orch/pending",
        base_commit: baseCommit, git_common_dir: gitCommonDir, result_commit: resultCommit, artifact_digest: artifactDigest,
        exists_on_disk: true, job_status: "completed", integrated: false, cleanable: false,
        blocked_reason: "holds a captured result that was not integrated",
      },
      {
        job_id: "running", path: join(repoStorage, "running"), branch: "orch/running",
        base_commit: baseCommit, git_common_dir: gitCommonDir, exists_on_disk: true, job_status: "running", cleanable: false,
        blocked_reason: "job is running",
      },
    ]);
  });

  it.each(["summary", "diff", "stderr", "checkpoint"] as const)("reads the %s log part and scrubs its contents", async (part) => {
    await addJob(LOGGED_JOB);
    const raw = `Stored ${part}: ${SECRET} at ${PRIVATE_URL} (fixture)\n`;
    const sanitized = `Stored ${part}: [REDACTED] at ${PUBLIC_URL} (fixture)\n`;
    let bytes = Buffer.byteLength(raw);
    switch (part) {
      case "summary":
        await store.saveResult(LOGGED_JOB, raw);
        break;
      case "diff":
        await store.saveDiff(LOGGED_JOB, raw);
        break;
      case "stderr": {
        const writer = await store.openLog(LOGGED_JOB, "stderr", new LogBudget(bytes));
        try {
          await writer.append(Buffer.from(raw));
        } finally {
          await writer.close();
        }
        break;
      }
      case "checkpoint": {
        const checkpoint = { partial_text: raw, tool_trail: [], turns: 1 };
        await store.saveCheckpoint(LOGGED_JOB, checkpoint);
        bytes = Buffer.byteLength(JSON.stringify(checkpoint, null, 2) + "\n");
        break;
      }
    }
    const chunk = await getJson<LogChunk>(`${LOG_ROUTE}?part=${part}`);
    expect(chunk).toMatchObject({
      job_id: LOGGED_JOB, part, offset_bytes: 0, next_offset_bytes: bytes, total_bytes: bytes, eof: true,
    });
    if (part === "checkpoint") {
      expect(JSON.parse(chunk.text)).toEqual({ partial_text: sanitized, tool_trail: [], turns: 1 });
    } else {
      expect(chunk.text).toBe(sanitized);
    }
  });

  it("defaults to summary and pages log text using stored UTF-8 byte offsets", async () => {
    await addJob(LOGGED_JOB);
    const first = "one\n";
    const rest = "две\n";
    const boundary = Buffer.byteLength(first);
    const total = Buffer.byteLength(first + rest);
    await store.saveResult(LOGGED_JOB, first + rest);

    const page = await getJson<LogChunk>(`${LOG_ROUTE}?limit=${boundary}`);
    expect(page).toEqual({
      job_id: LOGGED_JOB, part: "summary", text: first, offset_bytes: 0, next_offset_bytes: boundary, total_bytes: total, eof: false,
    });
    expect(await getJson<LogChunk>(`${LOG_ROUTE}?part=summary&offset=${page.next_offset_bytes}&limit=${Buffer.byteLength(rest)}`)).toEqual({
      job_id: LOGGED_JOB, part: "summary", text: rest, offset_bytes: boundary, next_offset_bytes: total, total_bytes: total, eof: true,
    });
  });

  it("redacts log secrets across HTTP pages while preserving raw byte cursors", async () => {
    await addJob(LOGGED_JOB);
    const before = "начало ";
    const after = " конец 🐈";
    await store.saveResult(LOGGED_JOB, `${before}${SECRET}${after}`);
    const boundary = Buffer.byteLength(before) + 12;

    const first = await getJson<LogChunk>(`${LOG_ROUTE}?limit=${boundary}`);
    const next = await getJson<LogChunk>(`${LOG_ROUTE}?offset=${first.next_offset_bytes}`);
    expect(first.next_offset_bytes).toBe(boundary);
    expect(next).toMatchObject({ offset_bytes: boundary, next_offset_bytes: Buffer.byteLength(`${before}${SECRET}${after}`), eof: true });
    expect(first.text + next.text).toBe(`${before}[REDACTED]${after}`);
  });

  it("returns an empty chunk for an unwritten log part of an existing run", async () => {
    await addJob(LOGGED_JOB);
    expect(await getJson<LogChunk>(`${LOG_ROUTE}?part=diff`)).toEqual({
      job_id: LOGGED_JOB, part: "diff", text: "", offset_bytes: 0, next_offset_bytes: 0, total_bytes: 0, eof: true,
    });
  });

  it.each(["plans", "..%2F", "bad!id"])("rejects the invalid log job ID %s with 400", async (id) => {
    await expectError(`/api/runs/${id}/log`, 400, "Invalid job ID");
  });

  it("returns 404 when a bare '..' segment is normalized before route matching", async () => {
    await expectError("/api/runs/../log", 404, "Not found");
  });

  it("rejects a disallowed log part for an existing run", async () => {
    await addJob(LOGGED_JOB);
    await expectError(`${LOG_ROUTE}?part=stdout`, 400, "Query parameter 'part' must be one of: summary, diff, stderr, checkpoint");
  });

  it("returns 404 for a nonexistent run", async () => {
    await expectError("/api/runs/does-not-exist/log", 404, "Run not found");
  });

  it("returns 404 when a log part is not a regular file", async () => {
    await addJob(LOGGED_JOB);
    await mkdir(join(store.getJobDir(LOGGED_JOB), "result.md"));
    await expectError(LOG_ROUTE, 404, "Run log is not readable");
  });

  it.skipIf(process.platform === "win32")("returns 404 for links in the job directory or artifact path", async () => {
    await addJob(LOGGED_JOB);
    const outside = join(root!, "outside-run");
    await mkdir(outside);
    await writeFile(join(outside, "result.md"), "Outside the run store");

    await symlink(join(outside, "result.md"), join(store.getJobDir(LOGGED_JOB), "result.md"));
    await expectError(LOG_ROUTE, 404, "Run log is not readable");

    await symlink(outside, store.getJobDir("linked-job"), "dir");
    await expectError("/api/runs/linked-job/log", 404, "Run not found");
  });

  it.each([
    ["/api/runs?plan_id=bad.id", "Query parameter 'plan_id' must be a plan ID"],
    ["/api/runs?active=yes", "Query parameter 'active' must be 1 or 0"],
    ["/api/plans?limit=1&limit=2", "Query parameter 'limit' must not repeat"],
    ["/api/stats?days=1.5", "Query parameter 'days' must be an integer"],
    [`${LOG_ROUTE}?offset=abc`, "Query parameter 'offset' must be an integer"],
    [`${LOG_ROUTE}?part=summary&part=diff`, "Query parameter 'part' must not repeat"],
  ])("rejects an invalid query for %s", async (path, message) => {
    await expectError(path, 400, message);
  });
});

describe("Settings UI Runs tab markup", () => {
  const html = readFileSync(new URL("../../src/settings-ui/app.html", import.meta.url), "utf8");

  it("parses the nonce script and avoids inline styles and HTML string injection", () => {
    const script = /<script nonce="__CSP_NONCE__">([\s\S]*?)<\/script>/.exec(html)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\.style\s*(?:\.|\[|=)|setAttribute\(\s*["']style["']/);
    expect(html).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  });

  it("registers the runs tab and connects the Runs, Plans and Analytics & Worktrees builders", () => {
    const tabs = /^const TABS = \[([\s\S]*?)^\];/m.exec(html)?.[1];
    const views = /^const RUNS_VIEWS = (\[.*\]);$/m.exec(html)?.[1];
    const renderRuns = /^function renderRuns\(\) \{([\s\S]*?)^\}/m.exec(html)?.[1];
    expect(tabs).toMatch(/\{ id: "runs", label: "Runs & Plans", icon: "runs" \}/);
    expect(JSON.parse(views!)).toEqual([["plans", "Plans"], ["runs", "Runs"], ["analytics", "Analytics & Worktrees"]]);
    expect(html).toMatch(/state\.tab === "runs"\s*\?\s*renderRuns\(\)/);
    for (const builder of ["runsTimelineView", "plansView", "analyticsView"]) {
      expect(html).toMatch(new RegExp(`^function ${builder}\\(`, "m"));
      expect(renderRuns).toContain(`${builder}()`);
    }
    expect(html).toMatch(/^function planWave\(/m);
    expect(html).toMatch(/^function worktreesSection\(/m);
  });

  it("ships Russian translations for dashboard, DAG, run log, analytics and worktree labels", () => {
    const russian = /^const russian = \{([\s\S]*?)^\};/m.exec(html)?.[1];
    expect(russian).toBeTruthy();
    const translations = new Function(`return ({${russian}});`)() as Record<string, string>;
    expect(translations).toMatchObject({
      "Runs & Plans": "Запуски и планы",
      "Plans": "Планы",
      "Runs": "Запуски",
      "Analytics & Worktrees": "Аналитика и рабочие копии",
      "Wave {0}": "Волна {0}",
      "Depends on": "Зависит от",
      "Filter runs by plan ID": "Фильтр запусков по ID плана",
      "Stored output": "Сохранённый вывод",
      "Load more": "Загрузить ещё",
      "Run log is not readable": "Журнал запуска нельзя прочитать",
      "Stalls detected": "Найдено зависаний",
      "Total tokens": "Всего токенов",
      "By harness": "По харнессам",
      "By model": "По моделям",
      "By role": "По ролям",
      "Worktrees": "Рабочие копии",
      "cleanable": "можно очистить",
      "integrated": "интегрирован",
    });
  });
});
