import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "../../src/config/resolver.js";
import { buildPlanPreview, type PlanSubtaskInput } from "../../src/planner/preview.js";
import { JobStore, currentHostId, openRegularFile } from "../../src/runtime/job-store.js";
import {
  MAX_PLAN_BYTES, PlanLedger, buildPersistedPlanRecord, computePlanProgress, evaluateNodePrerequisite, reclaimGuardPath,
  reclaimStalePlanLock, reviewedWriteProducers, syncDirectory, validateSerializedPlanSize, withLedgerFileLock, type PersistedPlanNode,
  type PersistedPlanRecord, type PlanLockInstance, type PlanNodeState,
} from "../../src/runtime/plan-ledger.js";
import type { JobRecord } from "../../src/types.js";

/**
 * Pass-through `node:fs/promises` with fault injection and observation: opening `deniedDirectory` as a directory (the fsync
 * path) fails with EACCES, as does opening the file `deniedFile`; `link` fails with `linkError` while it is set; `onLink` runs
 * right after every successful `link`; `opens` records paths and flags while set.
 */
const fsFaults = vi.hoisted(() => ({
  deniedDirectory: undefined as string | undefined,
  deniedFile: undefined as string | undefined,
  linkError: undefined as string | undefined,
  onLink: undefined as ((existing: string, created: string) => Promise<void>) | undefined,
  opens: undefined as Array<{ path: string; flags: unknown }> | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const fs = await import("node:fs");
  const denied = (path: unknown) => Object.assign(new Error(`EACCES: permission denied, open '${String(path)}'`), { code: "EACCES" });
  const open = (async (path: Parameters<typeof actual.open>[0], flags?: Parameters<typeof actual.open>[1], mode?: Parameters<typeof actual.open>[2]) => {
    fsFaults.opens?.push({ path: String(path), flags });
    const directoryOpen = typeof flags === "number" && fs.constants.O_DIRECTORY !== undefined && (flags & fs.constants.O_DIRECTORY) !== 0;
    if (directoryOpen && fsFaults.deniedDirectory !== undefined && String(path) === fsFaults.deniedDirectory) throw denied(path);
    if (!directoryOpen && fsFaults.deniedFile !== undefined && String(path) === fsFaults.deniedFile) throw denied(path);
    return actual.open(path, flags, mode);
  }) as typeof actual.open;
  const link = (async (existing: Parameters<typeof actual.link>[0], created: Parameters<typeof actual.link>[1]) => {
    if (fsFaults.linkError !== undefined) {
      throw Object.assign(new Error(`${fsFaults.linkError}: operation not supported, link '${String(existing)}'`), { code: fsFaults.linkError });
    }
    await actual.link(existing, created);
    await fsFaults.onLink?.(String(existing), String(created));
  }) as typeof actual.link;
  return { ...actual, open, link, default: { ...actual, open, link } };
});

afterEach(() => {
  fsFaults.deniedDirectory = undefined;
  fsFaults.deniedFile = undefined;
  fsFaults.linkError = undefined;
  fsFaults.onLink = undefined;
  fsFaults.opens = undefined;
});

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

  it.skipIf(process.platform === "win32").each([
    ["a symlink to a directory", async () => { await mkdir(join(root, "elsewhere")); await symlink(join(root, "elsewhere"), dir, "dir"); }, /real directory, not a symlink/],
    ["a regular file", async () => { await writeFile(dir, "not a directory"); }, /real directory, not a file/],
  ])("M29: fails closed when the plans directory is %s instead of reading it as empty", async (_label, arrange, message) => {
    await arrange();
    await expect(ledger.loadPlan("some-plan")).rejects.toThrow(message);
    await expect(ledger.listPlans()).rejects.toThrow(message);
    await expect(ledger.updatePlan("some-plan", () => undefined)).rejects.toThrow(message);
    await expect(ledger.savePlan(plan())).rejects.toThrow();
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
      ["a dead owner PID recorded on this host", async () => JSON.stringify({ pid: await deadProcessId(), token: "crashed", host_id: currentHostId() }), 0],
      ["no readable owner and an old mtime", async () => "", 60 * 60_000],
      ["an earlier process that had this PID", async () => JSON.stringify({
        pid: process.pid, token: "previous-incarnation", thread_id: threadId, process_origin: performance.timeOrigin - 60_000,
      }), 0],
    ])("reclaims a stale lock with %s", async (_label, owner, ageMs) => {
      const record = await savedPlanWithForeignLock(await owner(), ageMs);
      await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
        .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
      // The stale lock, the reclaim guard and our own lock are all gone.
      expect(await readdir(join(dir, ".locks"))).toEqual([]);
    });

    it.each([
      ["a live foreign PID, however old the lock", async () => JSON.stringify({ pid: await liveProcessId(), token: "paused" }), 60 * 60_000],
      ["this live process without an incarnation record", async () => JSON.stringify({ pid: process.pid, token: "same-process" }), 60 * 60_000],
      ["a dead PID recorded on another host", async () => JSON.stringify({ pid: await deadProcessId(), token: "remote", host_id: "another-host" }), 60 * 60_000],
      ["a fresh lock without a readable owner", async () => "", 0],
    ])("never reclaims a lock held by %s", async (_label, owner, ageMs) => {
      const content = await owner();
      const record = await savedPlanWithForeignLock(content, ageMs);
      const impatient = new PlanLedger(dir, { lockWaitMs: 60 });
      await expect(impatient.updateNode(record.plan_id, "work", { status: "completed" })).rejects.toThrow("Timed out waiting");
      expect(await readFile(lockPath(record.plan_id), "utf8")).toBe(content);
      expect((await readdir(join(dir, ".locks"))).sort()).toEqual([`${record.plan_id}.lock`]);
    });

    it("never follows a symlinked lock to read a dead owner, and never touches the link target", async () => {
      const record = plan();
      await ledger.savePlan(record);
      const target = join(root, "decoy-owner.json");
      const decoy = JSON.stringify({ pid: await deadProcessId(), token: "decoy" });
      await writeFile(target, decoy);
      await symlink(target, lockPath(record.plan_id));
      const impatient = new PlanLedger(dir, { lockWaitMs: 60 });
      await expect(impatient.updateNode(record.plan_id, "work", { status: "completed" })).rejects.toThrow("Timed out waiting");
      expect((await lstat(lockPath(record.plan_id))).isSymbolicLink()).toBe(true);
      expect(await readFile(target, "utf8")).toBe(decoy);
    });

    it("never parses an oversized lock file as an owner record", async () => {
      const content = JSON.stringify({ pid: await deadProcessId(), token: "padded", padding: "x".repeat(8_192) });
      const record = await savedPlanWithForeignLock(content);
      const impatient = new PlanLedger(dir, { lockWaitMs: 60 });
      await expect(impatient.updateNode(record.plan_id, "work", { status: "completed" })).rejects.toThrow("Timed out waiting");
      expect(await readFile(lockPath(record.plan_id), "utf8")).toBe(content);
    });

    it("lets exactly one of many concurrent contenders reclaim a stale lock and never removes the winner's live lock", async () => {
      const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await deadProcessId(), token: "crashed" }));
      // Separate module instances have separate in-process queues, like separate processes: only the lock file orders them.
      const contenders = await Promise.all(Array.from({ length: 6 }, async () => {
        vi.resetModules();
        const module = await import("../../src/runtime/plan-ledger.js");
        return new module.PlanLedger(dir, { lockWaitMs: 10_000 });
      }));
      const results = await Promise.all(contenders.map((contender, index) =>
        contender.updateNode(record.plan_id, "work", { attempts: index + 1 })));
      expect(results.every((saved) => saved !== undefined)).toBe(true);
      expect(await readdir(join(dir, ".locks"))).toEqual([]);
    });

    describe("lock publication and ownership", () => {
      const LOCK = "test lock";
      const TIMED_OUT = `Timed out waiting for the ${LOCK}.`;
      const createsFile = (flags: unknown) =>
        typeof flags === "string" ? /[wax]/.test(flags) : typeof flags === "number" && (flags & constants.O_CREAT) !== 0;
      const foreignOwner = async (token: string) => JSON.stringify({ pid: await liveProcessId(), token, host_id: currentHostId() });

      async function freeLockPath(): Promise<string> {
        await mkdir(join(dir, ".locks"), { recursive: true });
        return join(dir, ".locks", "publication.lock");
      }

      /** What a reclaimer leaves behind once it judged our lock stale: its own lock file under the same name. */
      async function takeOver(path: string, owner: string): Promise<void> {
        await rm(path);
        await writeFile(path, owner, { mode: 0o600 });
      }

      it("publishes the lock atomically with its full owner record, never as an empty file created in place", async () => {
        const record = plan();
        await ledger.savePlan(record);
        const path = lockPath(record.plan_id);
        const published: string[] = [];
        fsFaults.opens = [];
        // The very first moment the lock name exists, it already holds the complete record (read without the writer's help).
        fsFaults.onLink = async (_existing, created) => { if (created === path) published.push(await readFile(path, "utf8")); };
        await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
          .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
        expect(published).toHaveLength(1);
        expect(JSON.parse(published[0])).toMatchObject({
          pid: process.pid, token: expect.any(String), host_id: currentHostId(), thread_id: threadId, process_origin: performance.timeOrigin,
        });
        // The lock name is only ever opened to read it back, never created in place; the record is written to a private file.
        expect(fsFaults.opens.filter(({ path: opened, flags }) => opened === path && createsFile(flags))).toEqual([]);
        expect(fsFaults.opens.some(({ path: opened, flags }) => opened.startsWith(`${path}.tmp.`) && createsFile(flags))).toBe(true);
        expect(await readdir(join(dir, ".locks"))).toEqual([]);
      });

      it.each([
        ["replaced by another holder's lock file", takeOver],
        ["rewritten in place with another holder's record", (path: string, owner: string) => writeFile(path, owner)],
      ])("never enters behind a lock that was %s after it was published, and never deletes it", async (_label, replace) => {
        const path = await freeLockPath();
        const replacement = await foreignOwner("reclaimer");
        const publications: string[] = [];
        let entered = false;
        await expect(withLedgerFileLock(path, 150, LOCK, async () => { entered = true; }, {
          afterPublish: async () => {
            // Only the first publication is taken over; later rounds find the reclaimer's lock in place.
            publications.push(await readFile(path, "utf8"));
            if (publications.length === 1) await replace(path, replacement);
          },
        })).rejects.toThrow(TIMED_OUT);
        expect(entered).toBe(false);
        expect(publications).toHaveLength(1);
        expect(await readFile(path, "utf8")).toBe(replacement);
        expect(await readdir(join(dir, ".locks"))).toEqual([basename(path)]);
      });

      it("never deletes a lock that replaced its own while it worked", async () => {
        const path = await freeLockPath();
        const replacement = await foreignOwner("reclaimer");
        await expect(withLedgerFileLock(path, 1_000, LOCK, async () => {
          await takeOver(path, replacement);
          return "done";
        })).resolves.toBe("done");
        expect(await readFile(path, "utf8")).toBe(replacement);
        // Control: an untouched lock is released, and the next holder gets it.
        await rm(path);
        await expect(withLedgerFileLock(path, 1_000, LOCK, async () => readdir(join(dir, ".locks")))).resolves.toEqual([basename(path)]);
        expect(await readdir(join(dir, ".locks"))).toEqual([]);
      });

      it.each(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "EPERM", "ENOSYS"])(
        "still locks exclusively where link() fails with %s, and verifies ownership there too",
        async (code) => {
          const path = await freeLockPath();
          fsFaults.linkError = code;
          // The lock is taken, excludes a second contender for as long as it is held, and is released with nothing left behind.
          await expect(withLedgerFileLock(path, 1_000, LOCK, async () => {
            expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: process.pid, host_id: currentHostId() });
            await expect(withLedgerFileLock(path, 60, LOCK, async () => "second")).rejects.toThrow(TIMED_OUT);
            return "first";
          })).resolves.toBe("first");
          expect(await readdir(join(dir, ".locks"))).toEqual([]);
          // A lock taken over before its holder entered is neither entered nor deleted.
          const replacement = await foreignOwner("reclaimer");
          let entered = false;
          let takenOver = false;
          await expect(withLedgerFileLock(path, 150, LOCK, async () => { entered = true; }, {
            afterPublish: async () => {
              if (takenOver) return;
              takenOver = true;
              await takeOver(path, replacement);
            },
          })).rejects.toThrow(TIMED_OUT);
          expect(entered).toBe(false);
          expect(await readFile(path, "utf8")).toBe(replacement);
          expect(await readdir(join(dir, ".locks"))).toEqual([basename(path)]);
        },
      );
    });

    describe("M28: stale reclaim guards are ownership-safe", () => {
      async function staleLockInstance(record: PersistedPlanRecord, token: string): Promise<PlanLockInstance> {
        const info = await lstat(lockPath(record.plan_id));
        return { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, token };
      }

      it("passes over a crashed reclaimer's guard and a legacy guard, with exactly one contender inside at a time", async () => {
        const deadOwner = await deadProcessId();
        const record = await savedPlanWithForeignLock(JSON.stringify({ pid: deadOwner, token: "crashed", host_id: currentHostId() }));
        const path = lockPath(record.plan_id);
        const instance = await staleLockInstance(record, "crashed");
        const crashedGuard = reclaimGuardPath(path, instance, 0);
        await writeFile(crashedGuard, JSON.stringify({ pid: deadOwner, token: "crashed-reclaimer", host_id: currentHostId() }), { mode: 0o600 });
        // A guard left by an older version under the fixed name is never consulted (nor deleted).
        await writeFile(`${path}.reclaim`, JSON.stringify({ pid: deadOwner, token: "legacy-reclaimer" }), { mode: 0o600 });
        const contenders = await Promise.all(Array.from({ length: 8 }, async () => {
          vi.resetModules();
          return import("../../src/runtime/plan-ledger.js");
        }));
        let inside = 0;
        let maxInside = 0;
        let entered = 0;
        await Promise.all(contenders.map((module, index) => module.withLedgerFileLock(path, 10_000, "contended lock", async () => {
          inside++;
          entered++;
          maxInside = Math.max(maxInside, inside);
          // Elapsed time is the point: holding the critical section briefly gives the other contenders a window to collide.
          await sleep(5 + index);
          inside--;
        })));
        expect(entered).toBe(8);
        expect(maxInside).toBe(1);
        expect(await readdir(join(dir, ".locks"))).toEqual([`${record.plan_id}.lock.reclaim`]);
      });

      it("never deletes a guard whose reclaimer is alive, and never reclaims under it", async () => {
        const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await deadProcessId(), token: "crashed", host_id: currentHostId() }));
        const path = lockPath(record.plan_id);
        const guard = reclaimGuardPath(path, await staleLockInstance(record, "crashed"), 0);
        const guardOwner = JSON.stringify({ pid: await liveProcessId(), token: "live-reclaimer", host_id: currentHostId() });
        await writeFile(guard, guardOwner, { mode: 0o600 });
        const impatient = new PlanLedger(dir, { lockWaitMs: 60 });
        await expect(impatient.updateNode(record.plan_id, "work", { status: "completed" })).rejects.toThrow("Timed out waiting");
        expect(await readFile(guard, "utf8")).toBe(guardOwner);
        expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ token: "crashed" });
      });

      it("keys guards by the exact lock instance, so a guard of an earlier lock never blocks a later one", async () => {
        const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await deadProcessId(), token: "crashed", host_id: currentHostId() }));
        const path = lockPath(record.plan_id);
        const instance = await staleLockInstance(record, "crashed");
        expect(reclaimGuardPath(path, { ...instance, token: "other" }, 0)).not.toBe(reclaimGuardPath(path, instance, 0));
        expect(reclaimGuardPath(path, { ...instance, ino: instance.ino + 1 }, 0)).not.toBe(reclaimGuardPath(path, instance, 0));
        expect(reclaimGuardPath(path, instance, 1)).not.toBe(reclaimGuardPath(path, instance, 0));
        // A live guard of another (long gone) instance with the same lock name changes nothing for this one.
        await writeFile(reclaimGuardPath(path, { ...instance, token: "earlier" }, 0),
          JSON.stringify({ pid: await liveProcessId(), token: "earlier-reclaimer", host_id: currentHostId() }), { mode: 0o600 });
        await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
          .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
        expect(await readdir(join(dir, ".locks"))).toHaveLength(1);
      });

      it("publishes a guard atomically with its full owner record, never as an empty file created in place", async () => {
        const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await deadProcessId(), token: "crashed", host_id: currentHostId() }));
        const path = lockPath(record.plan_id);
        const guard = reclaimGuardPath(path, await staleLockInstance(record, "crashed"), 0);
        const published: string[] = [];
        fsFaults.opens = [];
        // The very first moment the guard name exists, it already holds the complete record (read without the writer's help).
        fsFaults.onLink = async (_existing, created) => { if (created === guard) published.push(await readFile(guard, "utf8")); };
        await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
          .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
        expect(published).toHaveLength(1);
        expect(JSON.parse(published[0])).toMatchObject({ pid: process.pid, token: expect.any(String), host_id: currentHostId() });
        // The guard name is only ever opened to read it back (re-verification), never created in place.
        const creates = (flags: unknown) => typeof flags === "string" ? /[wax]/.test(flags) : typeof flags === "number" && (flags & constants.O_CREAT) !== 0;
        expect(fsFaults.opens.filter(({ path: opened, flags }) => opened === guard && creates(flags))).toEqual([]);
        expect(fsFaults.opens.some(({ path: opened, flags }) => opened.startsWith(`${guard}.tmp.`) && creates(flags))).toBe(true);
        expect(await readdir(join(dir, ".locks"))).toEqual([]);
      });

      async function staleSetup() {
        const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await deadProcessId(), token: "crashed", host_id: currentHostId() }));
        const path = lockPath(record.plan_id);
        const instance = await staleLockInstance(record, "crashed");
        return { path, instance, guard: reclaimGuardPath(path, instance, 0) };
      }

      it("unlinks the stale lock when neither its guard nor the lock changed (control)", async () => {
        const { path, instance } = await staleSetup();
        await expect(reclaimStalePlanLock(path, instance, { beforeUnlink: async () => undefined })).resolves.toBe(true);
        expect(await readdir(join(dir, ".locks"))).toEqual([]);
      });

      it("never unlinks a newer lock that replaced the stale one after it was judged stale", async () => {
        const { path, instance } = await staleSetup();
        const newer = JSON.stringify({ pid: await liveProcessId(), token: "newer-holder", host_id: currentHostId() });
        const reclaimed = await reclaimStalePlanLock(path, instance, {
          beforeUnlink: async () => {
            await rm(path);
            await writeFile(path, newer, { mode: 0o600 });
          },
        });
        expect(reclaimed).toBe(false);
        expect(await readFile(path, "utf8")).toBe(newer);
        expect(await readdir(join(dir, ".locks"))).toEqual([basename(path)]);
      });

      it("backs off without unlinking when its guard was replaced by another contender's guard", async () => {
        const { path, instance, guard } = await staleSetup();
        const takeover = JSON.stringify({ pid: await liveProcessId(), token: "contender", host_id: currentHostId() });
        const reclaimed = await reclaimStalePlanLock(path, instance, {
          beforeUnlink: async () => {
            await rm(guard);
            await writeFile(guard, takeover, { mode: 0o600 });
          },
        });
        expect(reclaimed).toBe(false);
        expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ token: "crashed" });
        // The contender's guard is not ours to remove.
        expect(await readFile(guard, "utf8")).toBe(takeover);
      });

      it.each(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "EPERM", "ENOSYS"])(
        "fails the takeover closed when link() fails with %s, never publishing a guard (empty or not) in place",
        async (code) => {
          const record = await savedPlanWithForeignLock(JSON.stringify({ pid: await deadProcessId(), token: "crashed", host_id: currentHostId() }));
          const path = lockPath(record.plan_id);
          const guard = reclaimGuardPath(path, await staleLockInstance(record, "crashed"), 0);
          fsFaults.linkError = code;
          fsFaults.opens = [];
          await expect(reclaimStalePlanLock(path, await staleLockInstance(record, "crashed")))
            .rejects.toMatchObject({ code: "RECLAIM_UNSUPPORTED", message: expect.stringContaining(code) });
          // Neither a guard nor its private temporary file is left, and the guard name was never created in place.
          expect(await readdir(join(dir, ".locks"))).toEqual([basename(path)]);
          const creates = (flags: unknown) => typeof flags === "string" ? /[wax]/.test(flags) : typeof flags === "number" && (flags & constants.O_CREAT) !== 0;
          expect(fsFaults.opens.filter(({ path: opened, flags }) => opened === guard && creates(flags))).toEqual([]);
          // The stale lock stays; a plan write behind it fails with the explicit error instead of taking it over.
          expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ token: "crashed" });
          await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" })).rejects.toMatchObject({ code: "RECLAIM_UNSUPPORTED" });
          expect(await readdir(join(dir, ".locks"))).toEqual([basename(path)]);
          // Where hard links work again, the same stale lock is reclaimed normally.
          fsFaults.linkError = undefined;
          await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
            .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
          expect(await readdir(join(dir, ".locks"))).toEqual([]);
        },
      );
    });

    describe("M9: releaseReviewRound never mistakes an unreadable plan for an absent one", () => {
      async function heldRound() {
        const record = plan();
        await ledger.savePlan(record);
        await expect(ledger.reserveReviewRound(record.plan_id, "work", "v1", 3, { jobId: "job-a" }))
          .resolves.toMatchObject({ round: 1 });
        return record;
      }
      const holdersOf = async (planId: string) => (await ledger.loadPlan(planId))?.review_rounds?.work?.holders?.v1;

      it("rejects with EACCES when the existing plan file cannot be opened, leaving the hold intact", async () => {
        const record = await heldRound();
        expect(await holdersOf(record.plan_id)).toEqual(["job-a"]);
        fsFaults.deniedFile = join(dir, `${record.plan_id}.json`);
        await expect(ledger.releaseReviewRound(record.plan_id, "work", "v1", "job-a", 3)).rejects.toMatchObject({ code: "EACCES" });
        fsFaults.deniedFile = undefined;
        // Nothing was written: the hold is still there, so a caller keeps its pending-release marker and retries.
        expect(await holdersOf(record.plan_id)).toEqual(["job-a"]);
        expect(await readdir(join(dir, ".locks"))).toEqual([]);
        await expect(ledger.releaseReviewRound(record.plan_id, "work", "v1", "job-a", 3)).resolves.toBeUndefined();
        expect(await holdersOf(record.plan_id)).toBeUndefined();
        expect((await ledger.loadPlan(record.plan_id))?.review_rounds?.work?.versions).toEqual([]);
      });

      it("rejects a plan file that is corrupt instead of treating it as absent", async () => {
        const record = await heldRound();
        const path = join(dir, `${record.plan_id}.json`);
        await writeFile(path, "{ not json", { mode: 0o600 });
        await expect(ledger.releaseReviewRound(record.plan_id, "work", "v1", "job-a", 3)).rejects.toThrow("is not valid JSON");
        expect(await readFile(path, "utf8")).toBe("{ not json");
      });

      it("is a no-op only for a plan that provably does not exist (ENOENT)", async () => {
        const record = await heldRound();
        await expect(ledger.releaseReviewRound("plan_missing_for_m9", "work", "v1", "job-a", 3)).resolves.toBeUndefined();
        expect(await readdir(dir)).not.toContain("plan_missing_for_m9.json");
        await rm(join(dir, `${record.plan_id}.json`));
        await expect(ledger.releaseReviewRound(record.plan_id, "work", "v1", "job-a", 3)).resolves.toBeUndefined();
        expect(await readdir(dir)).not.toContain(`${record.plan_id}.json`);
      });
    });

    describe("F15: crash recovery gives back the review round an interrupted job held", () => {
      const interrupted = (planId: string, jobId: string) =>
        ({ job_id: jobId, status: "failed" as const, plan_id: planId, subtask_id: "work", finished_at: new Date(NOW).toISOString() });

      it("releases the crashed job's reservation, so the next version is not refused with round_cap", async () => {
        const record = plan();
        await ledger.savePlan(record);
        await expect(ledger.reserveReviewRound(record.plan_id, "work", "v1", 1, { jobId: "job-1" }))
          .resolves.toMatchObject({ round: 1, exhausted: false, added: true, held: true });
        await ledger.updateNode(record.plan_id, "work", { latest_job_id: "job-1", job_ids: ["job-1"], status: "running" });
        // Negative control: while the crashed job still holds round 1, a new version is out of rounds.
        await expect(ledger.reserveReviewRound(record.plan_id, "work", "v2", 1, { jobId: "job-2" }))
          .resolves.toMatchObject({ exhausted: true, reason: "round_cap" });

        await expect(ledger.reconcileInterruptedJob(interrupted(record.plan_id, "job-1"))).resolves.toBe(true);
        const recovered = await ledger.loadPlan(record.plan_id);
        expect(recovered?.nodes.work.state.status).toBe("failed");
        expect(recovered?.review_rounds?.work).toEqual({ versions: [] });
        await expect(ledger.reserveReviewRound(record.plan_id, "work", "v2", 1, { jobId: "job-2" }))
          .resolves.toMatchObject({ round: 1, exhausted: false, added: true });
        // Idempotent: a repeated reconciliation changes nothing, the new hold included.
        await expect(ledger.reconcileInterruptedJob(interrupted(record.plan_id, "job-1"))).resolves.toBe(false);
        expect((await ledger.loadPlan(record.plan_id))?.review_rounds?.work).toEqual({ versions: ["v2"], holders: { v2: ["job-2"] } });
      });

      it("R2-F9: releases a crashed job's hold even after a newer attempt replaced it as the node's latest job", async () => {
        const record = plan();
        await ledger.savePlan(record);
        await ledger.reserveReviewRound(record.plan_id, "work", "v1", 1, { jobId: "job-1" });
        await ledger.updateNode(record.plan_id, "work", { latest_job_id: "job-1", job_ids: ["job-1"], status: "running" });
        await ledger.updateNode(record.plan_id, "work", { latest_job_id: "job-2", job_ids: ["job-2"], status: "running" });
        // Negative control: while the crashed job-1 still holds round 1, a new version is out of rounds.
        await expect(ledger.reserveReviewRound(record.plan_id, "work", "v2", 1, { jobId: "job-3" }))
          .resolves.toMatchObject({ exhausted: true, reason: "round_cap" });

        await expect(ledger.reconcileInterruptedJob(interrupted(record.plan_id, "job-1"))).resolves.toBe(true);
        const recovered = await ledger.loadPlan(record.plan_id);
        expect(recovered?.review_rounds?.work).toEqual({ versions: [] });
        // The node belongs to the newer attempt and is left alone.
        expect(recovered?.nodes.work.state).toMatchObject({ latest_job_id: "job-2", status: "running" });
        await expect(ledger.reserveReviewRound(record.plan_id, "work", "v2", 1, { jobId: "job-3" }))
          .resolves.toMatchObject({ round: 1, exhausted: false, added: true });
        // Idempotent: nothing more to give back.
        await expect(ledger.reconcileInterruptedJob(interrupted(record.plan_id, "job-1"))).resolves.toBe(false);
      });

      it("keeps a version another job still holds, and never releases holds of a node it does not fail", async () => {
        const record = plan();
        await ledger.savePlan(record);
        await ledger.reserveReviewRound(record.plan_id, "work", "v1", 3, { jobId: "job-1" });
        await ledger.reserveReviewRound(record.plan_id, "work", "v1", 3, { jobId: "job-peer" });
        await ledger.updateNode(record.plan_id, "work", { latest_job_id: "job-1", job_ids: ["job-1"], status: "running" });
        await expect(ledger.reconcileInterruptedJob(interrupted(record.plan_id, "job-1"))).resolves.toBe(true);
        expect((await ledger.loadPlan(record.plan_id))?.review_rounds?.work).toEqual({ versions: ["v1"], holders: { v1: ["job-peer"] } });

        // A completed node (its verdict landed) keeps every hold of its job.
        const done = plan();
        await ledger.savePlan(done);
        await ledger.reserveReviewRound(done.plan_id, "work", "v1", 3, { jobId: "job-done" });
        await ledger.updateNode(done.plan_id, "work", { latest_job_id: "job-done", job_ids: ["job-done"], status: "completed" });
        await expect(ledger.reconcileInterruptedJob(interrupted(done.plan_id, "job-done"))).resolves.toBe(false);
        expect((await ledger.loadPlan(done.plan_id))?.review_rounds?.work).toEqual({ versions: ["v1"], holders: { v1: ["job-done"] } });
      });
    });

    describe.skipIf(process.platform === "win32")("M29: a refused directory fsync fails the plan write on POSIX", () => {
      it("rejects savePlan and updateNode when opening the plans directory fails with EACCES, and releases the lock", async () => {
        const record = plan();
        await ledger.savePlan(record);
        fsFaults.deniedDirectory = dir;
        await expect(ledger.savePlan(record)).rejects.toMatchObject({ code: "EACCES" });
        await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" })).rejects.toMatchObject({ code: "EACCES" });
        expect(await readdir(join(dir, ".locks"))).toEqual([]);
        fsFaults.deniedDirectory = undefined;
        await expect(ledger.updateNode(record.plan_id, "work", { status: "completed" }))
          .resolves.toMatchObject({ nodes: { work: { state: { status: "completed" } } } });
      });

      it("syncDirectory propagates EACCES on POSIX and tolerates it only as a Windows directory limitation", async () => {
        await mkdir(dir, { recursive: true });
        fsFaults.deniedDirectory = dir;
        await expect(syncDirectory(dir, "linux")).rejects.toMatchObject({ code: "EACCES" });
        await expect(syncDirectory(dir, "darwin")).rejects.toMatchObject({ code: "EACCES" });
        await expect(syncDirectory(dir, "win32")).resolves.toBeUndefined();
        fsFaults.deniedDirectory = undefined;
        await expect(syncDirectory(dir, "linux")).resolves.toBeUndefined();
      });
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

  describe("M33: lineage exhaustion reaches reviews behind readonly intermediaries", () => {
    function intermediaryPlan() {
      const record = plan([
        { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
        { id: "digest", title: "Summarize the change", task_type: "implementation", mode: "readonly", depends_on: ["author"] },
        { id: "review", title: "Review", task_type: "review", depends_on: ["digest"], output: "verdict", prompt: "Review it." },
      ]);
      record.nodes.author.state = {
        latest_job_id: "job-author-2", status: "completed", verification_status: "passed", has_changes: true, captured_commit: "c".repeat(40),
      };
      record.nodes.digest.state = { latest_job_id: "job-digest-2", status: "completed" };
      return record;
    }
    const exhaustedAuthor = { lineageExhaustion: { tracked: ["author"], exhausted: ["author"] } };

    it("walks transitively to the write producer", () => {
      const record = intermediaryPlan();
      expect(reviewedWriteProducers(record.nodes, "review")).toEqual(["author"]);
      expect(reviewedWriteProducers(record.nodes, "author")).toEqual([]);
    });

    it("never marks the review ready nor suggests integrating the exhausted author", () => {
      const record = intermediaryPlan();
      // Control: without lineage exhaustion the review is ready.
      expect(computePlanProgress(record).ready).toEqual(["review"]);
      const progress = computePlanProgress(record, undefined, exhaustedAuthor);
      expect(progress.review_exhausted).toEqual(["author"]);
      expect(progress.ready).toEqual([]);
      expect(progress.blocked.review).toEqual([expect.stringContaining('REVIEW_EXHAUSTED: artifact "author"')]);
      expect(progress.next_actions).toEqual([]);
      // A lineage that tracks the author without exhausting it leaves the review ready.
      expect(computePlanProgress(record, undefined, { lineageExhaustion: { tracked: ["author"], exhausted: [] } }).ready).toEqual(["review"]);
    });

    it("never proposes re-running a stale review of the exhausted author", () => {
      const record = intermediaryPlan();
      record.nodes.review.state = {
        latest_job_id: "job-review-1", status: "completed", contract: "valid", verdict_decision: "approve",
        reviewed_upstream: { digest: { job_id: "job-digest-1" } },
      };
      expect(computePlanProgress(record).next_actions.map(({ tool, args }) => [tool, args.subtask_id])).toContainEqual(["orch_run", "review"]);
      const progress = computePlanProgress(record, undefined, exhaustedAuthor);
      expect(progress.stale_reviews).toEqual(["review"]);
      expect(progress.next_actions).toEqual([]);
    });

    it.each([
      ["a new attempt", { latest_job_id: "job-author-2" }, "earlier attempt of author"],
      ["a new captured commit of the same job", { latest_job_id: "job-author-1", captured_commit: "d".repeat(40) }, "earlier artifact of author"],
    ])("sees %s of a transitive producer recorded in reviewed_upstream behind an unchanged intermediary", (_label, authorPatch, reason) => {
      const record = intermediaryPlan();
      record.nodes.review.state = {
        latest_job_id: "job-review-1", status: "completed", contract: "valid", verdict_decision: "approve",
        reviewed_upstream: {
          digest: { job_id: "job-digest-2" }, author: { job_id: "job-author-1", result_commit: "c".repeat(40) },
        },
      };
      // Control: the review saw exactly the current author and intermediary.
      record.nodes.author.state = { ...record.nodes.author.state, latest_job_id: "job-author-1" };
      expect(computePlanProgress(record).stale_reviews).toEqual([]);
      record.nodes.author.state = { ...record.nodes.author.state, ...authorPatch };
      const progress = computePlanProgress(record);
      expect(progress.stale_reviews).toEqual(["review"]);
      expect(progress.next_actions).toEqual([{
        tool: "orch_run", args: { plan_id: record.plan_id, subtask_id: "review", async: true, prompt: "Review it." },
        reason: expect.stringContaining("run it again"),
      }]);
      // The stale reason names the transitive producer, not the unchanged intermediary.
      const gated = plan([
        { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
        { id: "digest", title: "Summarize the change", task_type: "implementation", mode: "readonly", depends_on: ["author"] },
        { id: "review", title: "Review", task_type: "review", depends_on: ["digest"], output: "verdict", prompt: "Review it." },
        { id: "next", title: "Next", task_type: "implementation", depends_on: ["review"] },
      ]);
      for (const id of ["author", "digest", "review"]) gated.nodes[id].state = record.nodes[id].state;
      expect(computePlanProgress(gated).blocked.next).toEqual([expect.stringContaining(reason)]);
      // Exhaustion of that producer still turns the rerun into an escalation.
      expect(computePlanProgress(record, undefined, exhaustedAuthor).next_actions).toEqual([]);
    });

    it("walks a 65-hop readonly intermediary chain to block the review when the upstream author is exhausted", () => {
      const items: Parameters<typeof plan>[0] = [
        { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
      ];
      let prev = "author";
      for (let i = 1; i <= 65; i++) {
        const id = `r${i}`;
        items.push({ id, title: `Step ${i}`, task_type: "implementation", mode: "readonly", depends_on: [prev] });
        prev = id;
      }
      items.push({ id: "review", title: "Review", task_type: "review", depends_on: [prev], output: "verdict", prompt: "Review it." });
      const record = plan(items);
      record.nodes.author.state = {
        latest_job_id: "job-author-1", status: "completed", verification_status: "passed", has_changes: true, captured_commit: "c".repeat(40),
      };
      for (let i = 1; i <= 65; i++) {
        record.nodes[`r${i}`].state = { latest_job_id: `job-r${i}`, status: "completed" };
      }
      expect(reviewedWriteProducers(record.nodes, "review")).toEqual(["author"]);
      const progress = computePlanProgress(record, undefined, exhaustedAuthor);
      expect(progress.ready).toEqual([]);
      expect(progress.next_actions).toEqual([]);
      expect(progress.review_exhausted).toContain("author");
    });

    it("detects plan-cap exhaustion behind a 65-hop readonly intermediary chain even without LineageLedger exhaustion data", () => {
      const items: Parameters<typeof plan>[0] = [
        { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
      ];
      let prev = "author";
      for (let i = 1; i <= 65; i++) {
        const id = `r${i}`;
        items.push({ id, title: `Step ${i}`, task_type: "implementation", mode: "readonly", depends_on: [prev] });
        prev = id;
      }
      items.push({ id: "review", title: "Review", task_type: "review", depends_on: [prev], output: "verdict", prompt: "Review it." });
      const record = plan(items);
      record.nodes.author.state = {
        latest_job_id: "job-author-3", status: "completed", verification_status: "passed", has_changes: true, captured_commit: "c".repeat(40),
      };
      for (let i = 1; i <= 65; i++) {
        record.nodes[`r${i}`].state = { latest_job_id: `job-r${i}`, status: "completed" };
      }
      record.nodes.review.state = {
        latest_job_id: "job-review-3", status: "completed", contract: "valid", verdict_decision: "request_changes",
        reviewed_upstream: { author: { job_id: "job-author-3", result_commit: "c".repeat(40) } },
      };
      record.review_rounds = { author: { versions: ["job-author-1|a|", "job-author-2|b|", `job-author-3|${"c".repeat(40)}|`] } };
      // Author reruns -> review goes stale at the 3-round plan cap (no LineageLedger options passed).
      record.nodes.author.state = {
        latest_job_id: "job-author-4", status: "completed", verification_status: "passed", has_changes: true, captured_commit: "d".repeat(40),
      };
      const progress = computePlanProgress(record);
      expect(progress.stale_reviews).toEqual(["review"]);
      expect(progress.review_exhausted).toEqual(["author"]);
      expect(progress.ready).toEqual([]);
      expect(progress.next_actions).toEqual([]);
    });
  });

  describe("M33: the coherence review is blocked only by its own lineage's exhaustion", () => {
    function coherencePlan() {
      const record = plan([
        { id: "api", title: "Build the API", task_type: "implementation", mode: "write", isolation: "worktree" },
        { id: "ui", title: "Build the UI", task_type: "implementation", mode: "write", isolation: "worktree" },
        { id: "api-review", title: "Review the API", task_type: "review", depends_on: ["api"], output: "verdict", prompt: "Review the API." },
        { id: "coherence", title: "Cross-deliverable coherence review", task_type: "second_opinion", mode: "readonly",
          depends_on: ["api", "ui"], output: "verdict", prompt: "Check coherence." },
      ]);
      for (const id of ["api", "ui"]) {
        record.nodes[id].state = {
          latest_job_id: `job-${id}`, status: "completed", verification_status: "passed", has_changes: true, captured_commit: "c".repeat(40),
        };
      }
      return record;
    }

    it("stays ready when one deliverable's lineage is exhausted, while that deliverable's own review is blocked", () => {
      const record = coherencePlan();
      const progress = computePlanProgress(record, undefined, { lineageExhaustion: { tracked: ["api"], exhausted: ["api"] } });
      expect(progress.review_exhausted).toEqual(["api"]);
      expect(progress.ready).toEqual(["coherence"]);
      expect(progress.blocked["api-review"]).toEqual([expect.stringContaining('REVIEW_EXHAUSTED: artifact "api"')]);
      expect(progress.blocked).not.toHaveProperty("coherence");
      expect(progress.next_actions.map(({ args }) => args.subtask_id)).toEqual(["coherence"]);
    });

    it("is blocked once its own coherence lineage is exhausted", () => {
      const record = coherencePlan();
      const progress = computePlanProgress(record, undefined, { lineageExhaustion: { tracked: ["coherence"], exhausted: ["coherence"] } });
      expect(progress.ready).toEqual(["api-review"]);
      expect(progress.blocked.coherence).toEqual([expect.stringContaining('REVIEW_EXHAUSTED: artifact "coherence"')]);
    });

    it("re-runs a stale coherence review after a deliverable changed even while another deliverable is exhausted", () => {
      const record = coherencePlan();
      record.nodes.coherence.state = {
        latest_job_id: "job-coherence-1", status: "completed", contract: "valid", verdict_decision: "approve",
        reviewed_upstream: { api: { job_id: "job-api" }, ui: { job_id: "job-ui-0" } },
      };
      const progress = computePlanProgress(record, undefined, { lineageExhaustion: { tracked: ["api"], exhausted: ["api"] } });
      expect(progress.stale_reviews).toEqual(["coherence"]);
      expect(progress.next_actions.map(({ args }) => args.subtask_id)).toContain("coherence");
      const own = computePlanProgress(record, undefined, { lineageExhaustion: { tracked: ["coherence"], exhausted: ["coherence"] } });
      expect(own.next_actions.map(({ args }) => args.subtask_id)).not.toContain("coherence");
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
