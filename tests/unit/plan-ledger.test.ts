import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "../../src/config/resolver.js";
import { buildPlanPreview, type PlanSubtaskInput } from "../../src/planner/preview.js";
import { JobStore, openRegularFile } from "../../src/runtime/job-store.js";
import {
  MAX_PLAN_BYTES, PlanLedger, buildPersistedPlanRecord, computePlanProgress, evaluateNodePrerequisite,
  validateSerializedPlanSize, type PersistedPlanNode, type PersistedPlanRecord, type PlanNodeState,
} from "../../src/runtime/plan-ledger.js";
import type { JobRecord } from "../../src/types.js";

const NOW = Date.parse("2026-11-26T00:00:00Z");
const DAY_MS = 86_400_000;
const PROMPT_LIMIT = 64 * 1024;
const config = new ConfigManager({
  defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
  userPath: join(import.meta.dirname, "__no_user_config__.toml"),
  now: () => new Date(NOW),
}).load();

function preview(subtasks: PlanSubtaskInput[]) {
  return buildPlanPreview({ config, subtasks });
}

function plan(subtasks: PlanSubtaskInput[] = [{ id: "work", title: "Do the work", task_type: "review" }]) {
  return buildPersistedPlanRecord(preview(subtasks));
}

function live(record: PersistedPlanRecord, nodeId: string, jobId: string, patch: Partial<JobRecord> = {}): JobRecord {
  const { harness, model, effort, mode, isolation } = record.nodes[nodeId];
  return {
    job_id: jobId, plan_id: record.plan_id, subtask_id: nodeId, status: "completed", version: 1,
    harness, driver: "codex", model, cli_model: model, effort, mode, isolation, security_guarantee: "os_sandbox",
    cwd: "/repository", effective_cwd: "/worktree", created_at: new Date(NOW).toISOString(),
    log_path: "/log", warnings: [], ...patch,
  };
}

describe("PlanLedger", () => {
  let root: string;
  let dir: string;
  let ledger: PlanLedger;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-plan-ledger-"));
    dir = join(root, "plans");
    ledger = new PlanLedger(dir);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("copies preview metadata and reloads an atomic, private, redacted snapshot", async () => {
    const secret = "local-test-value-for-redaction";
    const original = preview([{
      id: "work", title: `Build ${secret}`, task_type: "implementation", mode: "write", isolation: "worktree",
      prompt: "placeholder",
      acceptance: [`Never disclose ${secret}`], output: "patch_report",
    }, {
      id: "__proto__", title: "Review", task_type: "review", depends_on: ["work"],
      inputs: [{ from: "work", part: "diff" }], cwd_from: "work", output: "verdict",
    }]);
    // The planner rejects prompts over 64 KiB; the ledger still clips whatever reaches it (e.g., if redaction grows a prompt).
    original.items[0].prompt = `Authorization: Bearer ${secret}\n${"🙂".repeat(PROMPT_LIMIT)}`;
    const record = buildPersistedPlanRecord(original, { cwd: root, context_id: "task-context" });
    original.items[1].depends_on!.push("mutation-outside-ledger");
    expect(record.waves).toEqual([["work"], ["__proto__"]]);
    expect(record.nodes["__proto__"]).toMatchObject({
      id: "__proto__", cwd_from: "work", depends_on: ["work"], inputs: [{ from: "work", part: "diff" }],
    });

    await ledger.savePlan(record, [secret]);
    const raw = await readFile(join(dir, `${record.plan_id}.json`), "utf8");
    expect(raw).not.toContain(secret);
    // The lock directory stays, but the write released its lock.
    expect((await readdir(dir)).sort()).toEqual([".locks", `${record.plan_id}.json`]);
    expect(await readdir(join(dir, ".locks"))).toEqual([]);
    if (process.platform !== "win32") {
      expect((await lstat(dir)).mode & 0o777).toBe(0o700);
      expect((await lstat(join(dir, ".locks"))).mode & 0o777).toBe(0o700);
      expect((await lstat(join(dir, `${record.plan_id}.json`))).mode & 0o777).toBe(0o600);
    }

    const reloaded = await new PlanLedger(dir).loadPlan(record.plan_id);
    expect(reloaded).toMatchObject({
      plan_id: record.plan_id, schema_version: 1, cwd: root, context_id: "task-context", node_order: record.node_order,
      nodes: { work: { title: "Build [REDACTED]", acceptance: ["Never disclose [REDACTED]"], state: {} } },
    });
    const prompt = reloaded!.nodes.work.prompt!;
    expect(prompt).toContain("Authorization: [REDACTED]");
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(PROMPT_LIMIT);
    expect(prompt).not.toContain("�");
    expect(Object.hasOwn(reloaded!.nodes, "__proto__")).toBe(true);
    expect(record.nodes.work.title).toContain(secret);
  });

  it.each(["../escape", "some/job", "some\\job", ".leading", "with space", "", "a".repeat(129)])(
    "rejects invalid plan ID %j before accessing storage",
    async (id) => {
      await expect(ledger.loadPlan(id)).rejects.toThrow("Invalid plan ID.");
      await expect(ledger.savePlan({ ...plan(), plan_id: id })).rejects.toThrow("Invalid plan ID.");
      await expect(ledger.updatePlan(id, () => undefined)).rejects.toThrow("Invalid plan ID.");
      expect(await readdir(root)).toEqual([]);
    },
  );

  it("skips oversized, malformed, directory and wrongly named records", async () => {
    await mkdir(dir);
    await Promise.all([
      writeFile(join(dir, "oversized.json"), Buffer.alloc(MAX_PLAN_BYTES + 1)),
      writeFile(join(dir, "malformed.json"), JSON.stringify({ schema_version: 1, plan_id: "malformed", nodes: [] })),
      writeFile(join(dir, "wrong-id.json"), JSON.stringify(plan())),
      mkdir(join(dir, "directory.json")),
    ]);
    for (const id of ["oversized", "malformed", "wrong-id", "directory", "missing"]) {
      await expect(ledger.loadPlan(id)).resolves.toBeUndefined();
    }
    await expect(ledger.listPlans()).resolves.toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses symbolic links to files and to the ledger directory", async () => {
    const realPlan = { ...plan(), plan_id: "external" };
    await mkdir(dir);
    const outside = join(root, "outside.json");
    await writeFile(outside, JSON.stringify(realPlan));
    await symlink(outside, join(dir, "external.json"));
    const alias = join(root, "alias");
    await symlink(dir, alias, "dir");
    await expect(ledger.loadPlan("external")).resolves.toBeUndefined();
    await expect(ledger.listPlans()).resolves.toEqual([]);
    await expect(new PlanLedger(alias).savePlan(realPlan)).rejects.toThrow("real directory");
    expect(await readFile(outside, "utf8")).toBe(JSON.stringify(realPlan));
  });

  it("serializes updates across instances while preserving concurrent integration and node state", async () => {
    const record = plan([
      { id: "a", title: "First", task_type: "implementation" },
      { id: "b", title: "Second", task_type: "implementation" },
    ]);
    const other = new PlanLedger(dir);
    await ledger.savePlan(record);
    const id = record.plan_id;
    await Promise.all([
      ledger.updateNode(id, "a", { latest_job_id: "job-a", status: "completed" }),
      other.updateNode(id, "a", { verification_status: "passed" }),
      ledger.updateNode(id, "b", { job_ids: ["job-b-attempt-1"], attempts: 1 }),
      other.updateNode(id, "b", { latest_job_id: "job-b-attempt-2", reroutes: 1 }),
      ledger.recordIntegration(id, {
        integration_id: "stage-a", path: "/stage", candidate_sha: "tree-sha", status: "staged",
        job_ids: ["job-a"], created_at: new Date(NOW).toISOString(),
      }).then(() => other.markIntegrated(id, ["job-a"], { integrationId: "stage-a" })),
      ledger.markCleaned(id, ["job-a", "job-b-attempt-1"]),
      other.updateNode(id, "a", { contract: "valid" }),
    ]);
    const latest = await ledger.loadPlan(id);
    expect(latest?.nodes.a.state).toMatchObject({
      latest_job_id: "job-a", status: "completed", verification_status: "passed", contract: "valid", integrated: true, cleaned: true,
    });
    expect(latest?.nodes.b.state).toMatchObject({
      latest_job_id: "job-b-attempt-2", job_ids: expect.arrayContaining(["job-b-attempt-1", "job-b-attempt-2"]), attempts: 1, reroutes: 1,
    });
    expect(latest?.nodes.b.state.job_ids).toHaveLength(2);
    expect(latest?.nodes.b.state.cleaned).toBeUndefined();
    expect(latest?.integrations).toEqual([{
      integration_id: "stage-a", path: "/stage", candidate_sha: "tree-sha", status: "applied",
      job_ids: ["job-a"], created_at: new Date(NOW).toISOString(),
    }]);
  });

  it("leaves the previous file readable on a failed update and continues processing the queue", async () => {
    const record = plan();
    await ledger.savePlan(record);
    const failure = ledger.updatePlan(record.plan_id, (saved) => ({ ...saved, plan_id: "a-different-plan" }));
    const recovery = ledger.updatePlan(record.plan_id, (saved) => { saved.auto_advance_paused = true; });
    await expect(failure).rejects.toThrow("Cannot change a plan ID");
    await expect(recovery).resolves.toMatchObject({ plan_id: record.plan_id, auto_advance_paused: true });
    await expect(ledger.loadPlan(record.plan_id)).resolves.toMatchObject({ auto_advance_paused: true });
  });

  it("keeps a new attempt's changes visible after a prior attempt was verified and integrated", async () => {
    const record = plan([{
      id: "work", title: "Do the work", task_type: "implementation", mode: "write", isolation: "worktree",
    }]);
    await ledger.savePlan(record);
    await ledger.updateNode(record.plan_id, "work", {
      latest_job_id: "earlier", status: "completed", verification_status: "passed", integrated: true, cleaned: true,
      contract: "valid", attempts: 1,
    });
    const saved = await ledger.updateNode(record.plan_id, "work", { latest_job_id: "current", status: "running" });
    expect(saved?.nodes.work.state).toMatchObject({
      latest_job_id: "current", job_ids: ["earlier", "current"], attempts: 1, status: "running",
    });
    const job = live(record, "work", "current", {
      worktree: { path: "/worktree", branch: "orch/current", base_commit: "base", result_commit: "new-artifact" },
    });
    const progress = computePlanProgress(saved!, new Map([[job.job_id, job]]));
    expect(progress.unintegrated).toEqual(["work"]);
    expect(progress.unverified).toEqual(["work"]);
  });

  it("lists newest first and prunes expired plans and older bytes while protecting active IDs", async () => {
    const entries = [
      { id: "expired", age: 1, expires: true },
      { id: "old", age: 10 },
      { id: "older-kept", age: 3 },
      { id: "newest", age: 0 },
      { id: "active", age: 12, expires: true },
    ];
    const byId = new Map<string, number>();
    for (const { id, age, expires } of entries) {
      const date = new Date(NOW - age * DAY_MS).toISOString();
      await ledger.savePlan({
        ...plan(), plan_id: id, created_at: date, updated_at: date,
        ...(expires ? { expires_at: new Date(NOW - 1).toISOString() } : {}),
      });
      byId.set(id, (await lstat(join(dir, `${id}.json`))).size);
    }
    const bytes = (...ids: string[]) => ids.reduce((sum, id) => sum + byId.get(id)!, 0);
    expect((await ledger.listPlans(2)).map(({ plan_id }) => plan_id)).toEqual(["newest", "expired"]);
    await expect(ledger.pruneOldPlans({
      retentionDays: 7, maxTotalBytes: bytes("active", "newest"), activePlanIds: new Set(["active"]), now: NOW,
    })).resolves.toEqual({ removed: 3, freedBytes: bytes("expired", "old", "older-kept") });
    expect((await ledger.listPlans()).map(({ plan_id }) => plan_id)).toEqual(["newest", "active"]);
  });

  it("persists the preview's config_revision across save, load and updates", async () => {
    const original = preview([{ id: "work", title: "Do the work", task_type: "review" }]);
    expect(original.config_revision).toEqual(expect.any(String));
    const record = buildPersistedPlanRecord(original);
    expect(record.config_revision).toBe(original.config_revision);
    await ledger.savePlan(record);
    await expect(new PlanLedger(dir).loadPlan(record.plan_id)).resolves.toMatchObject({ config_revision: original.config_revision });
    const updated = await ledger.updateNode(record.plan_id, "work", { status: "running" });
    expect(updated?.config_revision).toBe(original.config_revision);
  });

  it("persists subtask requires, keeps legacy plans without it loadable, and rejects a malformed value", async () => {
    const outside = await mkdtemp(join(tmpdir(), "orch-plan-outside-"));
    try {
      const original = buildPlanPreview({
        config, cwd: root,
        subtasks: [
          { id: "logs", title: "Logs", task_type: "codebase_qa", requires: { shell: "readonly", external_read_paths: [await realpath(outside)] } },
          { id: "plain", title: "Plain", task_type: "codebase_qa" },
        ],
      });
      const record = buildPersistedPlanRecord(original, { cwd: root });
      const expected = { shell: "readonly", external_read_paths: [await realpath(outside)] };
      expect(record.nodes.logs.requires).toEqual(expected);
      expect(record.nodes.plain.requires).toBeUndefined();
      await ledger.savePlan(record);
      const reloaded = await new PlanLedger(dir).loadPlan(record.plan_id);
      expect(reloaded?.nodes.logs.requires).toEqual(expected);
      expect(reloaded?.nodes.plain).not.toHaveProperty("requires");

      // A plan file written before the field existed still loads.
      const legacyPath = join(dir, `${record.plan_id}.json`);
      const legacy = JSON.parse(await readFile(legacyPath, "utf8"));
      delete legacy.nodes.logs.requires;
      await writeFile(legacyPath, JSON.stringify(legacy));
      const legacyLoaded = await new PlanLedger(dir).loadPlan(record.plan_id);
      expect(legacyLoaded?.nodes.logs).toBeDefined();
      expect(legacyLoaded?.nodes.logs.requires).toBeUndefined();

      // A hand-edited value outside the contract is not trusted.
      legacy.nodes.logs.requires = { shell: "root" };
      await writeFile(legacyPath, JSON.stringify(legacy));
      expect(await new PlanLedger(dir).loadPlan(record.plan_id)).toBeUndefined();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("round-trips captured artifact and review binding state, and resets it for a new attempt", async () => {
    const record = plan([
      { id: "work", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
      { id: "review", title: "Review", task_type: "review", depends_on: ["work"], output: "verdict" },
    ]);
    await ledger.savePlan(record);
    await ledger.updateNode(record.plan_id, "work", {
      latest_job_id: "job-work", status: "completed", captured_commit: "c".repeat(40), has_changes: true,
    });
    const binding = { work: { job_id: "job-work", result_commit: "c".repeat(40) }, ["__proto__"]: { job_id: "odd-key" } };
    await ledger.updateNode(record.plan_id, "review", { latest_job_id: "job-review", status: "completed", reviewed_upstream: binding });
    const reloaded = await new PlanLedger(dir).loadPlan(record.plan_id);
    expect(reloaded?.nodes.work.state).toMatchObject({ captured_commit: "c".repeat(40), has_changes: true });
    const reviewed = reloaded!.nodes.review.state.reviewed_upstream!;
    expect(reviewed.work).toEqual({ job_id: "job-work", result_commit: "c".repeat(40) });
    expect(Object.hasOwn(reviewed, "__proto__")).toBe(true);
    expect(reviewed["__proto__"]).toEqual({ job_id: "odd-key" });

    const retried = await ledger.updateNode(record.plan_id, "work", { latest_job_id: "job-work-2", status: "running" });
    expect(retried?.nodes.work.state.captured_commit).toBeUndefined();
    expect(retried?.nodes.work.state.has_changes).toBeUndefined();
  });

  it("stores 16 subtasks with 64 KiB prompts and refuses a record over the 2 MiB limit without writing it", async () => {
    expect(MAX_PLAN_BYTES).toBe(2 * 1024 * 1024);
    const ids = Array.from({ length: 16 }, (_unused, index) => `step-${index}`);
    const record = plan(ids.map((id) => ({ id, title: `Review ${id}`, task_type: "review" })));
    const prompt = "Check every exported function for input validation.\n".repeat(2_000).slice(0, PROMPT_LIMIT);
    expect(Buffer.byteLength(prompt)).toBe(PROMPT_LIMIT);
    for (const id of ids) record.nodes[id].prompt = prompt;
    await ledger.savePlan(record);
    const size = (await stat(join(dir, `${record.plan_id}.json`))).size;
    expect(size).toBeGreaterThan(16 * PROMPT_LIMIT);
    expect(size).toBeLessThanOrEqual(MAX_PLAN_BYTES);
    expect((await ledger.loadPlan(record.plan_id))?.nodes["step-15"].prompt).toBe(prompt);

    const oversized = { ...plan(), plan_id: "oversized" };
    oversized.nodes.work.title = "t".repeat(MAX_PLAN_BYTES);
    expect(() => validateSerializedPlanSize(oversized)).toThrow(/oversized is \d+ bytes, over the 2097152-byte storage limit/);
    expect(validateSerializedPlanSize(record)).toBe(JSON.stringify(record) + "\n");
    await expect(ledger.savePlan(oversized)).rejects.toThrow("over the 2097152-byte storage limit");
    await expect(ledger.loadPlan("oversized")).resolves.toBeUndefined();
    expect((await readdir(dir)).filter((name) => name.startsWith("oversized"))).toEqual([]);
  });

  it("keeps every concurrent node update when a second process's ledger writes the same plan", async () => {
    const ids = Array.from({ length: 8 }, (_unused, index) => `node-${index}`);
    const record = plan(ids.map((id) => ({ id, title: id, task_type: "review" })));
    await ledger.savePlan(record);
    // A fresh module instance has its own in-process write queue, like another process: only the lock file orders them.
    vi.resetModules();
    const { PlanLedger: OtherProcessLedger } = await import("../../src/runtime/plan-ledger.js");
    const other = new OtherProcessLedger(dir);
    await Promise.all(ids.flatMap((id, index) => [
      (index % 2 === 0 ? ledger : other).updateNode(record.plan_id, id, { status: "completed" }),
      (index % 2 === 0 ? other : ledger).updateNode(record.plan_id, id, { attempts: index + 1 }),
    ]));
    const saved = await ledger.loadPlan(record.plan_id);
    for (const [index, id] of ids.entries()) {
      expect(saved?.nodes[id].state).toMatchObject({ status: "completed", attempts: index + 1 });
    }
    expect(await readdir(join(dir, ".locks"))).toEqual([]);
  });

  describe("interprocess lock", () => {
    const children: ChildProcess[] = [];
    const lockPath = (planId: string) => join(dir, ".locks", `${planId}.lock`);

    afterEach(async () => {
      for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
          await once(child, "exit");
        }
      }
    });

    async function liveProcessId(): Promise<number> {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
      children.push(child);
      await once(child, "spawn");
      return child.pid!;
    }

    async function deadProcessId(): Promise<number> {
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      await once(child, "exit");
      return child.pid!;
    }

    async function savedPlanWithForeignLock(owner: string, ageMs = 0): Promise<PersistedPlanRecord> {
      const record = plan();
      await ledger.savePlan(record);
      await writeFile(lockPath(record.plan_id), owner, { mode: 0o600 });
      if (ageMs > 0) {
        const when = new Date(Date.now() - ageMs);
        await utimes(lockPath(record.plan_id), when, when);
      }
      return record;
    }

    it("waits for a live foreign holder and writes only after it releases the lock", async () => {
      const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await liveProcessId(), token: "foreign" }));
      let settled = false;
      const update = ledger.updateNode(record.plan_id, "work", { status: "completed" }).finally(() => { settled = true; });
      // Elapsed time is the point here: the writer must still be waiting while the foreign process holds the lock.
      await sleep(200);
      expect(settled).toBe(false);
      expect((await ledger.loadPlan(record.plan_id))?.nodes.work.state.status).toBeUndefined();
      await rm(lockPath(record.plan_id));
      await expect(update).resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
      expect(await readdir(join(dir, ".locks"))).toEqual([]);
    });

    it("gives up after the bounded wait and leaves a live holder's lock alone", async () => {
      const owner = JSON.stringify({ pid: await liveProcessId(), token: "foreign" });
      const record = await savedPlanWithForeignLock(owner);
      const impatient = new PlanLedger(dir, { lockWaitMs: 50 });
      await expect(impatient.updateNode(record.plan_id, "work", { status: "completed" }))
        .rejects.toThrow(`Timed out waiting for the plan ledger lock of plan ${record.plan_id}.`);
      await expect(impatient.savePlan(record)).rejects.toThrow("Timed out waiting");
      expect(await readFile(lockPath(record.plan_id), "utf8")).toBe(owner);
    });

    it.each([
      ["a dead owner PID", async () => JSON.stringify({ pid: await deadProcessId(), token: "crashed" }), 0],
      ["no readable owner and an old mtime", async () => "", 60 * 60_000],
      ["a live PID older than any ledger write could take", async () => JSON.stringify({ pid: process.pid, token: "reused" }), 60 * 60_000],
    ])("reclaims a stale lock with %s", async (_label, owner, ageMs) => {
      const record = await savedPlanWithForeignLock(await owner(), ageMs);
      await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
        .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
      // The stale lock, its tombstone and our own lock are all gone.
      expect(await readdir(join(dir, ".locks"))).toEqual([]);
    });

    it("lists and prunes plans while ignoring the lock directory and leftover lock files", async () => {
      const record = await savedPlanWithForeignLock(JSON.stringify({ pid: process.pid, token: "held" }));
      await writeFile(join(dir, ".locks", "stray.json"), JSON.stringify(record));
      await writeFile(join(dir, ".locks", `${record.plan_id}.lock.0000.stale`), "");
      expect((await ledger.listPlans()).map(({ plan_id }) => plan_id)).toEqual([record.plan_id]);
      await expect(ledger.loadPlan(".locks")).rejects.toThrow("Invalid plan ID.");
      await rm(lockPath(record.plan_id));
      await expect(ledger.pruneOldPlans({ retentionDays: 0, maxTotalBytes: 1, now: NOW })).resolves.toMatchObject({ removed: 1 });
      expect((await readdir(dir)).sort()).toEqual([".locks"]);
      expect((await readdir(join(dir, ".locks"))).sort()).toEqual([`${record.plan_id}.lock.0000.stale`, "stray.json"]);
    });
  });
});

describe("computePlanProgress", () => {
  it("uses live jobs, rejects failed and unapproved dependencies, and proposes runnable work", () => {
    const record = plan([
      { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
      { id: "failed", title: "A failed prerequisite", task_type: "review" },
      { id: "runner", title: "Working", task_type: "review" },
      { id: "queued", title: "Waiting for a slot", task_type: "review" },
      { id: "review", title: "Review", task_type: "review", depends_on: ["author"], output: "verdict" },
      { id: "broken-contract", title: "Invalid", task_type: "review" },
      { id: "blocked", title: "Needs review and prerequisites", task_type: "review", depends_on: ["review", "failed", "broken-contract"] },
      { id: "pending", title: "Wait for runner", task_type: "review", depends_on: ["runner"] },
      { id: "ready", title: "Next work", task_type: "review", depends_on: ["author"], prompt: "Inspect the change." },
    ]);
    record.nodes.author.state = { latest_job_id: "job-author", status: "running" };
    record.nodes.failed.state = { status: "timed_out" };
    record.nodes.queued.state = { status: "queued" };
    record.nodes.review.state = { latest_job_id: "job-review", status: "completed", verdict_decision: "approve" };
    record.nodes["broken-contract"].state = { status: "completed", contract: "invalid" };
    const jobs = new Map<string, JobRecord>([
      ["job-author", live(record, "author", "job-author", {
        worktree: { path: "/worktree", branch: "orch/job-author", base_commit: "base", result_commit: "candidate" },
      })],
      ["job-review", live(record, "review", "job-review", {
        result: {
          summary: "Fix this", truncated: false, total_output_bytes: 8, exit_code: 0, duration_ms: 1,
          structured: { decision: "request_changes" }, contract: "valid",
        },
      })],
      ["job-runner", live(record, "runner", "job-runner", {
        status: "running",
        stall_signal: {
          action: "warn", pattern: "repeated_error", count: 3, detected_at: new Date(NOW).toISOString(), summary: "Repeated",
        },
      })],
      ["unrelated", live(record, "runner", "unrelated", { plan_id: "another-plan", status: "failed" })],
    ]);

    const progress = computePlanProgress(record, jobs);
    expect(progress).toMatchObject({
      plan_id: record.plan_id, total_nodes: 9, completed_nodes: 3, running_nodes: 1, queued_nodes: 1, failed_nodes: 1,
      pending_nodes: 3, waves: record.waves, ready: ["ready"], unintegrated: ["author"], unverified: ["author"],
      stalled_jobs: ["job-runner"], next_actions: [{ tool: "orch_run", args: {
        plan_id: record.plan_id, subtask_id: "ready", async: true, prompt: "Inspect the change.",
      } }],
    });
    expect(progress.failed_blocking).toEqual(expect.arrayContaining(["review", "failed", "broken-contract"]));
    expect(progress.blocked.blocked.join(" ")).toMatch(/request_changes.*timed_out.*invalid contract/);
    expect(progress.blocked.pending).toEqual(["Dependency runner is running."]);
    expect(record.nodes.author.state.status).toBe("running");
  });

  it("uses persisted artifact evidence and waits for related reviews before suggesting integration", () => {
    const record = plan([
      { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
      { id: "spec-review", title: "Review spec", task_type: "review", depends_on: ["author"], output: "verdict" },
      { id: "code-review", title: "Review code", task_type: "review", depends_on: ["spec-review"], output: "verdict" },
      { id: "independent-review", title: "Other review", task_type: "review", output: "verdict" },
    ]);
    record.nodes.author.state = { job_ids: ["job-author"], status: "completed", verification_status: "passed" };
    record.integrations = [{
      integration_id: "staged", status: "staged", job_ids: ["job-author"], created_at: record.created_at,
    }];
    record.nodes["spec-review"].state = { status: "completed", verdict_decision: "approve", contract: "valid" };
    expect(computePlanProgress(record).next_actions.map(({ tool }) => tool)).not.toContain("orch_integrate");

    record.nodes["code-review"].state = { status: "completed", verdict_decision: "approve", contract: "valid" };
    const progress = computePlanProgress(record);
    expect(progress.unintegrated).toEqual(["author"]);
    expect(progress.unverified).toEqual([]);
    expect(progress.next_actions).toContainEqual({
      tool: "orch_integrate", args: { plan_id: record.plan_id, job_ids: ["job-author"], action: "check" },
      reason: expect.any(String),
    });
  });

  it("waits for a related review even when the plan did not request a structured verdict", () => {
    const record = plan([
      { id: "work", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
      { id: "review", title: "Review", task_type: "review", mode: "readonly", depends_on: ["work"] },
    ]);
    const job = live(record, "work", "job-author", {
      worktree: { path: "/worktree", branch: "orch/job-author", base_commit: "base", dirty: true },
    });
    const jobs = new Map([[job.job_id, job]]);
    expect(computePlanProgress(record, jobs).next_actions.map(({ tool }) => tool)).toEqual(["orch_run"]);
    record.nodes.review.state.status = "completed";
    expect(computePlanProgress(record, jobs).next_actions.map(({ tool }) => tool)).toEqual(["orch_integrate"]);
  });

  it("ignores cleaned or losing tournament worktrees after a selection is applied or discarded", () => {
    const record = plan([{
      id: "build", title: "Build", task_type: "implementation", candidates: 2,
    }]);
    const jobs = new Map<string, JobRecord>();
    for (const candidateId of ["build@1", "build@2"]) {
      const jobId = `job-${candidateId}`;
      record.nodes[candidateId].state = { latest_job_id: jobId, status: "completed" };
      jobs.set(jobId, live(record, candidateId, jobId, {
        worktree: { path: "/worktree", branch: "orch/branch", base_commit: "base", dirty: true },
      }));
    }
    expect(computePlanProgress(record, jobs).unintegrated).toEqual(["build@1", "build@2"]);
    expect(computePlanProgress(record, jobs).next_actions.map(({ tool }) => tool)).not.toContain("orch_integrate");
    record.nodes["build@1"].state.cleaned = true;
    expect(computePlanProgress(record, jobs).unintegrated).toEqual(["build@2"]);
    record.nodes["build@1"].state.integrated = true;
    expect(computePlanProgress(record, jobs).unintegrated).toEqual([]);
    record.nodes["build@1"].state.integrated = false;
    record.integrations = [{
      integration_id: "selection", job_ids: ["job-build@1"], status: "discarded", path: "/stage", created_at: record.created_at,
    }];
    expect(computePlanProgress(record, jobs).unintegrated).toEqual([]);
  });

  it("caps suggested calls while preserving every ready node", () => {
    const tasks = Array.from({ length: 10 }, (_, index) => ({
      id: `node-${index}`, title: `Review ${index}`, task_type: "review",
    }));
    const progress = computePlanProgress(plan(tasks));
    expect(progress.ready).toEqual(tasks.map(({ id }) => id));
    expect(progress.next_actions).toHaveLength(8);
  });

  it("keeps persisted captured work unintegrated after a restart that has no live jobs", () => {
    const record = plan([{ id: "work", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" }]);
    const completed: PlanNodeState = { latest_job_id: "job-work", status: "completed", verification_status: "passed" };
    record.nodes.work.state = { ...completed, captured_commit: "c".repeat(40), has_changes: true };
    const progress = computePlanProgress(record, new Map());
    expect(progress.unintegrated).toEqual(["work"]);
    expect(progress.next_actions).toEqual([{
      tool: "orch_integrate", args: { plan_id: record.plan_id, job_ids: ["job-work"], action: "check" }, reason: expect.any(String),
    }]);
    // A captured commit alone counts as changes; an explicit "no changes" does not.
    record.nodes.work.state = { ...completed, captured_commit: "c".repeat(40) };
    expect(computePlanProgress(record).unintegrated).toEqual(["work"]);
    record.nodes.work.state = { ...completed, captured_commit: "c".repeat(40), has_changes: false };
    expect(computePlanProgress(record).unintegrated).toEqual([]);
    record.nodes.work.state = { ...completed, has_changes: true, integrated: true };
    expect(computePlanProgress(record).unintegrated).toEqual([]);
  });

  describe("stale review approvals", () => {
    const FIRST = "a".repeat(40);
    const SECOND = "b".repeat(40);

    function reviewedPlan(authorState: PlanNodeState) {
      const record = plan([
        { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
        { id: "review", title: "Review", task_type: "review", depends_on: ["author"], output: "verdict", prompt: "Review it." },
        // Not a review itself, so only the review above gates the author's integration.
        { id: "downstream", title: "Next", task_type: "implementation", depends_on: ["review"] },
      ]);
      record.nodes.author.state = { status: "completed", verification_status: "passed", has_changes: true, ...authorState };
      record.nodes.review.state = {
        latest_job_id: "job-review", status: "completed", contract: "valid", verdict_decision: "approve",
        reviewed_upstream: { author: { job_id: "job-author-1", result_commit: FIRST } },
      };
      return record;
    }

    it("honours a review whose upstream job and commit are unchanged", () => {
      const record = reviewedPlan({ latest_job_id: "job-author-1", captured_commit: FIRST });
      const progress = computePlanProgress(record);
      expect(progress.stale_reviews).toEqual([]);
      expect(progress.ready).toEqual(["downstream"]);
      expect(progress.next_actions.map(({ tool }) => tool)).toEqual(["orch_run", "orch_integrate"]);
    });

    it.each([
      ["a new upstream attempt", { latest_job_id: "job-author-2", captured_commit: SECOND }, "earlier attempt of author"],
      ["a new captured commit of the same job", { latest_job_id: "job-author-1", captured_commit: SECOND }, "earlier artifact of author"],
      ["a commit that can no longer be confirmed", { latest_job_id: "job-author-1" }, "earlier artifact of author"],
    ])("invalidates the approval after %s", (_label, authorState, reason) => {
      const record = reviewedPlan(authorState);
      const progress = computePlanProgress(record);
      expect(progress.stale_reviews).toEqual(["review"]);
      expect(progress.ready).toEqual([]);
      expect(progress.blocked.downstream).toEqual([expect.stringContaining(reason)]);
      expect(progress.failed_blocking).toEqual([]);
      expect(progress.unintegrated).toEqual(["author"]);
      expect(progress.next_actions).toEqual([{
        tool: "orch_run", args: { plan_id: record.plan_id, subtask_id: "review", async: true, prompt: "Review it." },
        reason: expect.stringContaining("run it again"),
      }]);
    });

    it("sees a new commit from the live job even when the ledger still has the old one", () => {
      const record = reviewedPlan({ latest_job_id: "job-author-1", captured_commit: FIRST });
      const job = live(record, "author", "job-author-1", {
        worktree: { path: "/worktree", branch: "orch/job-author-1", base_commit: "base", result_commit: SECOND },
      });
      expect(computePlanProgress(record, new Map([[job.job_id, job]])).stale_reviews).toEqual(["review"]);
    });

    it("does not suggest re-running a stale review while its own upstream is still running", () => {
      const record = reviewedPlan({ latest_job_id: "job-author-2", status: "running" });
      const progress = computePlanProgress(record);
      expect(progress.stale_reviews).toEqual(["review"]);
      expect(progress.next_actions).toEqual([]);
    });
  });

  it("requires a valid declared contract before a dependent is ready", () => {
    const record = plan([
      { id: "scan", title: "Scan", task_type: "review", output: "findings" },
      { id: "next", title: "Next", task_type: "review", depends_on: ["scan"] },
    ]);
    record.nodes.scan.state = { status: "completed", contract: "missing" };
    let progress = computePlanProgress(record);
    expect(progress.ready).toEqual([]);
    expect(progress.blocked.next).toEqual(["Dependency scan returned no findings contract."]);
    expect(progress.failed_blocking).toEqual(["scan"]);
    record.nodes.scan.state = { status: "completed" };
    progress = computePlanProgress(record);
    expect(progress.blocked.next).toEqual(["Dependency scan has no validated findings contract yet."]);
    expect(progress.failed_blocking).toEqual([]);
    record.nodes.scan.state = { status: "completed", contract: "valid" };
    expect(computePlanProgress(record).ready).toEqual(["next"]);
  });
});

describe("evaluateNodePrerequisite", () => {
  const record = plan([
    { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
    { id: "plain", title: "No contract", task_type: "review" },
    { id: "scan", title: "Findings", task_type: "review", output: "findings" },
    { id: "verdict", title: "Verdict", task_type: "review", depends_on: ["author"], output: "verdict" },
  ]);
  const withState = (id: string, state: PlanNodeState): PersistedPlanNode => ({ ...record.nodes[id], state });
  const approved: PlanNodeState = { status: "completed", contract: "valid", verdict_decision: "approve" };

  it.each<[string, string, PlanNodeState, { satisfied: boolean; blocking?: boolean; reason?: RegExp }]>([
    ["a pending node", "plain", {}, { satisfied: false, blocking: false, reason: /plain is pending/ }],
    ["a running node", "plain", { status: "running" }, { satisfied: false, blocking: false, reason: /plain is running/ }],
    ["a failed node", "plain", { status: "failed" }, { satisfied: false, blocking: true, reason: /plain failed/ }],
    ["a completed node without a declared contract", "plain", { status: "completed" }, { satisfied: true }],
    ["an invalid contract even when none was declared", "plain", { status: "completed", contract: "invalid" }, { satisfied: false, blocking: true }],
    ["a declared contract not validated yet", "scan", { status: "completed" }, { satisfied: false, blocking: false }],
    ["a missing declared contract", "scan", { status: "completed", contract: "missing" }, { satisfied: false, blocking: true }],
    ["an invalid declared contract", "scan", { status: "completed", contract: "invalid" }, { satisfied: false, blocking: true }],
    ["a valid declared contract", "scan", { status: "completed", contract: "valid" }, { satisfied: true }],
    ["a valid verdict without a decision", "verdict", { status: "completed", contract: "valid" }, { satisfied: false, blocking: false }],
    ["a request_changes verdict", "verdict", { ...approved, verdict_decision: "request_changes" }, { satisfied: false, blocking: true }],
    ["a block verdict", "verdict", { ...approved, verdict_decision: "block" }, { satisfied: false, blocking: true }],
    ["an approve verdict", "verdict", approved, { satisfied: true }],
  ])("judges %s", (_label, id, state, expected) => {
    const result = evaluateNodePrerequisite(withState(id, state), record.nodes);
    expect(result.satisfied).toBe(expected.satisfied);
    if (expected.satisfied) expect(result).toEqual({ satisfied: true });
    else expect(result).toMatchObject({ blocking: expected.blocking, reason: expected.reason ?? expect.any(String) });
  });

  it("rejects an approval whose reviewed upstream changed or disappeared", () => {
    const nodes = { ...record.nodes, author: withState("author", { latest_job_id: "job-2", status: "completed", captured_commit: "c2" }) };
    const review = (seen: Record<string, { job_id?: string; result_commit?: string }>) =>
      evaluateNodePrerequisite(withState("verdict", { ...approved, reviewed_upstream: seen }), nodes);
    expect(review({ author: { job_id: "job-2", result_commit: "c2" } })).toEqual({ satisfied: true });
    expect(review({ author: { job_id: "job-1", result_commit: "c2" } })).toMatchObject({ satisfied: false, blocking: false, reason: /earlier attempt/ });
    expect(review({ author: { job_id: "job-2", result_commit: "c1" } })).toMatchObject({ satisfied: false, reason: /earlier artifact/ });
    expect(review({ gone: { job_id: "job-0" } })).toMatchObject({ satisfied: false, reason: /no longer in the plan/ });
  });

  it("lays live jobs of the same plan over the persisted state", () => {
    const node = withState("scan", { latest_job_id: "job-scan", status: "running" });
    const result = { summary: "ok", truncated: false, total_output_bytes: 2, exit_code: 0, duration_ms: 1, contract: "valid" as const };
    const own = live(record, "scan", "job-scan", { result });
    expect(evaluateNodePrerequisite(node, record.nodes, new Map([[own.job_id, own]]), { planId: record.plan_id }))
      .toEqual({ satisfied: true });
    const foreign = live(record, "scan", "job-elsewhere", { plan_id: "another-plan", result });
    const pending = withState("scan", { status: "running" });
    expect(evaluateNodePrerequisite(pending, record.nodes, new Map([[foreign.job_id, foreign]]), { planId: record.plan_id }))
      .toMatchObject({ satisfied: false, reason: /scan is running/ });
  });
});

describe("JobStore regressions", () => {
  const MAX_META_BYTES = 262_144;
  let root: string;
  let store: JobStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-job-store-regressions-"));
    store = new JobStore(join(root, "runs"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function job(jobId: string, extra: Partial<JobRecord> = {}): JobRecord {
    return { job_id: jobId, status: "completed", created_at: new Date(NOW).toISOString(), warnings: [], ...extra } as JobRecord;
  }

  function verdictResult(structured: unknown): JobRecord["result"] {
    return { summary: "Reviewed", truncated: false, total_output_bytes: 8, exit_code: 0, duration_ms: 1, contract: "valid", structured };
  }

  describe("structured output storage", () => {
    it("round-trips structured output in a private, bounded structured.json", async () => {
      await store.initialize("job-1");
      const structured = { decision: "approve", reasons: ["Looks right 🙂"] };
      await store.saveStructured("job-1", structured);
      await expect(store.readStructured("job-1")).resolves.toEqual(structured);
      if (process.platform !== "win32") {
        expect((await stat(join(store.getJobDir("job-1"), "structured.json"))).mode & 0o777).toBe(0o600);
      }
      await expect(store.saveStructured("job-1", { blob: "x".repeat(512 * 1024) })).rejects.toMatchObject({ code: "EFBIG" });
      await expect(store.readStructured("job-1")).resolves.toEqual(structured);
      await expect(store.readStructured("missing-job")).resolves.toBeUndefined();
      await expect(store.readStructured("../escape")).resolves.toBeUndefined();
      await writeFile(join(store.getJobDir("job-1"), "structured.json"), Buffer.alloc(512 * 1024 + 1, " "));
      await expect(store.readStructured("job-1")).resolves.toBeUndefined();
    });

    it("keeps meta.json readable for a large Unicode verdict and restores it on load without touching the live job", async () => {
      await store.initialize("job-big");
      // About 420 KiB of multi-byte text: on its own it would push meta.json past its 256 KiB read limit.
      const structured = { decision: "approve", reasons: Array.from({ length: 120 }, (_unused, index) => `${index}: ${"проверено 🙂 ".repeat(150)}`) };
      expect(Buffer.byteLength(JSON.stringify(structured))).toBeGreaterThan(MAX_META_BYTES);
      const record = job("job-big", { contract_kind: "verdict", result: verdictResult(structured) });
      const before = structuredClone(record);
      await store.persistJobMeta(record);
      expect(record).toEqual(before);

      const dir = store.getJobDir("job-big");
      const metaBytes = (await stat(join(dir, "meta.json"))).size;
      expect(metaBytes).toBeLessThan(16 * 1024);
      const raw = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as JobRecord;
      expect(raw.result?.structured).toEqual({ decision: "approve", structured_on_disk: true });
      await expect(store.readStructured("job-big")).resolves.toEqual(structured);
      const loaded = await store.readStoredJobMeta("job-big");
      expect(loaded?.result?.structured).toEqual(structured);
      expect(loaded?.result?.contract).toBe("valid");
      // A listing stays cheap: it keeps the summary, which still carries the decision.
      const [listed] = await store.listStoredJobs(5);
      expect(listed.meta.result?.structured).toEqual({ decision: "approve", structured_on_disk: true });
    });

    it("moves structured output over 16 KiB out of meta.json and keeps small output inline", async () => {
      await store.initialize("job-medium");
      await store.initialize("job-small");
      const medium = { winner: "A", ranking: ["A", "B"], notes: "n".repeat(20 * 1024) };
      await store.persistJobMeta(job("job-medium", { result: verdictResult(medium) }));
      expect(JSON.parse(await readFile(join(store.getJobDir("job-medium"), "meta.json"), "utf8")).result.structured)
        .toEqual({ winner: "A", structured_on_disk: true });
      await expect(store.readStoredJobMeta("job-medium")).resolves.toMatchObject({ result: { structured: medium } });

      const small = { verdict: "pass", summary: "Fine" };
      await store.persistJobMeta(job("job-small", { result: verdictResult(small) }));
      await expect(store.readStoredJobMeta("job-small")).resolves.toMatchObject({ result: { structured: small } });
      expect(await readdir(store.getJobDir("job-small"))).not.toContain("structured.json");
    });

    it("summarizes structured output too large to store at all instead of writing an unreadable meta.json", async () => {
      await store.initialize("job-huge");
      const structured = { decision: "block", reasons: ["🙂".repeat(200 * 1024)] };
      await store.persistJobMeta(job("job-huge", { result: verdictResult(structured) }));
      const loaded = await store.readStoredJobMeta("job-huge");
      expect(loaded?.result?.structured).toEqual({ decision: "block", structured_omitted: true });
      expect(await readdir(store.getJobDir("job-huge"))).not.toContain("structured.json");
    });
  });

  describe("openRegularFile", () => {
    it.skipIf(process.platform === "win32")("refuses links even when the platform has no O_NOFOLLOW", async () => {
      await store.initialize("job-1");
      const dir = store.getJobDir("job-1");
      const canonical = await realpath(dir);
      const outside = join(root, "outside.txt");
      await writeFile(outside, "do not read");
      await writeFile(join(dir, "result.md"), "summary");
      await symlink(outside, join(dir, "stdout.log"));
      const withoutNoFollow = { flags: constants.O_RDONLY };
      await expect(openRegularFile(join(dir, "stdout.log"), canonical, withoutNoFollow)).rejects.toMatchObject({ code: "ELOOP" });
      await expect(openRegularFile(join(dir, "result.md"), join(root, "elsewhere"), withoutNoFollow)).rejects.toMatchObject({ code: "ELOOP" });
      const opened = await openRegularFile(join(dir, "result.md"), canonical, withoutNoFollow);
      try {
        expect(opened.size).toBe(Buffer.byteLength("summary"));
      } finally {
        await opened.handle.close();
      }
    });

    it.skipIf(process.platform === "win32")("refuses metadata and logs reached through a linked job directory", async () => {
      const outside = join(root, "outside-run");
      await mkdir(outside);
      await writeFile(join(outside, "meta.json"), JSON.stringify(job("linked")));
      await writeFile(join(outside, "result.md"), "foreign");
      await store.initialize("real");
      await symlink(outside, store.getJobDir("linked"), "dir");
      await expect(store.readStoredJobMeta("linked")).resolves.toBeUndefined();
      await expect(store.readLogChunk("linked", "summary")).rejects.toMatchObject({ code: "ELOOP" });
      await expect(store.readStructured("linked")).resolves.toBeUndefined();
    });
  });

  it("orders listed jobs by created_at before applying the limit, even when directory mtimes disagree", async () => {
    const ids = ["oldest", "middle", "newest"];
    for (const [index, id] of ids.entries()) {
      await store.initialize(id);
      await store.persistJobMeta(job(id, { created_at: new Date(NOW + index * 60_000).toISOString() }));
    }
    // Modification times run the other way round: the oldest job was touched last.
    for (const [index, id] of ids.entries()) {
      const when = new Date(NOW + (10 - index) * 3_600_000);
      await utimes(store.getJobDir(id), when, when);
    }
    const [first] = await store.listStoredJobs(1);
    expect(first.job_id).toBe("newest");
    expect((await store.listStoredJobs(2)).map(({ job_id }) => job_id)).toEqual(["newest", "middle"]);
    expect((await store.listStoredJobs(10)).map(({ job_id }) => job_id)).toEqual(["newest", "middle", "oldest"]);
  });
});
