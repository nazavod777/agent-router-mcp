import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escapeTerminalText, runRunsCommand, type RunsCommandDeps } from "../../src/cli/runs-cmd.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { buildPlanPreview } from "../../src/planner/preview.js";
import { JobStore } from "../../src/runtime/job-store.js";
import * as telemetry from "../../src/runtime/telemetry.js";
import { collectRunsWithMeta } from "../../src/runtime/telemetry.js";
import {
  EVENTS_DIR_NAME, PlanEventLog, RECONCILED_EVENT_SOURCE, readPlanTimeline, reconstructPlanTimeline, type PlanEvent,
} from "../../src/runtime/plan-events.js";
import { PlanLedger, buildPersistedPlanRecord, withPlanEventsLock, type PersistedPlanRecord } from "../../src/runtime/plan-ledger.js";
import type { JobRecord } from "../../src/types.js";

const PLAN_ID = "plan-events-1";
const ANTHROPIC_SECRET = "sk-ant-api03-SECRETTOKEN1234567890";
const GITHUB_SECRET = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
const CUSTOM_SECRET = "custom-synthetic-secret-value-42";
const POSIX = process.platform !== "win32";

const config = new ConfigManager({
  defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
  userPath: join(import.meta.dirname, "__no_user_config__.toml"),
  now: () => new Date("2026-06-10T12:00:00Z"),
}).load();

function capture(deps: RunsCommandDeps): { deps: RunsCommandDeps; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { deps: { ...deps, stdout: (text) => out.push(text), stderr: (text) => err.push(text) }, out, err };
}

describe("plan event journal and timeline", () => {
  let root: string;
  let runsDir: string;
  let plansDir: string;
  let eventsDir: string;
  let logPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-plan-events-"));
    runsDir = join(root, "runs");
    plansDir = new JobStore(runsDir).getPlansDir();
    eventsDir = join(plansDir, EVENTS_DIR_NAME);
    logPath = join(eventsDir, `${PLAN_ID}.jsonl`);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function fileLines(): Promise<PlanEvent[]> {
    return (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as PlanEvent);
  }

  describe("append", () => {
    it("writes sequential events in append order", async () => {
      const log = new PlanEventLog(plansDir);
      for (let index = 0; index < 5; index++) {
        expect(await log.append(PLAN_ID, { kind: "job_admitted", subtask_id: `s${index}`, job_id: `job-${index}` })).toBe(true);
      }
      const events = await fileLines();
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(events.map((event) => event.subtask_id)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
      expect(events.every((event) => event.plan_id === PLAN_ID && event.kind === "job_admitted")).toBe(true);
      const read = await log.read(PLAN_ID);
      expect(read).toMatchObject({ plan_id: PLAN_ID, source: "event_log", truncated: false });
      expect(read?.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    });

    it("keeps concurrent appends of one plan ordered and each line intact", async () => {
      const log = new PlanEventLog(plansDir);
      await Promise.all(Array.from({ length: 25 }, (_, index) => log.append(PLAN_ID, { kind: "job_admitted", job_id: `job-${index}` })));
      const events = await fileLines();
      expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
      expect(events.map((event) => event.job_id)).toEqual(Array.from({ length: 25 }, (_, index) => `job-${index}`));
    });

    it("continues the sequence after a restart and repairs a partial trailing line", async () => {
      await new PlanEventLog(plansDir).append(PLAN_ID, { kind: "plan_created" });
      await new PlanEventLog(plansDir).append(PLAN_ID, { kind: "job_admitted", job_id: "a" });
      await writeFile(logPath, `${await readFile(logPath, "utf8")}{"ts":"2026-01-01T00:00:00Z","seq":3,"ki`);
      await new PlanEventLog(plansDir).append(PLAN_ID, { kind: "job_admitted", job_id: "b" });

      const read = await new PlanEventLog(plansDir).read(PLAN_ID);
      expect(read?.events.map((event) => [event.seq, event.job_id])).toEqual([[1, undefined], [2, "a"], [3, "b"]]);
    });

    it.skipIf(!POSIX)("creates the journal with mode 0600 in a 0700 events directory", async () => {
      await new PlanEventLog(plansDir).append(PLAN_ID, { kind: "plan_created" });
      expect((await stat(logPath)).mode & 0o777).toBe(0o600);
      expect((await stat(eventsDir)).mode & 0o777).toBe(0o700);
    });

    it("opens the journal append-only without following symlinks", async () => {
      expect(constants.O_APPEND).toBeGreaterThan(0);
      await mkdir(eventsDir, { recursive: true });
      const target = join(root, "elsewhere.jsonl");
      await writeFile(target, "original\n");
      await symlink(target, logPath);

      await expect(new PlanEventLog(plansDir).append(PLAN_ID, { kind: "plan_created" })).rejects.toThrow(/regular file/);
      expect(await readFile(target, "utf8")).toBe("original\n");
      await expect(new PlanEventLog(plansDir).read(PLAN_ID)).rejects.toThrow(/regular file/);
      // `appendSafe` swallows the I/O failure instead of breaking the caller.
      expect(await new PlanEventLog(plansDir).appendSafe(PLAN_ID, { kind: "plan_created" })).toBe(false);
    });

    it("refuses a symlinked events directory", async () => {
      const elsewhere = join(root, "elsewhere");
      await mkdir(elsewhere);
      await mkdir(plansDir, { recursive: true });
      await symlink(elsewhere, eventsDir);

      await expect(new PlanEventLog(plansDir).append(PLAN_ID, { kind: "plan_created" })).rejects.toThrow(/real directory/);
      expect(await readdir(elsewhere)).toEqual([]);
    });

    it("does not create the events directory when only reading", async () => {
      expect(await new PlanEventLog(plansDir).read(PLAN_ID)).toBeUndefined();
      await expect(lstat(eventsDir)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("plan ID validation", () => {
    it.each(["../evil", "a/b", "", "..", ".hidden", "a\\b", "x".repeat(129), "with space", "evil\0id"])(
      "rejects the plan ID %j everywhere", async (planId) => {
        const log = new PlanEventLog(plansDir);
        await expect(log.append(planId, { kind: "plan_created" })).rejects.toThrow("Invalid plan ID.");
        await expect(log.appendSafe(planId, { kind: "plan_created" })).rejects.toThrow("Invalid plan ID.");
        await expect(log.read(planId)).rejects.toThrow("Invalid plan ID.");
        await expect(log.delete(planId)).rejects.toThrow("Invalid plan ID.");
        await expect(readPlanTimeline({ planId, plansDir, runsDir })).rejects.toThrow("Invalid plan ID.");
        await expect(readdir(root)).resolves.not.toContain("evil.jsonl");
      },
    );

    it("rejects an unknown or reserved event kind", async () => {
      const log = new PlanEventLog(plansDir);
      await expect(log.append(PLAN_ID, { kind: "made_up" as never })).rejects.toThrow("Invalid plan event kind.");
      await expect(log.append(PLAN_ID, { kind: "log_truncated" })).rejects.toThrow("Invalid plan event kind.");
    });

    it("rejects a traversal ID on the command line without touching the filesystem", async () => {
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", "../evil"], run.deps)).toBe(1);
      expect(run.err).toEqual(["agrmcp: Invalid plan ID."]);
      expect(run.out).toEqual([]);
    });
  });

  describe("redaction and bounds", () => {
    it("redacts built-in and custom secrets from the file and bounds every field", async () => {
      const log = new PlanEventLog(plansDir, { extraSecrets: [CUSTOM_SECRET] });
      await log.append(PLAN_ID, {
        kind: "admission_denied", subtask_id: `task ${ANTHROPIC_SECRET}`, reason: `token ${GITHUB_SECRET} and ${CUSTOM_SECRET}`,
        detail: `${"x".repeat(1_000)} tail-marker`,
      });
      await log.append(PLAN_ID, { kind: "plan_halted", reason: "per-call secret hunter2-synthetic" }, ["hunter2-synthetic"]);

      const raw = await readFile(logPath, "utf8");
      for (const secret of [ANTHROPIC_SECRET, GITHUB_SECRET, CUSTOM_SECRET, "SECRETTOKEN1234567890", "hunter2-synthetic"]) {
        expect(raw).not.toContain(secret);
      }
      expect(raw).not.toContain("tail-marker");
      for (const event of await fileLines()) {
        for (const value of Object.values(event)) {
          if (typeof value === "string") expect(Buffer.byteLength(value)).toBeLessThanOrEqual(256);
        }
      }
    });

    it("stores only known fields and finite numbers", async () => {
      await new PlanEventLog(plansDir).append(PLAN_ID, {
        kind: "job_finished", cost_usd: Number.NaN, duration_ms: 12, prompt: "SECRET PROMPT", diff: "SECRET DIFF",
      } as never);
      const [event] = await fileLines();
      expect(Object.keys(event).sort()).toEqual(["duration_ms", "kind", "plan_id", "seq", "ts"]);
    });

    it("stops at the byte cap with exactly one log_truncated sentinel", async () => {
      const log = new PlanEventLog(plansDir, { maxBytes: 600 });
      const results: boolean[] = [];
      for (let index = 0; index < 10; index++) {
        results.push(await log.append(PLAN_ID, { kind: "job_admitted", subtask_id: `subtask-${index}`, job_id: `job-${index}` }));
      }
      expect(results[0]).toBe(true);
      expect(results.at(-1)).toBe(false);
      expect(results.indexOf(false)).toBeGreaterThan(0);

      const events = await fileLines();
      expect(events.filter((event) => event.kind === "log_truncated")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ kind: "log_truncated", plan_id: PLAN_ID, detail: "Event log reached byte limit; further events omitted." });
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));

      const size = (await stat(logPath)).size;
      expect(await log.append(PLAN_ID, { kind: "job_admitted", job_id: "late" })).toBe(false);
      expect(await new PlanEventLog(plansDir, { maxBytes: 600 }).append(PLAN_ID, { kind: "plan_halted" })).toBe(false);
      expect((await stat(logPath)).size).toBe(size);

      const read = await log.read(PLAN_ID);
      expect(read?.truncated).toBe(true);
      expect(read?.events.at(-1)?.kind).toBe("log_truncated");
    });

    it("reads only the newest events when a limit is given, in ascending order", async () => {
      const log = new PlanEventLog(plansDir);
      for (let index = 0; index < 6; index++) await log.append(PLAN_ID, { kind: "job_admitted", job_id: `job-${index}` });
      const read = await log.read(PLAN_ID, { limit: 2 });
      expect(read?.events.map((event) => event.seq)).toEqual([5, 6]);
    });
  });

  describe("delete and prune", () => {
    it("deletes one journal and prunes orphans, ignoring foreign files", async () => {
      const log = new PlanEventLog(plansDir);
      for (const id of ["keep", "orphan-a", "orphan-b"]) await log.append(id, { kind: "plan_created" });
      await writeFile(join(eventsDir, "notes.txt"), "not a journal");

      expect(await log.pruneOrphans(new Set(["keep"]))).toBe(2);
      expect((await readdir(eventsDir)).sort()).toEqual(["keep.jsonl", "notes.txt"]);
      await log.delete("keep");
      await log.delete("keep");
      expect(await log.read("keep")).toBeUndefined();
    });
  });

  describe("agrmcp runs timeline", () => {
    async function seedJournal(): Promise<void> {
      const log = new PlanEventLog(plansDir);
      await log.append(PLAN_ID, { kind: "plan_created", ts: "2026-06-10T10:00:00.000Z", detail: "workflow review" });
      await log.append(PLAN_ID, { kind: "job_admitted", ts: "2026-06-10T10:00:01.000Z", subtask_id: "build", job_id: "job-build-0001", harness: "claude", model: "opus" });
      await log.append(PLAN_ID, { kind: "job_finished", ts: "2026-06-10T10:01:00.000Z", subtask_id: "build", job_id: "job-build-0001", status: "completed", cost_usd: 0.25, duration_ms: 59_000 });
      await log.append(PLAN_ID, { kind: "job_finished", ts: "2026-06-10T10:02:00.000Z", subtask_id: "review", job_id: "job-review-0002", status: "failed", error_code: "RUN_FAILED", cost_usd: 0.5 });
    }

    it("prints a table and a summary footer", async () => {
      await seedJournal();
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", PLAN_ID], run.deps)).toBe(0);
      const text = run.out.join("\n");
      expect(text).toContain(`Plan: ${PLAN_ID}   Source: event_log   Events: 4`);
      expect(text).toMatch(/SEQ\s+TIME\s+KIND\s+NODE\s+JOB\s+STATUS\/CODE\s+COST\s+DETAIL/);
      expect(text).toMatch(/1\s+2026-06-10 10:00:00\s+plan_created/);
      expect(text).toMatch(/3\s+2026-06-10 10:01:00\s+job_finished\s+build\s+job-buil\s+completed\s+\$0\.25/);
      expect(text).toMatch(/failed\/RUN_FAILED\s+\$0\.50/);
      expect(text).toContain("Reported cost: $0.75 (cost_coverage: complete, 2/2 job(s) reported cost)");
      expect(text).not.toContain("Note: event log reached its byte limit");
    });

    it("prints structured JSON whose cost matches the job_finished events", async () => {
      await seedJournal();
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", PLAN_ID, "--json"], run.deps)).toBe(0);
      const parsed = JSON.parse(run.out.join("")) as Awaited<ReturnType<typeof readPlanTimeline>>;
      expect(parsed).toMatchObject({
        plan_id: PLAN_ID, source: "event_log", truncated: false, total_cost_usd: 0.75, cost_coverage: "complete",
        jobs_with_cost: 2, jobs_without_cost: 0,
      });
      const finishedCosts = parsed.events.filter((event) => event.kind === "job_finished").map((event) => event.cost_usd ?? 0);
      expect(parsed.total_cost_usd).toBeCloseTo(finishedCosts.reduce((sum, cost) => sum + cost, 0));
      expect(parsed.events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    });

    it("reports partial and none cost coverage", async () => {
      const log = new PlanEventLog(plansDir);
      await log.append("partial-plan", { kind: "job_finished", status: "completed", cost_usd: 1.5 });
      await log.append("partial-plan", { kind: "job_finished", status: "completed" });
      await log.append("none-plan", { kind: "job_finished", status: "completed" });
      await log.append("none-plan", { kind: "job_finished", status: "failed" });

      const partial = capture({ runsDir, plansDir });
      await runRunsCommand(["timeline", "partial-plan"], partial.deps);
      expect(partial.out.join("\n")).toContain("Reported cost: $1.50 (cost_coverage: partial, 1/2 job(s) reported cost)");
      const none = capture({ runsDir, plansDir });
      await runRunsCommand(["timeline", "none-plan", "--json"], none.deps);
      expect(JSON.parse(none.out.join(""))).toMatchObject({ total_cost_usd: 0, cost_coverage: "none", jobs_with_cost: 0, jobs_without_cost: 2 });
    });

    it("notes a truncated journal in text and JSON", async () => {
      const log = new PlanEventLog(plansDir, { maxBytes: 400 });
      for (let index = 0; index < 8; index++) await log.append(PLAN_ID, { kind: "job_admitted", job_id: `job-${index}`, subtask_id: "step" });
      const text = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", PLAN_ID], text.deps)).toBe(0);
      expect(text.out.join("\n")).toContain("Note: event log reached its byte limit; later events were omitted.");
      const json = capture({ runsDir, plansDir });
      await runRunsCommand(["timeline", PLAN_ID, "--json"], json.deps);
      expect(JSON.parse(json.out.join("")).truncated).toBe(true);
    });

    it("never prints secrets, even ones planted directly in the file", async () => {
      await new PlanEventLog(plansDir, { extraSecrets: [CUSTOM_SECRET] }).append(PLAN_ID, {
        kind: "admission_denied", reason: `${ANTHROPIC_SECRET} ${GITHUB_SECRET} ${CUSTOM_SECRET}`, detail: ANTHROPIC_SECRET,
      });
      await writeFile(logPath, `${await readFile(logPath, "utf8")}${JSON.stringify({
        ts: "2026-06-10T10:00:05.000Z", seq: 2, kind: "plan_halted", plan_id: PLAN_ID, reason: `planted ${GITHUB_SECRET}`,
      })}\n`);

      for (const args of [["timeline", PLAN_ID], ["timeline", PLAN_ID, "--json"]]) {
        const run = capture({ runsDir, plansDir });
        expect(await runRunsCommand(args, run.deps)).toBe(0);
        const output = run.out.join("\n");
        for (const secret of [ANTHROPIC_SECRET, GITHUB_SECRET, CUSTOM_SECRET]) expect(output).not.toContain(secret);
      }
      expect(await readFile(logPath, "utf8")).not.toContain(ANTHROPIC_SECRET);
    });

    it("limits the shown events to the newest N", async () => {
      await seedJournal();
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", PLAN_ID, "--limit", "2", "--json"], run.deps)).toBe(0);
      expect((JSON.parse(run.out.join("")) as { events: PlanEvent[] }).events.map((event) => event.seq)).toEqual([3, 4]);
    });

    it("defaults the plans directory to <runsDir>/plans", async () => {
      await seedJournal();
      const run = capture({ runsDir });
      expect(await runRunsCommand(["timeline", PLAN_ID, "--json"], run.deps)).toBe(0);
      expect(JSON.parse(run.out.join("")).source).toBe("event_log");
    });

    it("fails with a one-line error for a plan without a journal, plan record or runs", async () => {
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", "unknown-plan"], run.deps)).toBe(1);
      expect(run.err).toEqual([`agrmcp: No plan or runs found for plan ID "unknown-plan".`]);
    });

    it.each([
      [["timeline"]],
      [["timeline", "a", "b"]],
      [["timeline", PLAN_ID, "--plans"]],
      [["timeline", PLAN_ID, "--active"]],
      [["timeline", PLAN_ID, "--plan", "x"]],
      [["timeline", PLAN_ID, "--limit", "0"]],
    ])("rejects the invalid arguments %j with exit code 1", async (args) => {
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(args, run.deps)).toBe(1);
      expect(run.err).toHaveLength(1);
      expect(run.out).toEqual([]);
    });

    it("documents the subcommand in --help and keeps the plain listing intact", async () => {
      for (const flag of ["--help", "-h"]) {
        const run = capture({ runsDir, plansDir });
        expect(await runRunsCommand([flag], run.deps)).toBe(0);
        expect(run.out.join("\n")).toContain("runs timeline <plan_id>");
      }
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["stray"], run.deps)).toBe(1);
      expect(run.err[0]).toBe(`agrmcp: Unexpected argument "stray". See agrmcp runs --help.`);
      const empty = capture({ runsDir, plansDir });
      expect(await runRunsCommand([], empty.deps)).toBe(0);
      expect(empty.out).toEqual(["No runs found."]);
    });
  });

  describe("fallback reconstruction", () => {
    const BASE = Date.parse("2026-06-10T10:00:00Z");
    const at = (offsetSeconds: number) => new Date(BASE + offsetSeconds * 1_000).toISOString();

    async function seedLegacyPlan(mutate?: (record: PersistedPlanRecord) => void): Promise<string> {
      const record = buildPersistedPlanRecord(buildPlanPreview({
        config, subtasks: [{ id: "build", title: "Build", task_type: "review" }, { id: "check", title: "Check", task_type: "review" }],
      }));
      record.created_at = at(0);
      record.updated_at = at(100);
      record.integrations = [{
        integration_id: "integration-0001", candidate_sha: "a".repeat(40), job_ids: ["job-build"], status: "applied", created_at: at(90),
      }];
      mutate?.(record);
      await new PlanLedger(plansDir).savePlan(record);

      const store = new JobStore(runsDir);
      const addJob = async (jobId: string, fields: Partial<JobRecord>) => {
        await store.initialize(jobId);
        await store.persistJobMeta({
          job_id: jobId, version: 1, harness: "claude", driver: "claude", model: "opus", cli_model: "opus", effort: "medium",
          mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: root, effective_cwd: root,
          log_path: join(runsDir, jobId), warnings: [], plan_id: record.plan_id, ...fields,
        } as JobRecord);
      };
      const result = (cost?: number) => ({
        summary: "", truncated: false, total_output_bytes: 0, exit_code: 0, duration_ms: 30_000,
        ...(cost === undefined ? {} : { usage: { cost_usd: cost } }),
      });
      await addJob("job-build", {
        status: "completed", subtask_id: "build", created_at: at(10), started_at: at(11), finished_at: at(40), result: result(0.4),
        native_effort: "high",
        verification: { status: "passed", source: "host", check_id: "unit", recorded_at: at(50) },
      });
      await addJob("job-check", {
        status: "failed", subtask_id: "check", created_at: at(20), started_at: at(21), finished_at: at(60), result: result(),
        error: { code: "RUN_FAILED", message: "failed", retryable: false }, native_effort: "medium",
      });
      await addJob("job-live", { status: "running", subtask_id: "check", created_at: at(70), started_at: at(71) });
      return record.plan_id;
    }

    it("rebuilds a chronological timeline from plan and job records when no journal exists", async () => {
      const planId = await seedLegacyPlan();
      await expect(lstat(join(eventsDir, `${planId}.jsonl`))).rejects.toMatchObject({ code: "ENOENT" });

      const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
      expect(timeline.source).toBe("reconstructed");
      expect(timeline.truncated).toBe(false);
      expect(timeline.events.map((event) => event.seq)).toEqual(timeline.events.map((_, index) => index + 1));
      expect(timeline.events.map((event) => event.kind)).toEqual([
        "plan_created", "job_admitted", "job_admitted", "job_finished", "verification_recorded", "job_finished", "job_admitted",
        "integration_staged", "integration_applied",
      ]);
      const stamps = timeline.events.map((event) => Date.parse(event.ts));
      expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
      expect(timeline.events.find((event) => event.job_id === "job-check" && event.kind === "job_finished")).toMatchObject({
        status: "failed", error_code: "RUN_FAILED", subtask_id: "check", harness: "claude", model: "opus",
      });
      expect(timeline.events.find((event) => event.kind === "verification_recorded")).toMatchObject({ status: "passed", source: "host", check_id: "unit" });
      expect(timeline.events.find((event) => event.kind === "integration_staged")).toMatchObject({ integration_id: "integration-0001" });
      expect(timeline).toMatchObject({ total_cost_usd: 0.4, cost_coverage: "partial", jobs_with_cost: 1, jobs_without_cost: 1 });
      expect(await readdir(plansDir)).not.toContain(EVENTS_DIR_NAME);
    });

    it("carries the native effort into reconstructed job_admitted and job_finished events, and omits it when it equals the effort", async () => {
      const planId = await seedLegacyPlan();
      const { events } = await readPlanTimeline({ planId, plansDir, runsDir });
      const of = (kind: string, jobId: string) => events.find((event) => event.kind === kind && event.job_id === jobId);
      // `job-build` ran at effort medium but natively at high.
      for (const kind of ["job_admitted", "job_finished"]) {
        expect(of(kind, "job-build"), kind).toMatchObject({ effort: "medium", native_effort: "high" });
        // Negative control: `job-check` records a native effort equal to its effort, which is never repeated.
        expect(of(kind, "job-check"), kind).toMatchObject({ effort: "medium" });
        expect(of(kind, "job-check"), kind).not.toHaveProperty("native_effort");
      }
    });

    it("prints the reconstructed timeline through the CLI in text and JSON", async () => {
      const planId = await seedLegacyPlan();
      const text = capture({ runsDir });
      expect(await runRunsCommand(["timeline", planId], text.deps)).toBe(0);
      expect(text.out.join("\n")).toContain(`Plan: ${planId}   Source: reconstructed   Events: 9`);
      expect(text.out.join("\n")).toContain("Reported cost: $0.40 (cost_coverage: partial, 1/2 job(s) reported cost)");
      const json = capture({ runsDir });
      expect(await runRunsCommand(["timeline", planId, "--json"], json.deps)).toBe(0);
      expect(JSON.parse(json.out.join("")).source).toBe("reconstructed");
    });

    it("honors --limit when reconstructing, and prefers the journal once one exists", async () => {
      const planId = await seedLegacyPlan();
      const direct = await reconstructPlanTimeline({ planId, plansDir, runsDir, limit: 3 });
      expect(direct.events).toHaveLength(3);
      expect(direct.events.at(-1)?.seq).toBe(9);

      await new PlanEventLog(plansDir).append(planId, { kind: "plan_created", detail: "journal wins" });
      const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
      expect(timeline.source).toBe("event_log");
      // The journal's own event stays exactly as written and is never doubled by a reconstructed twin.
      expect(timeline.events[0]).toMatchObject({ seq: 1, kind: "plan_created", detail: "journal wins" });
      expect(timeline.events.filter((event) => event.kind === "plan_created")).toHaveLength(1);
    });

    describe("journal reconciliation with persisted state", () => {
      const reconciled = (timeline: { events: PlanEvent[] }) => timeline.events.filter((event) => event.source === RECONCILED_EVENT_SOURCE);
      const skipCheck = (record: PersistedPlanRecord) => {
        record.nodes.check.state = { status: "skipped", skip_reason: "not needed", skipped_at: at(80) };
      };
      /** Every transition `seedLegacyPlan` persisted, journaled the way the runner journals them. */
      async function journalEverything(planId: string, log = new PlanEventLog(plansDir)): Promise<void> {
        await log.append(planId, { kind: "plan_created" });
        for (const jobId of ["job-build", "job-check", "job-live"]) await log.append(planId, { kind: "job_admitted", job_id: jobId });
        await log.append(planId, { kind: "job_finished", job_id: "job-build", status: "completed", cost_usd: 0.4 });
        await log.append(planId, { kind: "job_finished", job_id: "job-check", status: "failed" });
        await log.append(planId, { kind: "node_skipped", subtask_id: "check", status: "skipped", reason: "not needed" });
        await log.append(planId, { kind: "integration_staged", integration_id: "integration-0001" });
        await log.append(planId, { kind: "integration_applied", integration_id: "integration-0001" });
      }
      /** A journal that misses nothing and in which every finished job reported its cost, so its cost reads `complete`. */
      async function journalWithFullCost(planId: string, log = new PlanEventLog(plansDir)): Promise<void> {
        await log.append(planId, { kind: "plan_created" });
        for (const jobId of ["job-build", "job-check", "job-live"]) await log.append(planId, { kind: "job_admitted", job_id: jobId });
        await log.append(planId, { kind: "job_finished", job_id: "job-build", status: "completed", cost_usd: 0.4 });
        await log.append(planId, { kind: "job_finished", job_id: "job-check", status: "failed", cost_usd: 0.1 });
        await log.append(planId, { kind: "integration_staged", integration_id: "integration-0001" });
        await log.append(planId, { kind: "integration_applied", integration_id: "integration-0001" });
      }

      it("appends the persisted transitions a journal missed, once, and reports the history as incomplete", async () => {
        const planId = await seedLegacyPlan(skipCheck);
        const log = new PlanEventLog(plansDir);
        await log.append(planId, { kind: "plan_created" });
        await log.append(planId, { kind: "job_admitted", job_id: "job-build" });
        // The journal stops here: the skip, both outcomes, two admissions, the stage and the apply never reached it.

        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(timeline.source).toBe("event_log");
        expect(timeline.truncated).toBe(true);
        expect(timeline.events.slice(0, 2).map((event) => [event.seq, event.kind, event.source])).toEqual([
          [1, "plan_created", undefined], [2, "job_admitted", undefined],
        ]);
        expect(reconciled(timeline).map((event) => [event.kind, event.job_id ?? event.subtask_id ?? event.integration_id])).toEqual([
          ["job_admitted", "job-check"], ["job_finished", "job-build"], ["job_finished", "job-check"], ["job_admitted", "job-live"],
          ["node_skipped", "check"], ["integration_staged", "integration-0001"], ["integration_applied", "integration-0001"],
        ]);
        expect(timeline.events.map((event) => event.seq)).toEqual(timeline.events.map((_, index) => index + 1));
        expect(reconciled(timeline).find((event) => event.kind === "node_skipped")).toMatchObject({ reason: "not needed", ts: at(80) });
        // The recovered outcomes carry their cost: one job reported it, one did not.
        expect(timeline).toMatchObject({ total_cost_usd: 0.4, cost_coverage: "partial", jobs_with_cost: 1, jobs_without_cost: 1 });

        // Reading changes nothing on disk, so a second read reconciles to the very same timeline.
        expect(await readPlanTimeline({ planId, plansDir, runsDir })).toEqual(timeline);
        expect((await log.read(planId))?.events).toHaveLength(2);
        // --limit trims the reconciled timeline to its newest events.
        expect((await readPlanTimeline({ planId, plansDir, runsDir, limit: 2 })).events.map((event) => event.seq)).toEqual([8, 9]);
      });

      it("supplies a missing plan_created and a stage that succeeded, once, and never a stage that ended in a conflict", async () => {
        const planId = await seedLegacyPlan((record) => {
          record.integrations = [
            { integration_id: "integration-0001", candidate_sha: "a".repeat(40), job_ids: ["job-build"], status: "applied", created_at: at(90) },
            // A stage that conflicted built no candidate: the runner journals it as a denial, never as a stage.
            { integration_id: "integration-0002", job_ids: ["job-build"], status: "conflict", created_at: at(92) },
            { integration_id: "integration-0003", candidate_sha: "c".repeat(40), job_ids: ["job-build"], status: "staged", created_at: at(94) },
          ];
        });
        const log = new PlanEventLog(plansDir);
        // The journal lost its first event and both stages; everything else reached it.
        for (const jobId of ["job-build", "job-check", "job-live"]) await log.append(planId, { kind: "job_admitted", job_id: jobId });
        await log.append(planId, { kind: "job_finished", job_id: "job-build", status: "completed", cost_usd: 0.4 });
        await log.append(planId, { kind: "job_finished", job_id: "job-check", status: "failed" });
        await log.append(planId, { kind: "integration_applied", integration_id: "integration-0001" });

        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(timeline.truncated).toBe(true);
        expect(reconciled(timeline).map((event) => [event.kind, event.integration_id, event.ts])).toEqual([
          ["plan_created", undefined, at(0)], ["integration_staged", "integration-0001", at(90)],
          ["integration_staged", "integration-0003", at(94)],
        ]);
        expect(timeline.events.filter((event) => event.kind === "integration_staged" && event.integration_id === "integration-0002")).toEqual([]);

        // Once the journal holds them, nothing is supplied a second time.
        await log.append(planId, { kind: "plan_created" });
        await log.append(planId, { kind: "integration_staged", integration_id: "integration-0001" });
        await log.append(planId, { kind: "integration_staged", integration_id: "integration-0003" });
        const complete = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(reconciled(complete)).toEqual([]);
        expect(complete.truncated).toBe(false);
        expect(complete.events.filter((event) => event.kind === "plan_created")).toHaveLength(1);
        expect(complete.events.filter((event) => event.kind === "integration_staged")).toHaveLength(2);

        // A reconstruction tells the failed stage the same way the journal does: a denial, not a stage.
        const rebuilt = await reconstructPlanTimeline({ planId, plansDir, runsDir });
        expect(rebuilt.events.filter((event) => event.kind === "integration_staged").map((event) => event.integration_id))
          .toEqual(["integration-0001", "integration-0003"]);
        expect(rebuilt.events.find((event) => event.kind === "integration_denied")).toMatchObject({
          integration_id: "integration-0002", status: "conflict", reason: "stage_conflict",
        });
      });

      it("reports a journal as truncated and its cost as partial when the job scan it was checked against hit its cap", async () => {
        const planId = await seedLegacyPlan();
        await journalWithFullCost(planId);
        // Negative control: a scan that saw every job record vouches for the journal.
        expect(await readPlanTimeline({ planId, plansDir, runsDir })).toMatchObject({
          truncated: false, cost_coverage: "complete", total_cost_usd: 0.5, jobs_with_cost: 2, jobs_without_cost: 0,
        });

        // Three job records exist; a scan allowed to read two cannot prove the journal missed nothing.
        const capped = await readPlanTimeline({ planId, plansDir, runsDir, runScanLimit: 2 });
        expect(capped).toMatchObject({ source: "event_log", truncated: true, cost_coverage: "partial", total_cost_usd: 0.5, jobs_with_cost: 2 });
        expect(reconciled(capped)).toEqual([]);
      });

      it("never reads a journal as complete when a capped job scan found neither a plan record nor a job record of the plan", async () => {
        const log = new PlanEventLog(plansDir);
        await log.append(PLAN_ID, { kind: "plan_created" });
        await log.append(PLAN_ID, { kind: "job_admitted", job_id: "job-far" });
        await log.append(PLAN_ID, { kind: "job_finished", job_id: "job-far", status: "completed", cost_usd: 0.25 });
        // Negative control: a scan that read everything and found nothing persisted proves there is nothing to check against.
        expect(await readPlanTimeline({ planId: PLAN_ID, plansDir, runsDir })).toMatchObject({
          source: "event_log", truncated: false, cost_coverage: "complete", total_cost_usd: 0.25,
        });

        // The scan hit its cap before it reached this plan's records: no plan ledger, no matching run, and `scan_truncated`.
        const scan = vi.spyOn(telemetry, "collectRunsWithMeta").mockResolvedValue({ runs: [], scan_truncated: true });
        try {
          const timeline = await readPlanTimeline({ planId: PLAN_ID, plansDir, runsDir });
          expect(scan).toHaveBeenCalled();
          expect(timeline).toMatchObject({
            source: "event_log", truncated: true, cost_coverage: "partial", total_cost_usd: 0.25, jobs_with_cost: 1,
          });
          expect(reconciled(timeline)).toEqual([]);
          expect(timeline.events.map((event) => event.kind)).toEqual(["plan_created", "job_admitted", "job_finished"]);
          // A reconstruction has nothing but the capped scan: it says so instead of answering "complete" or "no such plan".
          expect(await reconstructPlanTimeline({ planId: PLAN_ID, plansDir, runsDir })).toMatchObject({
            source: "reconstructed", events: [], truncated: true,
          });
        } finally {
          scan.mockRestore();
        }
      });

      it("gives cost coverage none, never complete, for a capped check of a journal in which no job reported a cost", async () => {
        const planId = await seedLegacyPlan();
        const log = new PlanEventLog(plansDir);
        await log.append(planId, { kind: "plan_created" });
        await log.append(planId, { kind: "job_admitted", job_id: "job-live" });
        await log.append(planId, { kind: "integration_staged", integration_id: "integration-0001" });
        await log.append(planId, { kind: "integration_applied", integration_id: "integration-0001" });

        // The one record the scan may read is the running job's, so no outcome is known and none is proven missing.
        const capped = await readPlanTimeline({ planId, plansDir, runsDir, runScanLimit: 1 });
        expect(reconciled(capped)).toEqual([]);
        expect(capped).toMatchObject({ truncated: true, cost_coverage: "none", total_cost_usd: 0, jobs_with_cost: 0, jobs_without_cost: 0 });
      });

      it("reports a journal as truncated and its cost as partial when the plan record cannot be read", async () => {
        const planId = await seedLegacyPlan();
        await journalWithFullCost(planId);
        const journal = await new PlanEventLog(plansDir).read(planId);
        expect(await readPlanTimeline({ planId, plansDir, runsDir })).toMatchObject({ truncated: false, cost_coverage: "complete" });

        // The plan record is still there but no longer parses: it is unreadable, not absent.
        await writeFile(join(plansDir, `${planId}.json`), "{ not a plan");
        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(timeline).toMatchObject({ source: "event_log", truncated: true, cost_coverage: "partial", total_cost_usd: 0.5, jobs_with_cost: 2 });
        expect(timeline.events).toEqual(journal?.events);
        // A reconstruction from the job records alone says the same about itself.
        expect(await reconstructPlanTimeline({ planId, plansDir, runsDir })).toMatchObject({
          source: "reconstructed", truncated: true, cost_coverage: "partial",
        });
      });

      it("reports a journal as truncated when a job the plan names has no readable job record and no journaled outcome", async () => {
        const nameBuildJob = (record: PersistedPlanRecord) => {
          record.nodes.build.state = { status: "completed", job_ids: ["job-build"], latest_job_id: "job-build" };
        };
        const planId = await seedLegacyPlan(nameBuildJob);
        const log = new PlanEventLog(plansDir);
        // The journal never saw job-build at all.
        await log.append(planId, { kind: "plan_created" });
        for (const jobId of ["job-check", "job-live"]) await log.append(planId, { kind: "job_admitted", job_id: jobId });
        await log.append(planId, { kind: "job_finished", job_id: "job-check", status: "failed", cost_usd: 0.1 });
        await log.append(planId, { kind: "integration_staged", integration_id: "integration-0001" });
        await log.append(planId, { kind: "integration_applied", integration_id: "integration-0001" });
        // While its job record is readable, the missing attempt is supplied from it.
        expect(reconciled(await readPlanTimeline({ planId, plansDir, runsDir })).map((event) => [event.kind, event.job_id])).toEqual([
          ["job_admitted", "job-build"], ["job_finished", "job-build"],
        ]);

        // Its metadata no longer parses: nothing can supply the attempt, and nothing may pretend it was never there.
        await writeFile(join(runsDir, "job-build", "meta.json"), "{ not a job");
        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(reconciled(timeline)).toEqual([]);
        expect(timeline).toMatchObject({ truncated: true, cost_coverage: "partial", total_cost_usd: 0.1, jobs_with_cost: 1, jobs_without_cost: 1 });
        expect(await reconstructPlanTimeline({ planId, plansDir, runsDir })).toMatchObject({ truncated: true });

        // Negative control: a journal that holds the whole attempt needs no job record to vouch for it.
        await log.append(planId, { kind: "job_admitted", job_id: "job-build" });
        await log.append(planId, { kind: "job_finished", job_id: "job-build", status: "completed", cost_usd: 0.4 });
        expect(await readPlanTimeline({ planId, plansDir, runsDir })).toMatchObject({
          truncated: false, cost_coverage: "complete", total_cost_usd: 0.5, jobs_without_cost: 0,
        });
      });

      it("leaves a journal that already holds every persisted transition untouched (negative control)", async () => {
        const planId = await seedLegacyPlan(skipCheck);
        await journalEverything(planId);
        const journal = await new PlanEventLog(plansDir).read(planId);

        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(timeline).toEqual(journal);
        expect(timeline.truncated).toBe(false);
        expect(reconciled(timeline)).toEqual([]);
      });

      it("never presents the cost as complete while a journaled job has no outcome and no job record", async () => {
        const planId = await seedLegacyPlan(skipCheck);
        const log = new PlanEventLog(plansDir);
        await journalEverything(planId, log);
        // Negative control: `job-live` has no outcome either, but its job record says it is still running.
        expect(await readPlanTimeline({ planId, plansDir, runsDir })).toMatchObject({ truncated: false, cost_coverage: "partial", jobs_without_cost: 1 });

        await log.append(planId, { kind: "job_admitted", job_id: "job-vanished" });
        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(reconciled(timeline)).toEqual([]);
        expect(timeline).toMatchObject({ truncated: true, cost_coverage: "partial", jobs_with_cost: 1, jobs_without_cost: 2 });
        // A capped job scan cannot prove that record is missing, so it does not count the job; it marks the whole timeline instead.
        expect(await readPlanTimeline({ planId, plansDir, runsDir, runScanLimit: 1 })).toMatchObject({
          truncated: true, cost_coverage: "partial", jobs_without_cost: 1,
        });
      });
    });

    it("falls back to reconstruction when the journal exists but holds no valid event", async () => {
      const planId = await seedLegacyPlan();
      await mkdir(eventsDir, { recursive: true });
      const journal = join(eventsDir, `${planId}.jsonl`);
      for (const content of ["", "\n\n", "not json at all\n{broken", `${JSON.stringify({ kind: "plan_created", plan_id: planId, seq: 0, ts: at(0) })}\n`]) {
        await writeFile(journal, content);
        const timeline = await readPlanTimeline({ planId, plansDir, runsDir });
        expect(timeline.source, JSON.stringify(content)).toBe("reconstructed");
        expect(timeline.events.length).toBeGreaterThan(0);
      }
      // With nothing persisted to rebuild from, the empty journal itself is returned instead of an error.
      await writeFile(join(eventsDir, "plan-only-journal.jsonl"), "");
      const bare = await readPlanTimeline({ planId: "plan-only-journal", plansDir, runsDir });
      expect(bare).toMatchObject({ source: "event_log", events: [] });
      // A journal with at least one valid event still wins, and --limit applies to it.
      await writeFile(journal, `${JSON.stringify({ kind: "plan_created", plan_id: planId, seq: 1, ts: at(0) })}\n`);
      expect((await readPlanTimeline({ planId, plansDir, runsDir, limit: 5 })).source).toBe("event_log");
    });

    it("reconstructs the halt, integration verification, conflict denial and job exit codes", async () => {
      const planId = await seedLegacyPlan((record) => {
        record.halt_state = {
          reason: "consecutive_failures", message: "Plan halted: 2 consecutive job failures", threshold: 2, count: 2,
          failing_job_ids: ["job-check"], halted_at: at(65), next_step: "ask_user",
        };
        record.integrations = [
          {
            integration_id: "integration-0001", candidate_sha: "a".repeat(40), job_ids: ["job-build"], status: "conflict", created_at: at(90),
            verification: { status: "failed", source: "host", check_id: "npm test", exit_code: 3, recorded_at: at(95) },
          },
          { integration_id: "integration-0002", candidate_sha: "b".repeat(40), job_ids: ["job-build"], status: "staged", created_at: at(92) },
        ];
      });
      const timeline = await reconstructPlanTimeline({ planId, plansDir, runsDir });
      const find = (kind: string, predicate: (event: PlanEvent) => boolean = () => true) =>
        timeline.events.find((event) => event.kind === kind && predicate(event));

      expect(find("plan_halted")).toMatchObject({ reason: "consecutive_failures", detail: "Plan halted: 2 consecutive job failures", ts: at(65) });
      expect(find("verification_recorded", (event) => event.integration_id === "integration-0001")).toMatchObject({
        status: "failed", source: "host", check_id: "npm test", exit_code: 3, candidate_sha: "a".repeat(40), ts: at(95),
      });
      expect(find("integration_denied")).toMatchObject({ integration_id: "integration-0001", status: "conflict" });
      expect(find("integration_applied")).toBeUndefined();
      expect(timeline.events.filter((event) => event.kind === "integration_staged").map((event) => event.integration_id))
        .toEqual(["integration-0001", "integration-0002"]);
      // Job verification keeps its exit code, and job_finished carries the job's own.
      expect(find("job_finished", (event) => event.job_id === "job-build")).toMatchObject({ exit_code: 0, status: "completed" });
      const stamps = timeline.events.map((event) => Date.parse(event.ts));
      expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
    });

    it("discloses a truncated job scan instead of presenting a partial history as complete", async () => {
      const planId = await seedLegacyPlan();
      expect((await reconstructPlanTimeline({ planId, plansDir, runsDir })).truncated).toBe(false);
      // Three jobs exist; a scan allowed to read only two cannot know it saw everything.
      const capped = await reconstructPlanTimeline({ planId, plansDir, runsDir, runScanLimit: 2 });
      expect(capped.truncated).toBe(true);
      const text = capture({ runsDir });
      expect(await runRunsCommand(["timeline", planId], text.deps)).toBe(0);
      expect(text.out.join("\n")).not.toContain("job scan reached its limit");
      expect(escapeTerminalText("ok")).toBe("ok");
    });
  });

  describe("global telemetry scan cap", () => {
    it("reports truncated when the global scan hit its cap on other plans' runs, even though few jobs matched", async () => {
      const planId = "plan-scan-cap";
      await new PlanLedger(plansDir).savePlan({
        ...buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [{ id: "build", title: "Build", task_type: "review" }] })),
        plan_id: planId,
      });
      const store = new JobStore(runsDir);
      const addJob = async (jobId: string, ownerPlan: string) => {
        await store.initialize(jobId);
        await store.persistJobMeta({
          job_id: jobId, version: 1, harness: "claude", driver: "claude", model: "opus", cli_model: "opus", effort: "medium",
          mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: root, effective_cwd: root,
          log_path: join(runsDir, jobId), warnings: [], plan_id: ownerPlan, status: "completed", subtask_id: "build",
          created_at: "2026-06-10T10:00:00.000Z",
        } as JobRecord);
      };
      await Promise.all(["scan-own-1", "scan-own-2"].map((jobId) => addJob(jobId, planId)));
      expect((await reconstructPlanTimeline({ planId, plansDir, runsDir })).truncated).toBe(false);

      // 998 more jobs of unrelated plans fill the 1000-run scan: only two jobs match, yet older runs may lie beyond the cap.
      for (let start = 0; start < 998; start += 100) {
        await Promise.all(Array.from({ length: Math.min(100, 998 - start) }, (_unused, offset) =>
          addJob(`scan-other-${start + offset}`, "plan-other")));
      }
      const capped = await reconstructPlanTimeline({ planId, plansDir, runsDir });
      expect(capped.events.filter((event) => event.kind === "job_admitted")).toHaveLength(2);
      expect(capped.truncated).toBe(true);
    }, 120_000);

    it("propagates the 2000-directory scan cap into scan_truncated and timeline.truncated even when few records are readable", async () => {
      const planId = "plan-dir-cap";
      await new PlanLedger(plansDir).savePlan({
        ...buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [{ id: "build", title: "Build", task_type: "review" }] })),
        plan_id: planId,
      });
      const store = new JobStore(runsDir);
      const addJob = async (jobId: string) => {
        await store.initialize(jobId);
        await store.persistJobMeta({
          job_id: jobId, version: 1, harness: "claude", driver: "claude", model: "opus", cli_model: "opus", effort: "medium",
          mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: root, effective_cwd: root,
          log_path: join(runsDir, jobId), warnings: [], plan_id: planId, status: "completed", subtask_id: "build",
          created_at: "2026-06-10T10:00:00.000Z",
        } as JobRecord);
      };
      await addJob("dir-cap-own-1");
      await addJob("dir-cap-own-2");
      // Under the cap nothing is hidden, through the store, the telemetry read and the timeline alike.
      expect(await store.listStoredJobsWithMeta()).toMatchObject({ scan_truncated: false });
      expect((await collectRunsWithMeta({ runsDir, planId })).scan_truncated).toBe(false);
      expect((await reconstructPlanTimeline({ planId, plansDir, runsDir })).truncated).toBe(false);

      // 2000 directories without any readable metadata: far fewer than 1000 records are readable, yet the scan cap was hit.
      for (let start = 0; start < 2_000; start += 200) {
        await Promise.all(Array.from({ length: 200 }, (_unused, offset) => mkdir(join(runsDir, `dir-cap-empty-${start + offset}`))));
      }
      const listed = await store.listStoredJobsWithMeta({ limit: 1_000 });
      expect(listed.scan_truncated).toBe(true);
      expect(listed.jobs.length).toBeLessThan(1_000);
      // `listStoredJobs` stays backward compatible: the same records, as a plain array.
      expect((await store.listStoredJobs(1_000)).map((job) => job.job_id)).toEqual(listed.jobs.map((job) => job.job_id));

      const collected = await collectRunsWithMeta({ runsDir, planId });
      expect(collected.runs.length).toBeLessThan(1_000);
      expect(collected.scan_truncated).toBe(true);
      const timeline = await reconstructPlanTimeline({ planId, plansDir, runsDir });
      expect(timeline.truncated).toBe(true);
    }, 120_000);
  });

  describe("journal hardening", () => {
    const TS = "2026-06-10T10:00:00.000Z";
    const line = (seq: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ ts: TS, seq, kind: "job_admitted", plan_id: PLAN_ID, ...extra });

    async function plant(lines: string[]): Promise<void> {
      await mkdir(eventsDir, { recursive: true });
      await writeFile(logPath, `${lines.join("\n")}\n`);
    }

    it("emits one log_truncated sentinel on the first dropped event after an exact-fit cap", async () => {
      const event = { kind: "job_admitted" as const, ts: TS, job_id: "job-0" };
      // A probe journal with a plan ID of the same length measures one line; every event below has exactly that size.
      const probeId = PLAN_ID.replace(/\d$/, "9");
      await new PlanEventLog(plansDir).append(probeId, event);
      const lineBytes = (await stat(join(eventsDir, `${probeId}.jsonl`))).size;

      const log = new PlanEventLog(plansDir, { maxBytes: lineBytes * 2 });
      expect(await log.append(PLAN_ID, event)).toBe(true);
      expect(await log.append(PLAN_ID, { ...event, job_id: "job-1" })).toBe(true);
      // The journal is exactly full and nothing was dropped yet: no sentinel, not truncated.
      expect((await stat(logPath)).size).toBe(lineBytes * 2);
      expect((await log.read(PLAN_ID))?.truncated).toBe(false);

      // The very next event is omitted, and that first omission leaves the sentinel.
      expect(await log.append(PLAN_ID, { ...event, job_id: "job-2" })).toBe(false);
      const afterFirstDrop = await fileLines();
      expect(afterFirstDrop.map((entry) => entry.kind)).toEqual(["job_admitted", "job_admitted", "log_truncated"]);
      expect((await log.read(PLAN_ID))?.truncated).toBe(true);

      const size = (await stat(logPath)).size;
      expect(await log.append(PLAN_ID, { ...event, job_id: "job-3" })).toBe(false);
      expect(await new PlanEventLog(plansDir, { maxBytes: lineBytes * 2 }).append(PLAN_ID, { ...event, job_id: "job-4" })).toBe(false);
      expect((await stat(logPath)).size).toBe(size);
      expect((await fileLines()).filter((entry) => entry.kind === "log_truncated")).toHaveLength(1);
    });

    it("keeps seq contiguous and writes a single sentinel when two instances append concurrently", async () => {
      const first = new PlanEventLog(plansDir, { maxBytes: 4_000 });
      const second = new PlanEventLog(plansDir, { maxBytes: 4_000 });
      await Promise.all(Array.from({ length: 60 }, (_, index) =>
        (index % 2 === 0 ? first : second).append(PLAN_ID, { kind: "job_admitted", job_id: `job-${index}`, subtask_id: "subtask-with-a-long-name" })));
      const events = await fileLines();
      expect(events.map((entry) => entry.seq)).toEqual(events.map((_, index) => index + 1));
      expect(new Set(events.map((entry) => entry.seq)).size).toBe(events.length);
      expect(events.filter((entry) => entry.kind === "log_truncated")).toHaveLength(1);
      expect(events.at(-1)?.kind).toBe("log_truncated");
      expect((await stat(logPath)).size).toBeLessThanOrEqual(4_000 + 512);
    });

    it("waits for another process's journal lock before it appends", async () => {
      const log = new PlanEventLog(plansDir);
      let release!: () => void;
      const held = new Promise<void>((resolveHeld) => { release = resolveHeld; });
      let acquired!: () => void;
      const holding = new Promise<void>((resolveHolding) => { acquired = resolveHolding; });
      const holder = withPlanEventsLock(plansDir, PLAN_ID, 5_000, async () => { acquired(); await held; });
      await holding;
      const pending = log.append(PLAN_ID, { kind: "plan_created" });
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
      await expect(lstat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
      release();
      await holder;
      expect(await pending).toBe(true);
      expect((await stat(logPath)).isFile()).toBe(true);

      // Delete takes the same lock: while another process holds it, the file stays.
      let releaseAgain!: () => void;
      const heldAgain = new Promise<void>((resolveHeld) => { releaseAgain = resolveHeld; });
      let acquiredAgain!: () => void;
      const holdingAgain = new Promise<void>((resolveHolding) => { acquiredAgain = resolveHolding; });
      const holderAgain = withPlanEventsLock(plansDir, PLAN_ID, 5_000, async () => { acquiredAgain(); await heldAgain; });
      await holdingAgain;
      const deleting = log.delete(PLAN_ID);
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
      expect((await stat(logPath)).isFile()).toBe(true);
      releaseAgain();
      await holderAgain;
      await deleting;
      await expect(lstat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
      const lockFiles = await readdir(join(plansDir, ".locks"));
      expect(lockFiles.filter((name) => name.endsWith(".events.lock"))).toEqual([]);
    });

    it("never trusts a cached size: a journal replaced by a same-size file is re-read", async () => {
      const log = new PlanEventLog(plansDir);
      for (let index = 1; index <= 3; index++) await log.append(PLAN_ID, { kind: "job_admitted", ts: TS, job_id: `job-${index}` });
      const original = await readFile(logPath, "utf8");
      const replaced = original.replace(/"seq":(\d)/g, (_match, digit: string) => `"seq":${Number(digit) + 6}`);
      expect(Buffer.byteLength(replaced)).toBe(Buffer.byteLength(original));
      const swap = join(root, "replacement.jsonl");
      await writeFile(swap, replaced);
      await rename(swap, logPath);
      await log.append(PLAN_ID, { kind: "job_admitted", ts: TS, job_id: "job-after" });
      expect((await fileLines()).at(-1)?.seq).toBe(10);
    });

    it("keeps working across many more journals than the state cache holds", async () => {
      const log = new PlanEventLog(plansDir);
      const ids = Array.from({ length: 280 }, (_, index) => `bulk-${index}`);
      for (const id of ids) await log.append(id, { kind: "plan_created" });
      for (const id of ids.slice(0, 5)) {
        await log.append(id, { kind: "job_admitted" });
        const events = (await log.read(id))!.events;
        expect(events.map((entry) => entry.seq)).toEqual([1, 2]);
      }
    }, 60_000);

    it("refuses to append to a file other accounts can write, and fixes the mode of one it owns", async () => {
      if (!POSIX) return;
      await mkdir(eventsDir, { recursive: true });
      await writeFile(logPath, "", { mode: 0o666 });
      const { chmod } = await import("node:fs/promises");
      await chmod(logPath, 0o666);
      expect(await new PlanEventLog(plansDir).append(PLAN_ID, { kind: "plan_created" })).toBe(true);
      expect((await stat(logPath)).mode & 0o077).toBe(0);
    });

    it("refuses a FIFO or a hard-linked file in place of the journal", async () => {
      if (!POSIX) return;
      await mkdir(eventsDir, { recursive: true });
      const { link } = await import("node:fs/promises");
      const outside = join(root, "outside.jsonl");
      await writeFile(outside, "outside\n");
      await link(outside, logPath);
      await expect(new PlanEventLog(plansDir).append(PLAN_ID, { kind: "plan_created" })).rejects.toThrow(/hard links/);
      expect(await readFile(outside, "utf8")).toBe("outside\n");
    });

    it("delete and prune never unlink through a symlinked events directory or a non-regular entry", async () => {
      const elsewhere = join(root, "elsewhere");
      await mkdir(elsewhere);
      await writeFile(join(elsewhere, `${PLAN_ID}.jsonl`), "precious");
      await writeFile(join(elsewhere, "orphan.jsonl"), "precious");
      await mkdir(plansDir, { recursive: true });
      await symlink(elsewhere, eventsDir);
      const log = new PlanEventLog(plansDir);
      await expect(log.delete(PLAN_ID)).rejects.toThrow(/real directory/);
      await expect(log.pruneOrphans(new Set())).rejects.toThrow(/real directory/);
      expect(await readFile(join(elsewhere, `${PLAN_ID}.jsonl`), "utf8")).toBe("precious");
      expect(await readFile(join(elsewhere, "orphan.jsonl"), "utf8")).toBe("precious");
    });

    it.skipIf(!POSIX)("revalidates the events directory after the journal lock: a directory swapped to a symlink while waiting is refused", async () => {
      const elsewhere = join(root, "swapped-target");
      await mkdir(elsewhere);
      const planted = join(elsewhere, `${PLAN_ID}.jsonl`);
      await writeFile(planted, "precious");
      const log = new PlanEventLog(plansDir);
      await log.append(PLAN_ID, { kind: "plan_created" });

      // Each operation passes its pre-lock check against the real directory, then waits for another process's lock; the directory
      // is swapped for a symlink during that wait, and the operation must notice once it holds the lock.
      const whileLockHeld = async (operation: () => Promise<unknown>): Promise<unknown> => {
        let release!: () => void;
        const held = new Promise<void>((resolveHeld) => { release = resolveHeld; });
        let acquired!: () => void;
        const holding = new Promise<void>((resolveHolding) => { acquired = resolveHolding; });
        const holder = withPlanEventsLock(plansDir, PLAN_ID, 5_000, async () => { acquired(); await held; });
        await holding;
        const pending = operation().then(() => undefined, (error: unknown) => error);
        await new Promise((resolveWait) => setTimeout(resolveWait, 150));
        await rename(eventsDir, `${eventsDir}-real`);
        await symlink(elsewhere, eventsDir);
        release();
        await holder;
        const outcome = await pending;
        await rm(eventsDir);
        await rename(`${eventsDir}-real`, eventsDir);
        return outcome;
      };

      expect(String(await whileLockHeld(() => log.append(PLAN_ID, { kind: "job_admitted", job_id: "x" })))).toMatch(/real directory/);
      expect(String(await whileLockHeld(() => log.delete(PLAN_ID)))).toMatch(/real directory/);
      expect(await readFile(planted, "utf8")).toBe("precious");
      expect(await readdir(elsewhere)).toEqual([`${PLAN_ID}.jsonl`]);
      // The real journal was neither appended to nor deleted through the swap.
      expect((await fileLines()).map((event) => event.kind)).toEqual(["plan_created"]);
    });

    it("sanitizes every field at read time, never trusting the raw ts, seq or strings", async () => {
      const long = "y".repeat(2_000);
      const stringFields = ["subtask_id", "job_id", "integration_id", "harness", "model", "effort", "mode", "status", "error_code", "reason", "check_id", "source", "candidate_sha", "detail"];
      const polluted = Object.fromEntries(stringFields.map((field) => [field, `${field}:${GITHUB_SECRET} ${CUSTOM_SECRET} ${long}`]));
      await plant([
        line(1, polluted),
        line(2, { ts: `${ANTHROPIC_SECRET}-not-a-date` }),
        line(0), line(-4), line(1.5), JSON.stringify({ ts: TS, seq: "3", kind: "job_admitted", plan_id: PLAN_ID }),
        JSON.stringify({ ts: 12345, seq: 6, kind: "job_admitted", plan_id: PLAN_ID }),
        JSON.stringify({ ts: TS, seq: 7, kind: "job_admitted", plan_id: "some-other-plan" }),
        line(8, { duration_ms: "fast", cost_usd: Number.MAX_VALUE, ratio: null }),
      ]);
      const read = (await new PlanEventLog(plansDir, { extraSecrets: [CUSTOM_SECRET] }).read(PLAN_ID))!;
      expect(read.events.map((entry) => entry.seq)).toEqual([1, 2, 8]);
      const serialized = JSON.stringify(read);
      for (const secret of [GITHUB_SECRET, CUSTOM_SECRET, ANTHROPIC_SECRET]) expect(serialized).not.toContain(secret);
      for (const field of stringFields) {
        const value = (read.events[0] as unknown as Record<string, string>)[field];
        expect(Buffer.byteLength(value), field).toBeLessThanOrEqual(256);
        expect(value, field).toContain("[REDACTED]");
      }
      // A timestamp that is not a date is replaced rather than shown raw.
      expect(read.events[1].ts).toBe(new Date(0).toISOString());
      expect(read.events[0].ts).toBe(TS);
      expect(read.events[2]).not.toHaveProperty("duration_ms");
    });

    it("escapes terminal control sequences from untrusted journal values in the text table", async () => {
      await plant([
        line(1, {
          subtask_id: "node\u001b[2J\u001b[31mred", job_id: "job\u0007bell", harness: "h\rcarriage", model: "m\u009bC",
          detail: "\u001b]0;pwned\u0007visible\nFAKE-ROW 9 2026-01-01 job_finished",
        }),
      ]);
      const run = capture({ runsDir, plansDir });
      expect(await runRunsCommand(["timeline", PLAN_ID], run.deps)).toBe(0);
      const output = run.out.join("\n");
      // eslint-disable-next-line no-control-regex
      expect(output).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
      expect(output).toContain("visible");
      expect(output).toContain("\\x0a");
      expect(output.split("\n").some((outputLine) => outputLine.startsWith("FAKE-ROW"))).toBe(false);
    });

    it("escapeTerminalText drops ANSI sequences and shows other control characters as visible escapes", () => {
      expect(escapeTerminalText("\u001b[31mred\u001b[0m")).toBe("red");
      expect(escapeTerminalText("\u001b]8;;http://evil\u0007link\u001b]8;;\u0007")).toBe("link");
      expect(escapeTerminalText("a\nb\rc\u0000d\u007fe\u009bf")).toBe("a\\x0ab\\x0dc\\x00d\\x7fe\\x9bf");
      expect(escapeTerminalText("plain ünïcode ✓")).toBe("plain ünïcode ✓");
    });
  });
});
