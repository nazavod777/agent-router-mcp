import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, open, readlink, realpath, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import { BoundedEventQueue, type AssistantTurnEvent, type BuildInvocationInput, type CliAdapter } from "../../src/adapters/types.js";
import { waitForJobsOnDisk } from "../../src/cli/wait-cmd.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import type { ToolDependencies } from "../../src/mcp/tools.js";
import { inferVendorFamily } from "../../src/roles/registry.js";
import { buildPlanPreview } from "../../src/planner/preview.js";
import { buildNativeSubagentsControl, nativeSubagentsOverrideWarnings } from "../../src/runtime/concurrency.js";
import type { HarnessConcurrencyInfo } from "../../src/types.js";
import { extractAndValidateContract, isBlockingMustFix, openBlockingCount } from "../../src/runtime/contracts.js";
import {
  evaluateDeadline, extensionsUsed, effectiveMaxExtensions, type DeadlinePolicy, type DeadlineState,
} from "../../src/runtime/deadline.js";
import { DeadlineTimer } from "../../src/runtime/deadline-timer.js";
import { registerOrchRefRepository } from "../../src/runtime/worktree.js";
import { PlanLedger, buildPersistedPlanRecord, effectiveRoundCap } from "../../src/runtime/plan-ledger.js";
import { budgetPressureOf, changedFileStates, OrchestratorRunner, treeFingerprint, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { NormalizedActionEvent } from "../../src/runtime/stuck-detector.js";
import { CommandTimingCollector, MAX_COMMAND_TIMING_KEYS, sanitizePhaseTimings } from "../../src/runtime/telemetry.js";
import type { JobRecord, JobStatus } from "../../src/types.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
/** The stock Claude adapter's declared envelopes; the fake adapter below only replaces how the CLI is spawned. */
const STOCK_CLAUDE = new ClaudeAdapter();

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), readlink: vi.fn(actual.readlink) };
});

const SECOND = 1_000;
const NOW = Date.parse("2026-11-30T12:00:00Z");
const SCRIPT_MARKER = "SCRIPT:";
const STREAM_MARKER = "/*stream*/";
const WAIT_TIMEOUT_MS = 8_000;
const POLL_MS = 20;
const SECRET = "sk-test-secret-value-1234567890abcdef";
/**
 * `[defaults]` of every runner below. The fixtures run reviewers on one cheap route (a standard-tier model at low effort) to test
 * review rounds, refusals and deadlines, not routing quality, so the role floor is off here; `role-floor-guards.test.ts` covers it.
 */
const RUNNER_DEFAULTS = "[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 6\nenforce_role_floors = false\n";
const CYBER_REFUSAL =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. " +
  "Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier.";

const script = (code: string) => `${SCRIPT_MARKER}${code}`;
const print = (value: string) => `require("node:fs").writeSync(1, JSON.stringify(${value}) + "\\n");`;
const say = (text: string) => print(JSON.stringify(text));
const fence = (value: unknown) => "```orch_result\n" + JSON.stringify(value) + "\n```";
const action = (event: NormalizedActionEvent) => print(JSON.stringify({ action: event }));
const writeFileCode = (file: string, content: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)});`;
const refuseCode = `process.stderr.write(${JSON.stringify(CYBER_REFUSAL)}); process.exit(1);`;

const verdict = (decision: string, must_fix: unknown[] = []) => fence({ decision, reasons: ["r"], must_fix });

const CATALOG = new ConfigManager({
  defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
  userPath: join(import.meta.dirname, "__no_user_config__.toml"),
}).load();
/** Vendor family of a catalog model on its own harness. */
function catalogVendorOf(modelId: string): string | undefined {
  const model = CATALOG.models[modelId];
  const harness = model ? CATALOG.harnesses[model.harness] : undefined;
  return model && harness ? inferVendorFamily(model, harness.driver, harness.default_upstream_provider) : undefined;
}

describe("verdict must_fix severity and blocking", () => {
  const extract = (decision: string, mustFix: unknown[]) => extractAndValidateContract("verdict", verdict(decision, mustFix));

  it("treats a legacy item (description only) as blocking and refuses an approval that carries one", () => {
    expect(isBlockingMustFix({})).toBe(true);
    expect(openBlockingCount({ must_fix: [{ description: "Fix it." }] })).toBe(1);
    const result = extract("approve", [{ description: "Fix it." }]);
    expect(result.status).toBe("invalid");
    expect(result.errors?.join(" ")).toContain("blocking must_fix");
  });

  it("accepts an approval whose open items are low, advisory or explicitly non-blocking", () => {
    expect(extract("approve", [
      { description: "Nit.", severity: "low" }, { description: "Idea.", severity: "advisory" },
      { description: "Known.", severity: "medium", blocking: false },
    ]).status).toBe("valid");
    expect(extract("approve", [{ description: "Bad.", severity: "low", blocking: true }]).status).toBe("invalid");
  });

  it("refuses an approval carrying a critical or high item even when it is marked blocking:false", () => {
    for (const severity of ["critical", "high"] as const) {
      expect(isBlockingMustFix({ severity, blocking: false })).toBe(true);
      const result = extract("approve", [{ description: "Known.", severity, blocking: false }]);
      expect(result.status, severity).toBe("invalid");
      const message = result.errors?.join(" ") ?? "";
      expect(message).toContain("blocking must_fix");
      expect(message).not.toContain("blocking:false");
    }
  });

  it("keeps request_changes valid with typed items and a requirement id", () => {
    const result = extract("request_changes", [{ description: "Add a test.", severity: "critical", requirement_id: "R1" }]);
    expect(result).toMatchObject({ status: "valid", structured: { must_fix: [{ severity: "critical", requirement_id: "R1" }] } });
  });
});

describe("progress-gated extensions", () => {
  const policy = (overrides: Partial<DeadlinePolicy> = {}): DeadlinePolicy => ({
    outputMode: "streaming", softSec: 100, hardSec: 1_000, idleSec: 300, autoExtend: true, strict: false, chunkSec: 200, windowSec: 60,
    ...overrides,
  });
  const state = (overrides: Partial<DeadlineState> = {}): DeadlineState => ({
    spawnedAt: 0, softDeadline: 100 * SECOND, hardDeadline: 1_000 * SECOND, progressCounterAvailable: true, lastProgressAt: 99 * SECOND,
    lastOutputAt: 99 * SECOND, ...overrides,
  });
  const gated = (lastProductiveAt: number | undefined, maxExtensions = 2) => policy({
    extensionGate: { startedAt: 0, maxExtensions, lastProductiveAt: () => lastProductiveAt },
  });

  it("extends a write job only when an edit or artifact landed inside the activity window", () => {
    const at = { now: 100 * SECOND };
    expect(evaluateDeadline(gated(90 * SECOND), state(), at)).toEqual({ action: "extend", softDeadline: 300 * SECOND });
    // Chatty but unproductive: reads and thinking keep it "active", yet nothing was edited recently.
    expect(evaluateDeadline(gated(undefined), state(), at)).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline(gated(10 * SECOND), state(), at)).toEqual({ action: "kill", kind: "soft" });
  });

  it("stops extending a write job after max_extensions, derived from how far the soft deadline moved", () => {
    const moved = state({ softDeadline: 300 * SECOND, lastProgressAt: 299 * SECOND, lastOutputAt: 299 * SECOND });
    expect(extensionsUsed(gated(299 * SECOND, 1), moved)).toBe(1);
    expect(evaluateDeadline(gated(299 * SECOND, 1), moved, { now: 300 * SECOND })).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline(gated(299 * SECOND, 2), moved, { now: 300 * SECOND })).toEqual({ action: "extend", softDeadline: 500 * SECOND });
    expect(effectiveMaxExtensions(gated(0, 2))).toBe(2);
    expect(effectiveMaxExtensions(gated(0, 99))).toBe(5);
  });

  it("never extends a buffered write job on CPU or stderr alone, only on verified progress", () => {
    const buffered = (lastProductiveAt: number | undefined) => policy({
      outputMode: "buffered", idleSec: 0, extensionGate: { startedAt: 0, maxExtensions: 2, lastProductiveAt: () => lastProductiveAt },
    });
    const busy = { now: 100 * SECOND, cpuDeltaMs: 5_000, stderrActive: true } as Parameters<typeof evaluateDeadline>[2];
    const idleState = state({ lastProgressAt: undefined, lastOutputAt: undefined, progressCounterAvailable: false });
    expect(evaluateDeadline(buffered(undefined), idleState, busy)).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline(buffered(5 * SECOND), idleState, busy)).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline(buffered(95 * SECOND), idleState, busy)).toMatchObject({ action: "extend" });
  });

  it("leaves a job without a gate (readonly) exactly as before", () => {
    expect(evaluateDeadline(policy(), state(), { now: 100 * SECOND })).toEqual({ action: "extend", softDeadline: 300 * SECOND });
  });
});

describe("per-subtask native_subagents override", () => {
  const info = { native_subagents: "enabled", native_max_depth: 2 } as HarnessConcurrencyInfo;
  const limits = { discovered_keys: [] as string[] } as Parameters<typeof buildNativeSubagentsControl>[1];

  it("can only tighten: off forces depth 0, cli_limit never re-enables a disabled policy", () => {
    expect(buildNativeSubagentsControl(info, limits, "cli_limit")).toMatchObject({ policy: "cli_limit", maxDepth: 2 });
    expect(buildNativeSubagentsControl(info, limits, "cli_limit", "off")).toMatchObject({ policy: "off", maxDepth: 0 });
    expect(buildNativeSubagentsControl(info, limits, "off", "cli_limit")).toMatchObject({ policy: "off" });
    expect(buildNativeSubagentsControl(info, limits, "cli_limit", "cli_limit")).toEqual(buildNativeSubagentsControl(info, limits, "cli_limit"));
  });

  it("warns when off is requested on a driver that cannot enforce it, and stays silent where it can", () => {
    expect(nativeSubagentsOverrideWarnings("claude", "off")).toEqual([]);
    expect(nativeSubagentsOverrideWarnings("codex", "cli_limit")).toEqual([]);
    expect(nativeSubagentsOverrideWarnings("gemini", undefined)).toEqual([]);
    expect(nativeSubagentsOverrideWarnings("gemini", "off")[0]).toMatch(/native_subagents = "off"/);
  });
});

describe("phase timings telemetry", () => {
  it("aggregates redacted per-command durations and never keeps a secret", () => {
    const collector = new CommandTimingCollector(0);
    collector.record("Bash", "git status --short", 100);
    collector.record("Bash", "git diff", 250);
    collector.record("Bash", `curl -H 'Authorization: Bearer ${SECRET}' https://example.invalid`, 400);
    collector.record(`Read ${SECRET}`, undefined, 410);
    const snapshot = collector.snapshot()!;
    expect(snapshot["git status"]).toEqual({ count: 1, total_ms: 100, max_ms: 100 });
    expect(snapshot["git diff"]).toEqual({ count: 1, total_ms: 150, max_ms: 150 });
    expect(snapshot.curl).toMatchObject({ count: 1, total_ms: 150 });
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
  });

  it("keeps no positional word in a key: scripts, files and values stay out, interpreters stay bare", () => {
    const collector = new CommandTimingCollector(0);
    collector.record("Bash", "node scripts/build-customer-acme.js --flag", 10);
    collector.record("Bash", "node other.js", 20);
    collector.record("Bash", "python3 tool.py input.csv", 30);
    collector.record("Bash", "npx vitest run tests/a.test.ts", 40);
    collector.record("Bash", "make deploy-prod", 50);
    collector.record("Bash", "npm test -- --grep secret-name", 60);
    collector.record("Bash", "git status --short", 70);
    const keys = Object.keys(collector.snapshot()!).sort();
    expect(keys).toEqual(["git status", "make", "node", "npm test", "npx", "python3"]);
    expect(collector.snapshot()!.node).toMatchObject({ count: 2 });
  });

  it("caps the keys and keeps the overflow entry through sanitizing", () => {
    const collector = new CommandTimingCollector(0);
    for (let index = 0; index < MAX_COMMAND_TIMING_KEYS + 20; index += 1) collector.record(`Tool${index}`, undefined, index + 1);
    const snapshot = collector.snapshot()!;
    expect(Object.keys(snapshot)).toHaveLength(MAX_COMMAND_TIMING_KEYS);
    expect(snapshot["(other)"]).toMatchObject({ count: 21 });
    const clean = sanitizePhaseTimings({ command_durations_ms: snapshot }, (text) => text);
    expect(Object.keys(clean?.command_durations_ms ?? {})).toHaveLength(MAX_COMMAND_TIMING_KEYS);
    expect(clean?.command_durations_ms?.["(other)"]).toEqual(snapshot["(other)"]);
  });

  it("validates stored timings: junk is dropped and names are redacted", () => {
    const redact = (text: string) => text.replaceAll(SECRET, "[REDACTED]");
    expect(sanitizePhaseTimings("nope", redact)).toBeUndefined();
    const clean = sanitizePhaseTimings({
      queue_ms: 5.4, exec_ms: -1, capture_ms: "x",
      command_durations_ms: { [`tool ${SECRET}`]: { count: 2, total_ms: 10, max_ms: 7 }, bad: { count: "x" } },
    }, redact);
    expect(clean).toMatchObject({ queue_ms: 5 });
    expect(clean?.exec_ms).toBeUndefined();
    expect(JSON.stringify(clean)).not.toContain(SECRET);
    expect(Object.keys(clean?.command_durations_ms ?? {})).toHaveLength(1);
  });
});

describe("review round reservation", () => {
  let root: string;
  let ledger: PlanLedger;
  const config = new ConfigManager({
    defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
    userPath: join(import.meta.dirname, "__no_user_config__.toml"),
  }).load();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-v040-ledger-"));
    ledger = new PlanLedger(join(root, "plans"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reserves one round per artifact version, shares it across duplicate launches and caps new versions", async () => {
    const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [{ id: "work", title: "Work", task_type: "review" }] }));
    await ledger.savePlan(record);
    const reserve = (version: string) => ledger.reserveReviewRound(record.plan_id, "work", version, 2);
    expect(await reserve("v1")).toMatchObject({ round: 1, already_reserved: false, exhausted: false });
    expect(await reserve("v1")).toMatchObject({ round: 1, already_reserved: true, exhausted: false });
    expect(await Promise.all([reserve("v2"), reserve("v2")])).toEqual(expect.arrayContaining([
      expect.objectContaining({ round: 2, exhausted: false }),
    ]));
    expect(await reserve("v3")).toMatchObject({ exhausted: true });
    // The refused version never minted a round, and an approved-earlier version is still honoured.
    expect(await reserve("v2")).toMatchObject({ round: 2, already_reserved: true, exhausted: false });
  });

  it("caps rounds by the workflow tier's repair allowance and persists the policy", async () => {
    const preview = buildPlanPreview({ config, subtasks: [{ id: "work", title: "Work", task_type: "review" }] });
    const record = buildPersistedPlanRecord({ ...preview, workflow_policy: { tier: "fast", repair_allowance: 1 } } as never);
    expect(record.workflow_policy).toMatchObject({ tier: "fast", repair_allowance: 1 });
    expect(effectiveRoundCap(record, 5)).toBe(2);
    expect(effectiveRoundCap({}, 5)).toBe(5);
    await ledger.savePlan(record);
    expect((await new PlanLedger(join(root, "plans")).loadPlan(record.plan_id))?.workflow_policy?.repair_allowance).toBe(1);
    expect(await ledger.reserveReviewRound(record.plan_id, "work", "v1", 5)).toMatchObject({ round: 1, max_rounds: 2, exhausted: false });
    expect(await ledger.reserveReviewRound(record.plan_id, "work", "v2", 5)).toMatchObject({ round: 2, exhausted: false });
    expect(await ledger.reserveReviewRound(record.plan_id, "work", "v3", 5)).toMatchObject({ exhausted: true, reason: "round_cap" });
  });

  it("keeps a final blocking verdict once the budget is spent, while a first pass and a replay stay valid", async () => {
    const preview = buildPlanPreview({
      config, subtasks: [
        { id: "work", title: "Work", task_type: "implementation" },
        { id: "r1", title: "R1", task_type: "review", depends_on: ["work"] },
        { id: "r2", title: "R2", task_type: "review", depends_on: ["work"] },
      ],
    });
    const record = buildPersistedPlanRecord(preview);
    await ledger.savePlan(record);
    const id = record.plan_id;
    expect(await ledger.reserveReviewRound(id, "work", "j1|c1|f1", 1, { reviewerId: "r1", upstreamId: "work" })).toMatchObject({ round: 1, exhausted: false });
    await ledger.updateNode(id, "r1", {
      status: "completed", verdict_decision: "request_changes", contract: "valid",
      reviewed_upstream: { work: { job_id: "j1", result_commit: "c1", artifact_fingerprint: "f1" } },
    });
    // The budget is spent: r1 may not relaunch the same version over its own blocking verdict ...
    expect(await ledger.reserveReviewRound(id, "work", "j1|c1|f1", 1, { reviewerId: "r1", upstreamId: "work" }))
      .toMatchObject({ exhausted: true, reason: "final_verdict", already_reserved: true });
    // ... but another required reviewer's first pass on that version, and an idempotent replay without a reviewer, stay valid.
    expect(await ledger.reserveReviewRound(id, "work", "j1|c1|f1", 1, { reviewerId: "r2", upstreamId: "work" }))
      .toMatchObject({ exhausted: false, already_reserved: true });
    expect(await ledger.reserveReviewRound(id, "work", "j1|c1|f1", 1)).toMatchObject({ exhausted: false });
    // A release gives back only the newest reservation (a capacity rejection must not spend a round).
    expect(await ledger.reserveReviewRound(id, "work", "j2|c2|f2", 3)).toMatchObject({ round: 2, exhausted: false });
    await ledger.releaseReviewRound(id, "work", "j2|c2|f2");
    expect(await ledger.reserveReviewRound(id, "work", "j3|c3|f3", 3)).toMatchObject({ round: 2, exhausted: false });
  });
});

describe("review round holders", () => {
  let root: string;
  let ledger: PlanLedger;
  const config = new ConfigManager({
    defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
    userPath: join(import.meta.dirname, "__no_user_config__.toml"),
  }).load();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-v040-holders-"));
    ledger = new PlanLedger(join(root, "plans"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("keeps a version another admitted peer holds when one admission is rolled back, in either order", async () => {
    const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [{ id: "work", title: "Work", task_type: "review" }] }));
    await ledger.savePlan(record);
    const id = record.plan_id;
    const versions = async () => (await ledger.loadPlan(id))?.review_rounds?.work?.versions;
    // Peer A adds the version, peer B shares it; rolling back A must keep B's round.
    expect(await ledger.reserveReviewRound(id, "work", "v1", 1, { jobId: "A" })).toMatchObject({ added: true, held: true });
    expect(await ledger.reserveReviewRound(id, "work", "v1", 1, { jobId: "B" })).toMatchObject({ already_reserved: true, exhausted: false, held: true });
    await ledger.releaseReviewRound(id, "work", "v1", "A");
    expect(await versions()).toEqual(["v1"]);
    // The cap of one round still holds: a new version is refused while B keeps v1.
    expect(await ledger.reserveReviewRound(id, "work", "v2", 1, { jobId: "C" })).toMatchObject({ exhausted: true, reason: "round_cap" });
    // The last holder gives it back, and only then is the round free again.
    await ledger.releaseReviewRound(id, "work", "v1", "B");
    expect(await versions()).toEqual([]);
    // Reverse order: B (the sharer) is rolled back first and leaves A's version alone.
    await ledger.reserveReviewRound(id, "work", "v3", 1, { jobId: "A" });
    await ledger.reserveReviewRound(id, "work", "v3", 1, { jobId: "B" });
    await ledger.releaseReviewRound(id, "work", "v3", "B");
    expect(await versions()).toEqual(["v3"]);
    // A version reserved without tracked holders (older ledger, committed job) is never removed by a job that merely shared it.
    await ledger.releaseReviewRound(id, "work", "v3", "A");
    await ledger.reserveReviewRound(id, "work", "legacy", 2);
    await ledger.reserveReviewRound(id, "work", "legacy", 2, { jobId: "D" });
    await ledger.releaseReviewRound(id, "work", "legacy", "D");
    expect(await versions()).toEqual(["legacy"]);
  });
});

describe("single refusal reroute reservation", () => {
  let root: string;
  let ledger: PlanLedger;
  const config = new ConfigManager({
    defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"),
    userPath: join(import.meta.dirname, "__no_user_config__.toml"),
  }).load();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-v040-refusal-"));
    ledger = new PlanLedger(join(root, "plans"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lets exactly one of many concurrent admissions spend the reroute, persists it, and releases it on a failed admission", async () => {
    const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [{ id: "scan", title: "Scan", task_type: "review" }] }));
    await ledger.savePlan(record);
    await ledger.updateNode(record.plan_id, "scan", { latest_job_id: "refused-1", status: "failed" });
    const contenders = [ledger, new PlanLedger(join(root, "plans")), new PlanLedger(join(root, "plans")), ledger];
    const outcomes = await Promise.all(contenders.map((contender) => contender.reserveRefusalReroute(record.plan_id, "scan", "refused-1")));
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok).every((outcome) => !outcome.ok && outcome.reason === "spent")).toBe(true);
    // A fresh process sees the spent reroute; a stale refusal id is rejected as a changed state, an unknown subtask as unknown.
    const restarted = new PlanLedger(join(root, "plans"));
    expect((await restarted.loadPlan(record.plan_id))?.nodes.scan.state.refusal_reroutes).toBe(1);
    expect(await restarted.reserveRefusalReroute(record.plan_id, "scan", "refused-1")).toMatchObject({ ok: false, reason: "spent" });
    expect(await restarted.reserveRefusalReroute(record.plan_id, "nope", "refused-1")).toMatchObject({ ok: false, reason: "unknown" });
    // Giving it back (the admission failed before any job was queued) restores the single reroute.
    await restarted.releaseRefusalReroute(record.plan_id, "scan", 0);
    expect((await restarted.loadPlan(record.plan_id))?.nodes.scan.state.refusal_reroutes).toBeUndefined();
    await restarted.updateNode(record.plan_id, "scan", { latest_job_id: "refused-2" });
    expect(await restarted.reserveRefusalReroute(record.plan_id, "scan", "refused-1")).toMatchObject({ ok: false, reason: "state_changed" });
    expect(await restarted.reserveRefusalReroute(record.plan_id, "scan", "refused-2")).toMatchObject({ ok: true, previous: 0 });
  });
});

describe("until: quorum on disk (agrmcp wait)", () => {
  let stateDir: string;
  const VENDORS: Record<string, string> = { "claude-sonnet-5-5": "anthropic", "claude-opus-5-5": "anthropic", "gpt-6.2-sol": "openai" };
  const vendorOf = (model: string) => VENDORS[model];

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "orch-v040-wait-"));
  });
  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  async function persist(id: string, status: JobStatus, model: string, mode: "readonly" | "write" = "readonly"): Promise<void> {
    const dir = join(stateDir, "runs", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "meta.json.tmp"), JSON.stringify({
      job_id: id, status, harness: "h", model, mode, subtask_id: id, plan_id: "p",
      ...(status === "running" || status === "queued" ? {} : { finished_at: new Date().toISOString() }),
      ...(status === "failed" ? { error: { code: "NON_ZERO_EXIT" } } : {}),
    }));
    await rename(join(dir, "meta.json.tmp"), join(dir, "meta.json"));
  }
  const wait = (jobIds: string[], extra: Partial<Parameters<typeof waitForJobsOnDisk>[0]> = {}) =>
    waitForJobsOnDisk({ jobIds, stateDir, until: "quorum", timeoutSec: 2, vendorOf, stragglerGraceSec: 0, ...extra });

  it("wakes once two independent vendors completed and flags the running job as a straggler", async () => {
    await persist("a", "completed", "claude-sonnet-5-5");
    await persist("b", "completed", "gpt-6.2-sol");
    await persist("slow", "running", "claude-opus-5-5");
    const result = await wait(["a", "b", "slow"]);
    expect(result.wake_reason).toBe("quorum");
    expect(result.quorum).toMatchObject({ satisfied: true, completed_count: 2, vendors: ["anthropic", "openai"], stragglers: ["slow"] });
    expect(result.jobs.find((job) => job.job_id === "slow")).toMatchObject({ status: "running", straggler: true });
  });

  it("does not wake on two same-vendor completions or on failures, and ignores the host vendor", async () => {
    await persist("a", "completed", "claude-sonnet-5-5");
    await persist("b", "completed", "claude-opus-5-5");
    await persist("c", "failed", "gpt-6.2-sol");
    await persist("slow", "running", "gpt-6.2-sol");
    expect(await wait(["a", "b", "c", "slow"])).toMatchObject({ wake_reason: "timeout", quorum: { satisfied: false } });
    await persist("c", "completed", "gpt-6.2-sol");
    expect(await wait(["a", "b", "c", "slow"], { hostVendor: "openai" })).toMatchObject({ wake_reason: "timeout" });
    // Host-vendor completions never count toward min_completed: only the one independent (openai) completion does.
    expect(await wait(["a", "b", "c", "slow"], { requiredVendors: ["openai"], hostVendor: "anthropic" })).toMatchObject({ wake_reason: "timeout" });
    expect(await wait(["a", "b", "c", "slow"], { requiredVendors: ["openai"], hostVendor: "anthropic", minCompleted: 1 }))
      .toMatchObject({ wake_reason: "quorum", quorum: { completed_count: 1, vendors: ["openai"], stragglers: ["slow"] } });
  }, 20_000);

  it("refuses a write job and keeps the default until values untouched", async () => {
    await persist("w", "running", "claude-sonnet-5-5", "write");
    await expect(wait(["w"])).rejects.toThrow(/readonly jobs/);
    await persist("d", "completed", "claude-sonnet-5-5");
    expect(await waitForJobsOnDisk({ jobIds: ["d"], stateDir, timeoutSec: 2 })).toMatchObject({ wake_reason: "all_terminal", until: "any" });
  });
});

// Multi-subprocess tests exceed the 5 s default on loaded macOS CI runners.
describe("OrchestratorRunner v0.4.0 runtime controls", { timeout: 20_000 }, () => {
  let root: string;
  let repo: string;
  let runner: OrchestratorRunner;
  let invocations: BuildInvocationInput[];

  function createAdapter(): CliAdapter {
    return {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      executionEnvelopes: STOCK_CLAUDE.executionEnvelopes,
      mapEffort: (effort) => effort,
      // Declared like the stock Codex adapter: a stock binary keeps it, a wrapper binary downgrades it to unverified.
      ecosystemEnvelopes: {
        readonly: { instructions: "native", skills: "native", native_subagents: "enforced_clamp", mcp_isolation: "enforced" },
        write: { instructions: "native", skills: "native", native_subagents: "enforced_clamp", mcp_isolation: "selective_allowlist" },
      },
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        invocations.push(input);
        const at = input.prompt.lastIndexOf(SCRIPT_MARKER);
        const code = at >= 0 ? input.prompt.slice(at + SCRIPT_MARKER.length) : input.prompt;
        return {
          command: process.execPath, args: ["-e", code], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [],
          outputMode: code.includes(STREAM_MARKER) ? "streaming" : "buffered",
        };
      },
      createStreamParser() {
        const text: string[] = [];
        const actions = new BoundedEventQueue<NormalizedActionEvent>();
        const turns = new BoundedEventQueue<AssistantTurnEvent>();
        return {
          pushLine(line) {
            if (!line) return;
            const value = JSON.parse(line) as unknown;
            if (typeof value === "string") {
              text.push(value);
              turns.push({ textLength: value.length, hadToolCall: false });
            } else if (typeof value === "object" && value !== null && "action" in value) {
              actions.push((value as { action: NormalizedActionEvent }).action);
            }
          },
          finish(input) {
            if (input.exitCode) return classifiedFailure("Mock", input, undefined, "NON_ZERO_EXIT");
            return { ok: true, summary: text.join("\n") };
          },
          checkpoint: () => ({ tool_trail: [], turns: 0 }),
          drainActionEvents: () => actions.drain(),
          drainAssistantTurns: () => turns.drain(),
        };
      },
    };
  }

  async function makeRunner(defaults = ""): Promise<OrchestratorRunner> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, `${RUNNER_DEFAULTS}${defaults}\n`);
    const adapter = createAdapter();
    return new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: {
        get: () => adapter,
        async probeHarness() { throw new Error("No live probe expected"); },
        getCachedHealth: (id, harness) => ({
          harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
          security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
        }),
      },
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"),
      allowedCwdRoots: [root],
      env: {},
      terminateGraceMs: 80,
      cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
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

  const BASE = { harness: "claude", model: "claude-sonnet-5-5", effort: "low" } as const;
  const readonlyItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
    ({ ...BASE, id, mode: "readonly", isolation: "shared", ...extra });
  const writeItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
    ({ ...BASE, id, mode: "write", isolation: "worktree", ...extra });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-v040-")));
    invocations = [];
    repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-q");
    await writeFile(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    runner = await makeRunner();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await runner.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("records phase timings and selection_source on a completed job without leaking a secret", async () => {
    runner.savePlan({
      plan_id: "timed", cwd: repo,
      items: [readonlyItem("scan", {
        selection_source: "override",
        prompt: script(`${STREAM_MARKER}\n` + action({ tool: "Bash", target: `git status --short ${SECRET}`, outcomeStatus: "ok" }) +
          action({ tool: "Read", target: "a.ts", outcomeStatus: "ok" }) + say("done")),
      })],
    });
    const job = await runner.run({ plan_id: "timed", subtask_id: "scan" });
    expect(job.status).toBe("completed");
    expect(job.selection_source).toBe("override");
    expect(job.phase_timings).toMatchObject({ queue_ms: expect.any(Number), exec_ms: expect.any(Number) });
    expect(Object.keys(job.phase_timings?.command_durations_ms ?? {})).toEqual(expect.arrayContaining(["git status", "Read"]));
    expect(JSON.stringify(job.phase_timings)).not.toContain(SECRET);
    expect((await runner.getPersistedPlan("timed"))?.nodes.scan).toMatchObject({ selection_source: "override" });
  });

  it("measures the capture phase of a write job", async () => {
    runner.savePlan({
      plan_id: "capture", cwd: repo, items: [writeItem("author", { prompt: script(writeFileCode("tracked.txt", "two\n") + say("ok")) })],
    });
    const job = await runner.run({ plan_id: "capture", subtask_id: "author" });
    expect(job.status).toBe("completed");
    expect(job.phase_timings?.capture_ms).toEqual(expect.any(Number));
  });

  it("reports budget_pressure at 70% of the extensions or wall time as a warning only", () => {
    const record = (timeout: Partial<NonNullable<JobRecord["timeout"]>>, startedAgoSec = 1): JobRecord => ({
      job_id: "j", status: "running", version: 1, harness: "claude", driver: "claude", model: "m", cli_model: "m", effort: "low",
      mode: "write", isolation: "worktree", security_guarantee: "os_sandbox", cwd: repo, effective_cwd: repo,
      created_at: new Date(NOW - 10 * SECOND).toISOString(), started_at: new Date(NOW - startedAgoSec * SECOND).toISOString(),
      log_path: root, warnings: [],
      timeout: {
        soft_sec: 100, effective_sec: 100, hard_sec: 1_000, idle_sec: 0, extensions_used: 0, max_extensions: 4,
        auto_extend: true, strict: false, output_mode: "streaming", ...timeout,
      },
    } as JobRecord);
    expect(budgetPressureOf(record({ extensions_used: 2 }), NOW)).toEqual({});
    expect(budgetPressureOf(record({ extensions_used: 3 }), NOW).budget_pressure)
      .toMatchObject({ level: "warn", metric: "extensions", ratio: 0.75 });
    expect(budgetPressureOf(record({}, 800), NOW).budget_pressure).toMatchObject({ level: "warn", metric: "wall_time", ratio: 0.8 });
    expect(budgetPressureOf(record({ extensions_used: 4 }, 5_000), NOW).budget_pressure?.ratio).toBe(1);
    // No turn or tool-call metric exists: pressure is a warning on time and extensions only.
    expect(budgetPressureOf({ ...record({}), timeout: undefined } as JobRecord, NOW)).toEqual({});
  });

  it("refuses to retry a refused subtask on the same model and never cools the provider down", async () => {
    runner.savePlan({ plan_id: "refusal", cwd: repo, items: [readonlyItem("scan", { prompt: script(refuseCode) })] });
    const refused = await runner.run({ plan_id: "refusal", subtask_id: "scan" });
    expect(refused.status).toBe("failed");
    expect(refused.error).toMatchObject({
      code: "CONTENT_REFUSAL", retryable: false, retry_same_model: false, failure_scope: "job", remediation: "reroute_independent_once",
    });
    expect(runner.getRuntimeDegradations()).toEqual([]);
    // Independent vendors only: the refuser's own vendor never appears among the suggestions.
    const alternatives = refused.error?.suggested_alternatives ?? [];
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives.map((entry) => entry.model)).not.toContain("claude-sonnet-5-5");
    expect(alternatives.every((entry) => !entry.model.startsWith("claude-"))).toBe(true);
    await expect(runner.run({ plan_id: "refusal", subtask_id: "scan" })).rejects.toMatchObject({
      code: "CONTENT_REFUSAL", remediation: "stop", retry_same_model: false, suggested_alternatives: [],
    });
    expect(runner.listJobs({ planId: "refusal" })).toHaveLength(1);
  });

  it("allows exactly one host-directed reroute to an independent vendor, across a restart, with no child jobs", async () => {
    runner.savePlan({ plan_id: "once", cwd: repo, items: [readonlyItem("scan", { prompt: script(refuseCode) })] });
    const refused = await runner.run({ plan_id: "once", subtask_id: "scan" });
    const [first, second] = refused.error?.suggested_alternatives ?? [];
    expect(first).toBeDefined();
    // Another model of the refuser's own vendor is not independent: refused at admission.
    await expect(runner.run({ plan_id: "once", subtask_id: "scan", harness: "claude", model: "claude-opus-5-5", prompt: script(say("x")) }))
      .rejects.toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop", suggested_alternatives: [] });
    expect(runner.listJobs({ planId: "once" })).toHaveLength(1);
    // The suggested independent model is the one allowed reroute; it is refused too, and nothing else spawns.
    const rerouted = await runner.run({ plan_id: "once", subtask_id: "scan", harness: first.harness, model: first.model, prompt: script(refuseCode) });
    expect(rerouted).toMatchObject({ status: "failed", model: first.model });
    expect(rerouted.error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop", suggested_alternatives: [], retry_same_model: false });
    expect(runner.listJobs({ planId: "once" })).toHaveLength(2);
    // A second reroute is refused whatever model is asked for, also in a fresh process.
    await runner.shutdown();
    runner = await makeRunner();
    const third = second ?? first;
    await expect(runner.run({ plan_id: "once", subtask_id: "scan", harness: third.harness, model: third.model, prompt: script(say("x")) }))
      .rejects.toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop", suggested_alternatives: [] });
    expect(runner.listJobs({ planId: "once" }).filter((job) => job.status === "queued" || job.status === "running")).toEqual([]);
    expect((await runner.getPersistedPlan("once"))?.nodes.scan.state).toMatchObject({ refusal_reroutes: 1 });
    expect(runner.getRuntimeDegradations()).toEqual([]);
  });

  it("caps review rounds per artifact and never approves past the cap", async () => {
    await runner.shutdown();
    runner = await makeRunner("max_review_rounds = 2");
    runner.savePlan({
      plan_id: "rounds", cwd: repo,
      items: [
        writeItem("author", { prompt: script(writeFileCode("feature.txt", "0") + say("done")) }),
        readonlyItem("review", {
          role: "spec_review", depends_on: ["author"], output: "verdict",
          prompt: script(say(verdict("request_changes", [{ description: "Still wrong.", severity: "high" }]))),
        }),
      ],
    });
    for (const round of [1, 2]) {
      await runner.run({
        plan_id: "rounds", subtask_id: "author", prompt: script(writeFileCode("feature.txt", `v${round}`) + say("done")),
      });
      const review = await runner.run({ plan_id: "rounds", subtask_id: "review" });
      expect(review.result?.contract).toBe("valid");
    }
    await runner.run({ plan_id: "rounds", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v3") + say("done")) });
    await expect(runner.run({ plan_id: "rounds", subtask_id: "review" })).rejects.toMatchObject({ code: "REVIEW_EXHAUSTED" });
    const progress = await runner.getPlanProgress("rounds");
    expect(progress?.review_exhausted).toContain("author");
  });

  it("lets exactly one of two concurrent host-directed reroutes through", async () => {
    runner.savePlan({ plan_id: "race", cwd: repo, items: [readonlyItem("scan", { prompt: script(refuseCode) })] });
    const refused = await runner.run({ plan_id: "race", subtask_id: "scan" });
    const [alternative] = refused.error?.suggested_alternatives ?? [];
    expect(alternative).toBeDefined();
    const attempt = (note: string) => runner.run({
      plan_id: "race", subtask_id: "scan", harness: alternative.harness, model: alternative.model, prompt: script(say(note)), async: true,
    });
    const outcomes = await Promise.allSettled([attempt("one"), attempt("two")]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(rejected?.reason).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop" });
    expect(runner.listJobs({ planId: "race" })).toHaveLength(2);
    expect((await runner.getPersistedPlan("race"))?.nodes.scan.state.refusal_reroutes).toBe(1);
  });

  it("records the selection_source of the route that actually ran after a reroute, not the planned one", async () => {
    runner.savePlan({
      plan_id: "source", cwd: repo,
      items: [readonlyItem("scan", { selection_source: "preset", prompt: script(refuseCode) })],
    });
    const refused = await runner.run({ plan_id: "source", subtask_id: "scan" });
    expect(refused.selection_source).toBe("preset");
    const [alternative] = refused.error?.suggested_alternatives ?? [];
    const rerouted = await runner.run({
      plan_id: "source", subtask_id: "scan", harness: alternative.harness, model: alternative.model, prompt: script(say("ok")),
    });
    expect(rerouted.model).toBe(alternative.model);
    expect(rerouted.selection_source).toBe("fallback");
    expect((await runner.getPersistedPlan("source"))?.nodes.scan.selection_source).toBeDefined();
  });

  it("lets a repair read a request_changes verdict through an inputs-only edge, while a gating edge still needs an approval", async () => {
    runner.savePlan({
      plan_id: "repair", cwd: repo,
      items: [
        writeItem("author", { prompt: script(writeFileCode("feature.txt", "0") + say("done")) }),
        readonlyItem("review", {
          role: "spec_review", depends_on: ["author"], output: "verdict",
          prompt: script(say(verdict("request_changes", [{ description: "Handle the empty case.", severity: "high", requirement_id: "R1" }]))),
        }),
        writeItem("fix", {
          depends_on: ["author"], inputs: [{ from: "review", part: "structured" }],
          prompt: script(writeFileCode("feature.txt", "1") + say("fixed")),
        }),
        readonlyItem("gated", { depends_on: ["review"], prompt: script(say("never")) }),
      ],
    });
    await runner.run({ plan_id: "repair", subtask_id: "author" });
    const review = await runner.run({ plan_id: "repair", subtask_id: "review" });
    expect(review.result?.contract).toBe("valid");
    await expect(runner.run({ plan_id: "repair", subtask_id: "gated" })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING" });
    const fix = await runner.run({ plan_id: "repair", subtask_id: "fix" });
    expect(fix.status).toBe("completed");
    // The open blocking finding reaches the repair worker.
    expect(invocations.at(-1)?.prompt).toContain("Handle the empty case.");
  });

  it("makes an approval stale after a post-verdict edit of a shared checkout, and fails closed when it cannot be verified", async () => {
    runner.savePlan({
      plan_id: "shared", cwd: repo,
      items: [
        writeItem("author", { isolation: "shared", prompt: script(writeFileCode("tracked.txt", "two\n") + say("done")) }),
        readonlyItem("review", {
          role: "spec_review", depends_on: ["author"], output: "verdict", prompt: script(say(verdict("approve"))),
        }),
        readonlyItem("after", { depends_on: ["review"], prompt: script(say("ok")) }),
      ],
    });
    await runner.run({ plan_id: "shared", subtask_id: "author" });
    await runner.run({ plan_id: "shared", subtask_id: "review" });
    expect((await runner.getPlanProgress("shared"))?.stale_reviews ?? []).toEqual([]);
    // A host edit after the verdict changes the checkout tree: the approval no longer covers what is there.
    await writeFile(join(repo, "tracked.txt"), "edited after the verdict\n");
    expect((await runner.getPlanProgress("shared"))?.stale_reviews).toContain("review");
    await expect(runner.run({ plan_id: "shared", subtask_id: "after" })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING" });
    // The fingerprint cannot be verified (the checkout is no longer a repository): the stale verdict stays stale, never approved.
    await rm(join(repo, ".git"), { recursive: true, force: true });
    await expect(runner.run({ plan_id: "shared", subtask_id: "after" })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING" });
  });

  it("keeps a per-subtask native_subagents override through a bare continuation", async () => {
    runner.savePlan({
      plan_id: "native", cwd: repo, context_id: "ctx-native",
      items: [readonlyItem("scan", { native_subagents: "off", prompt: script(say("first")) })],
    });
    const first = await runner.run({ plan_id: "native", subtask_id: "scan" });
    expect(invocations.at(-1)?.nativeSubagents).toMatchObject({ policy: "off", maxDepth: 0 });
    await runner.run({ continue_from_job_id: first.job_id, context_id: "ctx-native", prompt: script(say("second")) });
    expect(invocations.at(-1)?.nativeSubagents).toMatchObject({ policy: "off", maxDepth: 0 });
  });

  it("holds a quorum wait over a plan and rejects it when a write job joins the plan mid-wait", async () => {
    runner.savePlan({
      plan_id: "join", cwd: repo,
      items: [
        readonlyItem("slow", { prompt: script(`${STREAM_MARKER}\nsetTimeout(() => {}, 2500);` + say("slow")) }),
        writeItem("w", { prompt: script(say("w")) }),
      ],
    });
    const slow = await runner.run({ plan_id: "join", subtask_id: "slow", async: true });
    const waiting = runner.waitForStatusDetailed({ planId: "join", until: "quorum", waitMs: 6_000, stragglerGraceSec: 0 });
    const settled = waiting.then(() => "resolved", (error: { code?: string }) => error.code);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    await runner.run({ plan_id: "join", subtask_id: "w", async: true });
    expect(await settled).toBe("INVALID_INPUT");
    expect(runner.getJob(slow.job_id)?.status).not.toBe("cancelled");
  });

  it("uses the plan's saved host vendor, counts only eligible independent jobs and arms the grace timer for an already satisfied quorum", async () => {
    runner.savePlan({
      plan_id: "host", cwd: repo, host_vendor: "openai",
      items: [
        readonlyItem("a", { prompt: script(say("a")) }),
        readonlyItem("b", { harness: "codex", model: "gpt-6.2-sol", prompt: script(say("b")) }),
        readonlyItem("slow", { prompt: script(`${STREAM_MARKER}\nsetTimeout(() => {}, 3000);` + say("slow")) }),
      ],
    });
    const a = await runner.run({ plan_id: "host", subtask_id: "a" });
    const b = await runner.run({ plan_id: "host", subtask_id: "b" });
    const slow = await runner.run({ plan_id: "host", subtask_id: "slow", async: true });
    // The saved host family (openai) never counts: one anthropic completion is not a quorum.
    const held = await runner.waitForStatusDetailed({ jobIds: [a.job_id, b.job_id, slow.job_id], until: "quorum", waitMs: 300, stragglerGraceSec: 0 });
    expect(held.wakeReason).toBe("deadline");
    expect(held.quorum).toMatchObject({ satisfied: false, completed_count: 1, vendors: ["anthropic"] });
    // Without the host family both count, and a straggler grace that already started elapses even though nothing changes.
    const started = Date.now();
    const woke = await runner.waitForStatusDetailed({
      jobIds: [a.job_id, b.job_id, slow.job_id], until: "quorum", waitMs: 5_000, stragglerGraceSec: 1, hostVendor: "none",
    });
    expect(woke.wakeReason).toBe("quorum");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(woke.activity[slow.job_id]).toMatchObject({ straggler: true });
  });

  it("prunes expired undo refs of a registered repository even when this process took no snapshot", async () => {
    const commonDir = await realpath(join(repo, ".git"));
    const commit = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "update-ref", "refs/orch/undo/old-stage", commit);
    await registerOrchRefRepository(commonDir, { locksDir: join(root, "locks") });
    expect(git(repo, "for-each-ref", "refs/orch/undo")).toContain("refs/orch/undo/old-stage");
    await runner.pruneDiskRuns(Date.now() + 30 * 24 * 60 * 60 * 1000);
    expect(git(repo, "for-each-ref", "refs/orch/undo").trim()).toBe("");
  });

  it("refuses until=quorum for a write job and wakes a readonly quorum without cancelling stragglers", async () => {
    runner.savePlan({
      plan_id: "q", cwd: repo,
      items: [
        readonlyItem("a", { prompt: script(say("a")) }),
        readonlyItem("b", { harness: "codex", model: "gpt-6.2-sol", prompt: script(say("b")) }),
        readonlyItem("slow", { prompt: script(`${STREAM_MARKER}\nsetTimeout(() => {}, 1500);` + say("slow")) }),
        writeItem("w", { prompt: script(say("w")) }),
      ],
    });
    const slow = await runner.run({ plan_id: "q", subtask_id: "slow", async: true });
    const a = await runner.run({ plan_id: "q", subtask_id: "a" });
    const b = await runner.run({ plan_id: "q", subtask_id: "b" });
    const result = await runner.waitForStatusDetailed({
      jobIds: [a.job_id, b.job_id, slow.job_id], until: "quorum", waitMs: 5_000, stragglerGraceSec: 0,
    });
    expect(result.wakeReason).toBe("quorum");
    expect(result.quorum).toMatchObject({ satisfied: true, stragglers: [slow.job_id] });
    expect(result.activity[slow.job_id]).toMatchObject({ straggler: true });
    expect(runner.getJob(slow.job_id)?.status).toBe("running");
    const write = await runner.run({ plan_id: "q", subtask_id: "w" });
    await expect(runner.waitForStatusDetailed({ jobIds: [write.job_id], until: "quorum", waitMs: 10 }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    await waitFor(() => (runner.getJob(slow.job_id)?.status === "completed" ? true : undefined), "straggler completion");
  });
  /** A second runner over the same state directories (another process of the same host). */
  const peers: OrchestratorRunner[] = [];
  async function peerRunner(defaults = ""): Promise<OrchestratorRunner> {
    const peer = await makeRunner(defaults);
    peers.push(peer);
    return peer;
  }
  afterEach(async () => {
    await Promise.all(peers.splice(0).map((peer) => peer.shutdown()));
  });

  it("applies a persisted refusal that a second runner recorded, instead of the older job cached locally", async () => {
    runner.savePlan({ plan_id: "two", cwd: repo, items: [readonlyItem("scan", { prompt: script(say("fine")) })] });
    const first = await runner.run({ plan_id: "two", subtask_id: "scan" });
    expect(first.status).toBe("completed");
    const other = await peerRunner();
    const refused = await other.run({ plan_id: "two", subtask_id: "scan", prompt: script(refuseCode) });
    expect(refused.error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "reroute_independent_once" });
    await other.getPersistedPlan("two");
    // This runner still caches only the completed first job: the persisted refusal must still gate the same-model retry.
    await expect(runner.run({ plan_id: "two", subtask_id: "scan", prompt: script(say("again")) }))
      .rejects.toMatchObject({ code: "CONTENT_REFUSAL", retry_same_model: false });
    expect(runner.listJobs({ planId: "two" })).toHaveLength(1);
    // The one allowed reroute goes through the same persisted refusal and is reserved in the ledger.
    const [alternative] = refused.error?.suggested_alternatives ?? [];
    const rerouted = await runner.run({
      plan_id: "two", subtask_id: "scan", harness: alternative.harness, model: alternative.model, prompt: script(say("ok")),
    });
    expect(rerouted).toMatchObject({ status: "completed", model: alternative.model });
    expect((await runner.getPersistedPlan("two"))?.nodes.scan.state.refusal_reroutes).toBe(1);
  });

  /** author: completed on claude by `runner`, then refused and re-run on a Google route by a second runner; review: refuses. */
  async function reroutedAuthorPlan(planId: string): Promise<{ authorJobId: string }> {
    runner.savePlan({
      plan_id: planId, cwd: repo,
      items: [
        readonlyItem("author", { prompt: script(say("draft")) }),
        readonlyItem("review", { task_type: "review", depends_on: ["author"], prompt: script(refuseCode) }),
      ],
    });
    await runner.run({ plan_id: planId, subtask_id: "author" });
    const other = await peerRunner();
    const refusedAuthor = await other.run({ plan_id: planId, subtask_id: "author", prompt: script(refuseCode) });
    const rerouteTarget = (refusedAuthor.error?.suggested_alternatives ?? []).find((entry) => catalogVendorOf(entry.model) === "google");
    expect(rerouteTarget).toBeDefined();
    const actual = await other.run({ plan_id: planId, subtask_id: "author", harness: rerouteTarget!.harness, model: rerouteTarget!.model, prompt: script(say("redone")) });
    expect(actual.status).toBe("completed");
    // The peer's own ledger writes are flushed before anyone else reads the plan.
    await other.getPersistedPlan(planId);
    return { authorJobId: actual.job_id };
  }

  it("avoids the vendor of the persisted newer producer attempt, not only the older local completion, for a review refusal", async () => {
    await reroutedAuthorPlan("producer");
    // `runner` only knows the author's first (anthropic) completion; the persisted newer attempt ran on Google.
    const refused = await runner.run({ plan_id: "producer", subtask_id: "review" });
    expect(refused.error?.code).toBe("CONTENT_REFUSAL");
    const vendors = (refused.error?.suggested_alternatives ?? []).map((entry) => catalogVendorOf(entry.model));
    expect(vendors).not.toContain("google");
    expect(vendors).not.toContain("anthropic");
  });

  it("fails closed when the actual producer's metadata cannot be read: no reroute is suggested", async () => {
    const { authorJobId } = await reroutedAuthorPlan("producer-gone");
    await rm(join(root, "runs", authorJobId), { recursive: true, force: true });
    const refused = await runner.run({ plan_id: "producer-gone", subtask_id: "review" });
    expect(refused.error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop", suggested_alternatives: [] });
  });

  describe("a refused attempt whose meta.json was deleted", () => {
    async function refusedByPeer(planId: string) {
      runner.savePlan({ plan_id: planId, cwd: repo, items: [readonlyItem("scan", { prompt: script(say("fine")) })] });
      await runner.run({ plan_id: planId, subtask_id: "scan" });
      const other = await peerRunner();
      const refused = await other.run({ plan_id: planId, subtask_id: "scan", prompt: script(refuseCode) });
      expect(refused.error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "reroute_independent_once" });
      await other.getPersistedPlan(planId);
      await rm(join(root, "runs", refused.job_id, "meta.json"));
      return refused;
    }

    it("still applies the refusal gate from the ledger's refusal marker, and keeps the one allowed reroute", async () => {
      const refused = await refusedByPeer("meta-gone");
      // `runner` caches only the older completion and cannot read the latest attempt's metadata any more.
      await expect(runner.run({ plan_id: "meta-gone", subtask_id: "scan", prompt: script(say("again")) }))
        .rejects.toMatchObject({ code: "CONTENT_REFUSAL", retry_same_model: false });
      expect(runner.listJobs({ planId: "meta-gone" })).toHaveLength(1);
      const state = (await runner.getPersistedPlan("meta-gone"))?.nodes.scan.state;
      expect(state?.refusal).toMatchObject({ job_id: refused.job_id, safe_to_reroute: true, remediation: "reroute_independent_once" });
      const [alternative] = refused.error?.suggested_alternatives ?? [];
      const rerouted = await runner.run({
        plan_id: "meta-gone", subtask_id: "scan", harness: alternative.harness, model: alternative.model, prompt: script(say("ok")),
      });
      expect(rerouted.status).toBe("completed");
      expect((await runner.getPersistedPlan("meta-gone"))?.nodes.scan.state).toMatchObject({ refusal_reroutes: 1 });
      expect((await runner.getPersistedPlan("meta-gone"))?.nodes.scan.state.refusal).toBeUndefined();
    });

    it("fails closed when neither the metadata nor a refusal marker nor a completed status proves the latest attempt was no refusal", async () => {
      await refusedByPeer("meta-gone-unmarked");
      const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
      await ledger.updatePlan("meta-gone-unmarked", (plan) => {
        delete plan.nodes.scan.state.refusal;
      });
      await expect(runner.run({ plan_id: "meta-gone-unmarked", subtask_id: "scan", prompt: script(say("again")) }))
        .rejects.toMatchObject({ code: "CONCURRENCY_LIMIT", message: expect.stringContaining("cannot be read") });
      expect(runner.listJobs({ planId: "meta-gone-unmarked" })).toHaveLength(1);
    });
  });

  describe("a review's refusal reroute avoids the vendor of the exact artifact the reviewer saw", () => {
    const SLOW_REFUSAL = script(`setTimeout(() => { process.stderr.write(${JSON.stringify(CYBER_REFUSAL)}); process.exit(1); }, 600);`);

    /** author on claude (anthropic) -> refused and re-run on a Google route by a peer -> a review starts and sees THAT artifact. */
    async function reviewOfGoogleArtifact(planId: string) {
      runner.savePlan({
        plan_id: planId, cwd: repo,
        items: [
          readonlyItem("author", { prompt: script(say("draft")) }),
          readonlyItem("review", { task_type: "review", depends_on: ["author"], prompt: SLOW_REFUSAL }),
        ],
      });
      await runner.run({ plan_id: planId, subtask_id: "author" });
      const other = await peerRunner();
      const refusedAuthor = await other.run({ plan_id: planId, subtask_id: "author", prompt: script(refuseCode) });
      const target = (refusedAuthor.error?.suggested_alternatives ?? []).find((entry) => catalogVendorOf(entry.model) === "google");
      expect(target).toBeDefined();
      const google = await other.run({ plan_id: planId, subtask_id: "author", harness: target!.harness, model: target!.model, prompt: script(say("redone")) });
      expect(google.status).toBe("completed");
      await other.getPersistedPlan(planId);
      const review = await runner.run({ plan_id: planId, subtask_id: "review", async: true });
      return { reviewJobId: review.job_id, googleAuthorJobId: google.job_id, googleModel: target!.model };
    }

    const refusalOf = async (jobId: string) => (await waitFor(() => {
      const job = runner.getJob(jobId);
      return job && job.status !== "queued" && job.status !== "running" ? job : undefined;
    }, "review refusal")).error;

    it("(a) keeps avoiding it when the author completed a NEW attempt on another vendor while the review was running", async () => {
      const { reviewJobId, googleAuthorJobId } = await reviewOfGoogleArtifact("mid-review");
      const reviewed = (await runner.getPersistedPlan("mid-review"))?.nodes.review.state;
      expect(reviewed?.latest_job_id).toBe(reviewJobId);
      // The author completes a newer attempt on its planned (anthropic) route while the reviewer is still working.
      const newer = await runner.run({ plan_id: "mid-review", subtask_id: "author", prompt: script(say("newer")) });
      expect(newer.status).toBe("completed");
      const error = await refusalOf(reviewJobId);
      expect(error?.code).toBe("CONTENT_REFUSAL");
      const vendors = (error?.suggested_alternatives ?? []).map((entry) => catalogVendorOf(entry.model));
      // Without the recorded route of the reviewed job, only the newer (anthropic) attempt would be avoided and google would be offered.
      expect(vendors).not.toContain("google");
      expect(vendors).not.toContain("anthropic");
      expect(googleAuthorJobId).not.toBe(newer.job_id);
    });

    it("(b) forbids any reroute when the catalog binding changed after the author run, so independence cannot be proven", async () => {
      // Control: the same review refusal with an unchanged catalog still offers an independent route.
      const control = await reviewOfGoogleArtifact("binding-control");
      expect((await refusalOf(control.reviewJobId))?.remediation).toBe("reroute_independent_once");
      const { reviewJobId, googleModel } = await reviewOfGoogleArtifact("binding-changed");
      const bound = new ConfigManager({ defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"), userPath: join(root, "override.toml") });
      // The model that produced the reviewed artifact (a Google route at run time) is now bound to another vendor family.
      await writeFile(join(root, "override.toml"),
        `${RUNNER_DEFAULTS}\n[models.${JSON.stringify(googleModel)}]\nvendor_family = "openai"\n`);
      expect(bound.load().models[googleModel]?.vendor_family).toBe("openai");
      const error = await refusalOf(reviewJobId);
      expect(error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop", suggested_alternatives: [] });
    });
  });

  it("records the vendor an author ran on at launch, so a catalog rebinding before the review starts cannot rewrite who produced the artifact", async () => {
    runner.savePlan({
      plan_id: "rebound", cwd: repo,
      items: [
        readonlyItem("author", { prompt: script(say("done")) }),
        readonlyItem("review", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: script(say(verdict("approve"))) }),
      ],
    });
    const author = await runner.run({ plan_id: "rebound", subtask_id: "author" });
    expect(author.status).toBe("completed");
    const launchVendor = catalogVendorOf(BASE.model);
    expect(launchVendor).toBeDefined();
    expect((author as JobRecord & { resolved_vendor?: string }).resolved_vendor).toBe(launchVendor);
    // The author's model is rebound to another vendor family AFTER it completed and BEFORE the review starts.
    const rebound = launchVendor === "openai" ? "google" : "openai";
    await writeFile(join(root, "override.toml"),
      `${RUNNER_DEFAULTS}\n[models.${JSON.stringify(BASE.model)}]\nvendor_family = "${rebound}"\n`);
    const review = await runner.run({ plan_id: "rebound", subtask_id: "review" });
    expect(review.status).toBe("completed");
    const reviewed = (await runner.getPersistedPlan("rebound"))?.nodes.review.state.reviewed_upstream?.author;
    expect(reviewed).toMatchObject({ job_id: author.job_id, model: BASE.model, vendor: launchVendor });
    expect(reviewed?.vendor).not.toBe(rebound);
  });

  it("keeps the round of a peer reviewer when another peer's admission is refused after both reserved it (1-round cap)", async () => {
    await runner.shutdown();
    runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 1\nmax_queue_size = 0");
    const hold = script(`${STREAM_MARKER}\nsetTimeout(() => {}, 1200);` + say(verdict("approve")));
    runner.savePlan({
      plan_id: "peers", cwd: repo,
      items: [
        readonlyItem("author", { prompt: script(say("done")) }),
        readonlyItem("r1", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: hold }),
        readonlyItem("r2", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: hold }),
      ],
    });
    await runner.run({ plan_id: "peers", subtask_id: "author" });
    // The first reservation is slow, so the second peer passes its first capacity check before the first is queued; both then
    // reserve the same artifact version, and only one of them is admitted.
    const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
    const reserve = ledger.reserveReviewRound.bind(ledger);
    vi.spyOn(ledger, "reserveReviewRound").mockImplementation(async (...args) => {
      await delay(200);
      return reserve(...args);
    });
    const attempts = await Promise.allSettled(["r1", "r2"].map((id) => runner.run({ plan_id: "peers", subtask_id: id, async: true })));
    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(({ status }) => status === "rejected")).toHaveLength(1);
    // The refused peer gave back only its own hold: the admitted peer's version is still reserved under the 1-round cap.
    const plan = await runner.getPersistedPlan("peers");
    expect(plan?.review_rounds?.author?.versions).toHaveLength(1);
    expect((await runner.getPlanProgress("peers"))?.review_rounds?.author).toMatchObject({ round: 1, max_rounds: 1 });
  });

  describe("review round reservation under a 1-round cap", () => {
    async function oneRoundRunner() {
      await runner.shutdown();
      runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 1\nmax_queue_size = 1");
    }
    const hold = script(`${STREAM_MARKER}\nsetTimeout(() => {}, 1200);` + say(verdict("approve")));
    const savePeers = (planId: string) => runner.savePlan({
      plan_id: planId, cwd: repo,
      items: [
        readonlyItem("author", { prompt: script(say("done")) }),
        readonlyItem("r1", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: hold }),
        readonlyItem("r2", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: hold }),
      ],
    });
    const planOf = async (planId: string) => (await runner.getPersistedPlan(planId))!;

    it("claims the queue slot before writing: two concurrent reviewers never both reserve on the strength of one free slot", async () => {
      await oneRoundRunner();
      savePeers("claim-race");
      await runner.run({ plan_id: "claim-race", subtask_id: "author" });
      // A running job fills the only slot; one place remains in the queue.
      runner.savePlan({ plan_id: "claim-busy", cwd: repo, items: [readonlyItem("busy", { prompt: hold })] });
      await runner.run({ plan_id: "claim-busy", subtask_id: "busy", async: true });
      const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
      const reserve = ledger.reserveReviewRound.bind(ledger);
      vi.spyOn(ledger, "reserveReviewRound").mockImplementation(async (...args) => {
        await delay(150);
        return reserve(...args);
      });
      const attempts = await Promise.allSettled(["r1", "r2"].map((id) => runner.run({ plan_id: "claim-race", subtask_id: id, async: true })));
      const rejected = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === "rejected");
      expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      // The loser was turned away by the claimed slot BEFORE it touched the ledger: only one reservation was ever written.
      expect(rejected[0].reason).toMatchObject({ code: "QUEUE_FULL" });
      expect(ledger.reserveReviewRound).toHaveBeenCalledTimes(1);
    });

    it("never leaves refused: true behind when a rolled-back reservation of version A turned version B away", async () => {
      await oneRoundRunner();
      savePeers("rollback-refused");
      const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
      await runner.run({ plan_id: "rollback-refused", subtask_id: "author" });
      // Version A is reserved (and held by a job that is later rolled back); version B arrives while it is held and is refused.
      const a = await ledger.reserveReviewRound("rollback-refused", "author", "job-a||", 1, { jobId: "job-a" });
      expect(a).toMatchObject({ exhausted: false, held: true });
      const b = await ledger.reserveReviewRound("rollback-refused", "author", "job-b||", 1, { jobId: "job-b" });
      expect(b).toMatchObject({ exhausted: true, reason: "round_cap" });
      expect((await planOf("rollback-refused")).review_rounds?.author.refused).toBe(true);
      // Rolling A back must recompute the exhaustion: B is not exhausted by a reservation that no longer exists.
      await ledger.releaseReviewRound("rollback-refused", "author", "job-a||", "job-a", 1);
      expect((await planOf("rollback-refused")).review_rounds?.author).toMatchObject({ versions: [] });
      expect((await planOf("rollback-refused")).review_rounds?.author.refused).toBeUndefined();
      expect((await runner.getPlanProgress("rollback-refused"))?.review_exhausted ?? []).toEqual([]);
      const retry = await ledger.reserveReviewRound("rollback-refused", "author", "job-b||", 1, { jobId: "job-b" });
      expect(retry).toMatchObject({ exhausted: false, added: true });
    });

    it("keeps refused: true when the cap really is spent by a committed round after another version's rollback", async () => {
      await oneRoundRunner();
      savePeers("committed-refused");
      const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
      await runner.run({ plan_id: "committed-refused", subtask_id: "author" });
      await ledger.reserveReviewRound("committed-refused", "author", "job-a||", 1, { jobId: "job-a" });
      await ledger.reserveReviewRound("committed-refused", "author", "job-b||", 1, { jobId: "job-b" });
      // Releasing an unrelated hold changes nothing: A still holds the only round.
      await ledger.releaseReviewRound("committed-refused", "author", "job-b||", "job-b", 1);
      expect((await planOf("committed-refused")).review_rounds?.author).toMatchObject({ versions: ["job-a||"], refused: true });
    });

    it("gives the claim and the reservation back when client_request_id deduplication returns an existing job", async () => {
      await oneRoundRunner();
      await runner.shutdown();
      runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 2\nmax_queue_size = 4");
      savePeers("dedup");
      await runner.run({ plan_id: "dedup", subtask_id: "author" });
      const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
      const reserve = ledger.reserveReviewRound.bind(ledger);
      vi.spyOn(ledger, "reserveReviewRound").mockImplementation(async (...args) => {
        await delay(120);
        return reserve(...args);
      });
      const request = { plan_id: "dedup", subtask_id: "r1", client_request_id: "dedup-r1", async: true } as const;
      // Two identical requests race: both reserve a round (the second holds the same version), only one job is ever queued.
      const [first, second] = await Promise.all([runner.run(request), runner.run(request)]);
      expect(second.job_id).toBe(first.job_id);
      expect(runner.listJobs({ planId: "dedup" }).filter((job) => job.subtask_id === "r1")).toHaveLength(1);
      // The deduplicated admission's own reservation is gone: exactly one holder (the queued job) remains, and no slot stays claimed.
      const plan = await planOf("dedup");
      const holders = Object.values(plan.review_rounds?.author.holders ?? {}).flat();
      expect(holders).toEqual([first.job_id]);
      expect((runner as unknown as { admissionClaims: Set<unknown> }).admissionClaims.size).toBe(0);
      expect(plan.review_rounds?.author.refused).toBeUndefined();
      // The queued reviewer's round is intact: the peer reviewer of the same version is still welcome, a new version is not.
      await runner.run({ plan_id: "dedup", subtask_id: "r2", async: true });
      await runner.cancelJob(first.job_id);
    });
  });

  describe("a concurrent client_request_id duplicate joins the original before any capacity check or review-round reservation", () => {
    const hold = script(`${STREAM_MARKER}\nsetTimeout(() => {}, 1200);` + say(verdict("approve")));
    const savePeers = (planId: string) => runner.savePlan({
      plan_id: planId, cwd: repo,
      items: [
        readonlyItem("author", { prompt: script(say("done")) }),
        readonlyItem("busy", { prompt: hold }),
        readonlyItem("r1", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: hold }),
        readonlyItem("r2", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: hold }),
      ],
    });
    const slowReservations = (delayMs: number) => {
      const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
      const reserve = ledger.reserveReviewRound.bind(ledger);
      return vi.spyOn(ledger, "reserveReviewRound").mockImplementation(async (...args) => {
        await delay(delayMs);
        return reserve(...args);
      });
    };

    it("deduplicates onto the original instead of QUEUE_FULL when the original holds the last queue slot", async () => {
      await runner.shutdown();
      runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 1\nmax_queue_size = 1");
      savePeers("last-slot");
      await runner.run({ plan_id: "last-slot", subtask_id: "author" });
      await runner.run({ plan_id: "last-slot", subtask_id: "busy", async: true }); // fills the only running slot
      const reserve = slowReservations(120);
      const request = { plan_id: "last-slot", subtask_id: "r1", client_request_id: "last-slot-r1", async: true } as const;
      const attempts = await Promise.allSettled([runner.run(request), runner.run(request), runner.run(request)]);
      expect(attempts.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      const ids = attempts.map((attempt) => (attempt as PromiseFulfilledResult<JobRecord>).value.job_id);
      expect(new Set(ids).size).toBe(1);
      expect(runner.listJobs({ planId: "last-slot" }).filter((job) => job.subtask_id === "r1")).toHaveLength(1);
      // Only the original ever reserved a round.
      expect(reserve).toHaveBeenCalledTimes(1);
      await runner.cancelJob(ids[0]);
    });

    it("never lets a duplicate hold a queue slot or a review round that an independent reviewer needs", async () => {
      await runner.shutdown();
      runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 1\nmax_queue_size = 2");
      savePeers("peer-needs-slot");
      await runner.run({ plan_id: "peer-needs-slot", subtask_id: "author" });
      await runner.run({ plan_id: "peer-needs-slot", subtask_id: "busy", async: true });
      const reserve = slowReservations(120);
      const claims = (runner as unknown as { admissionClaims: Set<unknown> }).admissionClaims;
      const request = { plan_id: "peer-needs-slot", subtask_id: "r1", client_request_id: "peer-r1", async: true } as const;
      const original = runner.run(request);
      const duplicate = runner.run(request);
      // While the original reserves, the duplicate has claimed nothing: exactly one slot is held, and the peer reviewer fits the other.
      await waitFor(() => claims.size === 1 ? true : undefined, "the original's queue claim");
      await delay(60);
      expect(claims.size).toBe(1);
      const peer = await runner.run({ plan_id: "peer-needs-slot", subtask_id: "r2", async: true });
      const [first, second] = await Promise.all([original, duplicate]);
      expect(second.job_id).toBe(first.job_id);
      expect(peer.job_id).not.toBe(first.job_id);
      expect(claims.size).toBe(0);
      // One reservation for the original and one for the peer reviewer: the duplicate never reserved a round of its own.
      expect(reserve).toHaveBeenCalledTimes(2);
      await Promise.all([runner.cancelJob(first.job_id), runner.cancelJob(peer.job_id)]);
    });

    it("still refuses a duplicate id that carries a different payload", async () => {
      await runner.shutdown();
      runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 1\nmax_queue_size = 1");
      savePeers("conflict");
      await runner.run({ plan_id: "conflict", subtask_id: "author" });
      const first = runner.run({ plan_id: "conflict", subtask_id: "r1", client_request_id: "same-id", async: true });
      const other = runner.run({ plan_id: "conflict", subtask_id: "r2", client_request_id: "same-id", async: true });
      const settled = await Promise.allSettled([first, other]);
      expect(settled[0].status).toBe("fulfilled");
      expect(settled[1]).toMatchObject({ status: "rejected", reason: { code: "IDEMPOTENCY_CONFLICT" } });
      await runner.cancelJob((settled[0] as PromiseFulfilledResult<JobRecord>).value.job_id);
    });
  });

  describe("a synchronous client_request_id duplicate does not hold the admission gate while it waits for the job", () => {
    const LONG_JOB = script("setTimeout(() => {}, 2500);" + say("done"));
    const TIMED_OUT = Symbol("timed out");
    /** Resolves with the call's record, or TIMED_OUT when it is still waiting after a window far shorter than the job. */
    const settlesQuickly = (call: Promise<JobRecord>): Promise<JobRecord | typeof TIMED_OUT> =>
      Promise.race([call, delay(900).then((): typeof TIMED_OUT => TIMED_OUT)]);

    it("returns the job_id of a concurrent async duplicate at once, while a sync duplicate is still waiting", async () => {
      const request = { cwd: repo, ...BASE, mode: "readonly", prompt: LONG_JOB, client_request_id: "mixed-dup" } as const;
      const original = await runner.run({ ...request, async: true });
      const syncDuplicate = runner.run(request);
      await delay(100);
      const asyncDuplicate = await settlesQuickly(runner.run({ ...request, async: true }));
      expect(asyncDuplicate).not.toBe(TIMED_OUT);
      expect((asyncDuplicate as JobRecord).job_id).toBe(original.job_id);
      expect(runner.getJob(original.job_id)?.status).not.toBe("completed");
      await runner.cancelJob(original.job_id);
      await expect(syncDuplicate).resolves.toMatchObject({ job_id: original.job_id });
    });

    it("does the same when the duplicate arrives after the plan was evicted from memory", async () => {
      runner.savePlan({ plan_id: "evicted-gate", cwd: repo, items: [readonlyItem("scan", { prompt: LONG_JOB })] });
      const request = { plan_id: "evicted-gate", subtask_id: "scan", client_request_id: "evicted-dup" } as const;
      const original = await runner.run({ ...request, async: true });
      (runner as unknown as { plans: Map<string, unknown> }).plans.delete("evicted-gate");
      const syncDuplicate = runner.run(request);
      await delay(100);
      const asyncDuplicate = await settlesQuickly(runner.run({ ...request, async: true }));
      expect(asyncDuplicate).not.toBe(TIMED_OUT);
      expect((asyncDuplicate as JobRecord).job_id).toBe(original.job_id);
      await runner.cancelJob(original.job_id);
      await expect(syncDuplicate).resolves.toMatchObject({ job_id: original.job_id });
    });
  });

  it("refuses a full queue before reserving any review round", async () => {
    await runner.shutdown();
    runner = await makeRunner("max_review_rounds = 1\nmax_concurrency = 1\nmax_queue_size = 0");
    const hold = script(`${STREAM_MARKER}\nsetTimeout(() => {}, 1200);` + say(verdict("approve")));
    runner.savePlan({
      plan_id: "full", cwd: repo,
      items: [
        readonlyItem("author", { prompt: script(say("done")) }),
        readonlyItem("busy", { prompt: hold }),
        readonlyItem("r1", { task_type: "review", output: "verdict", depends_on: ["author"], prompt: script(say(verdict("approve"))) }),
      ],
    });
    await runner.run({ plan_id: "full", subtask_id: "author" });
    await runner.run({ plan_id: "full", subtask_id: "busy", async: true });
    const reserve = vi.spyOn((runner as unknown as { planLedger: PlanLedger }).planLedger, "reserveReviewRound");
    await expect(runner.run({ plan_id: "full", subtask_id: "r1", async: true })).rejects.toMatchObject({ code: "QUEUE_FULL" });
    expect(reserve).not.toHaveBeenCalled();
    expect((await runner.getPersistedPlan("full"))?.review_rounds?.author?.versions ?? []).toEqual([]);
  });

  it("persists evidence_only_inputs from a public preview and lets auto_advance start a repair that reads a request_changes verdict", async () => {
    const preview = buildPlanPreview({
      config: CATALOG, auto_advance: true,
      subtasks: [
        { id: "author", title: "Author", task_type: "implementation", prompt: script(writeFileCode("feature.txt", "0") + say("done")) },
        {
          id: "review", title: "Review", task_type: "review", depends_on: ["author"], output: "verdict",
          prompt: script(say(verdict("request_changes", [{ description: "Handle the empty case.", severity: "high", requirement_id: "R1" }]))),
        },
        {
          id: "fix", title: "Fix", task_type: "implementation", depends_on: ["author"], inputs: [{ from: "review", part: "structured" }],
          prompt: script(writeFileCode("feature.txt", "1") + say("fixed")),
        },
        { id: "gated", title: "Gated", task_type: "codebase_qa", depends_on: ["review"], prompt: script(say("never")) },
        // Reads the repair: the stale request_changes verdict behind the evidence edge must not gate it again.
        { id: "after", title: "After", task_type: "codebase_qa", depends_on: ["fix"], prompt: script(say("post-repair downstream")) },
      ],
    });
    expect(preview.items.find((entry) => entry.id === "fix")).toMatchObject({ evidence_only_inputs: ["review"] });
    await runner.savePlanDurable({ ...preview, plan_id: "e2e-repair", cwd: repo });
    expect((await runner.getPersistedPlan("e2e-repair"))?.nodes.fix.evidence_only_inputs).toEqual(["review"]);
    // The evidence edge never needs an approval: the progress view lists the repair as ready once the verdict is in, the gated node is not.
    await runner.run({ plan_id: "e2e-repair", subtask_id: "author" });
    const fixJob = await waitFor(() => runner.listJobs({ planId: "e2e-repair" }).find((job) => job.subtask_id === "fix" && job.status === "completed"), "auto_advance repair");
    expect(fixJob.status).toBe("completed");
    expect(invocations.at(-1)?.prompt).toContain("Handle the empty case.");
    const progress = await runner.getPlanProgress("e2e-repair");
    expect(progress?.blocked.gated?.join(" ")).toContain("request_changes");
    expect(runner.listJobs({ planId: "e2e-repair" }).some((job) => job.subtask_id === "gated")).toBe(false);
    // The post-repair downstream node is ready by the progress view AND may start: both use the same edge semantics.
    expect(progress?.ready).toContain("after");
    const afterJob = await waitFor(() => runner.listJobs({ planId: "e2e-repair" }).find((job) => job.subtask_id === "after" && job.status === "completed"), "post-repair downstream node");
    expect(afterJob.status).toBe("completed");
    expect(invocations.at(-1)?.prompt).toContain("post-repair downstream");
  });

  it("refuses to re-review a shared checkout whose recorded fingerprint can no longer be read", async () => {
    runner.savePlan({
      plan_id: "rereview", cwd: repo,
      items: [
        writeItem("author", { isolation: "shared", prompt: script(writeFileCode("tracked.txt", "two\n") + say("done")) }),
        readonlyItem("review", { role: "spec_review", depends_on: ["author"], output: "verdict", prompt: script(say(verdict("approve"))) }),
      ],
    });
    const author = await runner.run({ plan_id: "rereview", subtask_id: "author" });
    // A review that already recorded the checkout's fingerprint (seeded directly, so the test does not depend on a live snapshot).
    const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
    await ledger.updateNode("rereview", "review", {
      status: "completed", contract: "valid", verdict_decision: "approve",
      reviewed_upstream: { author: { job_id: author.job_id, artifact_fingerprint: "recorded-tree" } },
    });
    // A broken checkout is not a non-repository: the earlier fingerprint cannot be re-read, so the re-review fails closed.
    await rm(join(repo, ".git"), { recursive: true, force: true });
    await expect(runner.run({ plan_id: "rereview", subtask_id: "review" })).rejects.toMatchObject({
      code: "DEPENDENCY_PENDING", message: expect.stringContaining("fingerprint of author cannot be read"),
    });
    // An unreadable (garbage) .git behaves the same.
    await writeFile(join(repo, ".git"), "gitdir: /nonexistent/place\n");
    await expect(runner.run({ plan_id: "rereview", subtask_id: "review" })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING" });
  });

  it("keeps failing closed for an unreadable checkout once a re-review was queued, which wipes the review's own recorded fingerprint", async () => {
    runner.savePlan({
      plan_id: "queued-rereview", cwd: repo,
      items: [
        writeItem("author", { isolation: "shared", prompt: script(writeFileCode("tracked.txt", "two\n") + say("done")) }),
        readonlyItem("review", { role: "spec_review", depends_on: ["author"], output: "verdict", prompt: script(say(verdict("approve"))) }),
      ],
    });
    const author = await runner.run({ plan_id: "queued-rereview", subtask_id: "author" });
    // The first review really ran against the live checkout, so its round (with the fingerprint) is in the durable history.
    const first = await runner.run({ plan_id: "queued-rereview", subtask_id: "review" });
    expect(first.status).toBe("completed");
    const firstPlan = await runner.getPersistedPlan("queued-rereview");
    expect(firstPlan?.nodes.review.state.reviewed_upstream?.author?.artifact_fingerprint).toEqual(expect.any(String));
    // Queueing the next attempt wipes `reviewed_upstream` from the node state; only `review_rounds` still remembers the fingerprint.
    const ledger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
    await ledger.updatePlan("queued-rereview", (plan) => {
      const { reviewed_upstream: _wiped, ...rest } = plan.nodes.review.state;
      plan.nodes.review.state = { ...rest, status: "queued" };
    });
    const queued = await runner.getPersistedPlan("queued-rereview");
    expect(queued?.nodes.review.state.reviewed_upstream).toBeUndefined();
    expect(queued?.review_rounds?.author?.versions.some((version) => version.split("|")[2])).toBe(true);
    expect(author.status).toBe("completed");
    await rm(join(repo, ".git"), { recursive: true, force: true });
    await expect(runner.run({ plan_id: "queued-rereview", subtask_id: "review" })).rejects.toMatchObject({
      code: "DEPENDENCY_PENDING", message: expect.stringContaining("fingerprint of author cannot be read"),
    });
    await writeFile(join(repo, ".git"), "gitdir: /nonexistent/place\n");
    await expect(runner.run({ plan_id: "queued-rereview", subtask_id: "review" })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING" });
  });

  it("re-reads the plan membership after resolving the saved host vendor, so a job that joined meanwhile is in the response", async () => {
    runner.savePlan({
      plan_id: "join-late", cwd: repo,
      items: [
        readonlyItem("a", { prompt: script(say("a")) }),
        readonlyItem("late", { prompt: script(`${STREAM_MARKER}\nsetTimeout(() => {}, 400);` + say("late")) }),
      ],
    });
    await runner.run({ plan_id: "join-late", subtask_id: "a" });
    vi.spyOn(runner as unknown as { savedHostVendor: () => Promise<undefined> }, "savedHostVendor").mockImplementation(async () => {
      await delay(250);
      return undefined;
    });
    const waiting = runner.waitForStatusDetailed({ planId: "join-late", until: "quorum", waitMs: 6_000, stragglerGraceSec: 0 });
    await delay(40);
    await runner.run({ plan_id: "join-late", subtask_id: "late", async: true });
    const result = await waiting;
    expect(result.wakeReason).toBe("all_terminal");
    expect(result.jobs.map((job) => job.subtask_id).sort()).toEqual(["a", "late"]);
    expect(result.jobs.every((job) => job.status === "completed")).toBe(true);
  });

  it("rejects a quorum wait when a writer joins during the saved host vendor resolution, and honours an abort during it", async () => {
    runner.savePlan({
      plan_id: "join-writer", cwd: repo,
      items: [readonlyItem("a", { prompt: script(say("a")) }), writeItem("w", { prompt: script(say("w")) })],
    });
    await runner.run({ plan_id: "join-writer", subtask_id: "a" });
    vi.spyOn(runner as unknown as { savedHostVendor: () => Promise<undefined> }, "savedHostVendor").mockImplementation(async () => {
      await delay(250);
      return undefined;
    });
    const waiting = runner.waitForStatusDetailed({ planId: "join-writer", until: "quorum", waitMs: 6_000, stragglerGraceSec: 0 });
    const settled = waiting.then(() => "resolved", (error: { code?: string }) => error.code);
    await delay(40);
    await runner.run({ plan_id: "join-writer", subtask_id: "w", async: true });
    expect(await settled).toBe("INVALID_INPUT");
  });

  it("honours an abort that arrives while the saved host vendor is resolved, rejecting with exactly the caller's reason", async () => {
    // A readonly-only plan: nothing but the abort can end this wait early, and no write job can make it fail for another reason.
    runner.savePlan({
      plan_id: "abort-quorum", cwd: repo,
      items: [readonlyItem("a", { prompt: script(say("a")) }), readonlyItem("b", { prompt: script(say("b")) })],
    });
    await runner.run({ plan_id: "abort-quorum", subtask_id: "a" });
    vi.spyOn(runner as unknown as { savedHostVendor: () => Promise<undefined> }, "savedHostVendor").mockImplementation(async () => {
      await delay(250);
      return undefined;
    });
    const controller = new AbortController();
    const reason = new Error("the caller gave up");
    const startedAt = Date.now();
    const settled = runner.waitForStatusDetailed({ planId: "abort-quorum", until: "quorum", waitMs: 6_000, signal: controller.signal })
      .then(() => ({ resolved: true as const }), (error: unknown) => ({ resolved: false as const, error }));
    await delay(40);
    controller.abort(reason);
    const outcome = await settled;
    expect(outcome).toEqual({ resolved: false, error: reason });
    expect((outcome as { error: unknown }).error).toBe(reason);
    // It stopped right after the saved host vendor was resolved, not after the 6s wait.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it("never reports a quorum wake for an empty plan with no completions", async () => {
    runner.savePlan({ plan_id: "empty-quorum", cwd: repo, items: [readonlyItem("a", { prompt: script(say("a")) })] });
    const result = await runner.waitForStatusDetailed({ planId: "empty-quorum", until: "quorum", waitMs: 200, stragglerGraceSec: 0 });
    expect(result.jobs).toEqual([]);
    expect(result.wakeReason).not.toBe("quorum");
    expect(result.quorum?.completed_count ?? 0).toBe(0);
  });

  /** The buffered write job's checkout probe with a 10s activity window, and the extension decision it feeds. */
  function writeProgressHarness(scope?: string[]) {
    const state = {
      record: { job_id: "probe-job", ...(scope ? { scope } : {}) }, progressDigest: undefined as string | undefined,
      progressFiles: undefined as unknown, lastProductiveAt: undefined as number | undefined,
    };
    const probe = () => (runner as unknown as {
      probeWriteProgress: (state: unknown, worktree: () => undefined, cwd: () => string, top: string, epoch: number) => Promise<void>;
    }).probeWriteProgress(state, () => undefined, () => repo, repo, 0);
    const decide = () => {
      const clock = performance.now();
      return evaluateDeadline(
        {
          outputMode: "buffered", softSec: 10, hardSec: 1_000, idleSec: 0, autoExtend: true, strict: false, chunkSec: 10, windowSec: 10,
          extensionGate: { startedAt: clock - 11 * SECOND, maxExtensions: 4, lastProductiveAt: () => state.lastProductiveAt },
        },
        { softDeadline: clock - 1, hardDeadline: clock + 900 * SECOND, lastStderrAt: clock, progressCounterAvailable: false },
        { now: clock },
      );
    };
    const edit = async (file: string, ageSec: number) => {
      const target = join(repo, file);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, `edited ${Math.random()}\n`);
      const when = new Date(Date.now() - ageSec * SECOND);
      await utimes(target, when, when);
    };
    return { probe, decide, edit };
  }

  it("does not date an edit found late as fresh progress: a 99s-old edit in a 10s activity window never extends the job", async () => {
    const { probe, decide, edit } = writeProgressHarness();
    await probe(); // the baseline taken at spawn
    await edit("stale.txt", 99);
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    // Control: an edit made right now is verified progress and does extend the job.
    await edit("fresh.txt", 0);
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  });

  it("compares the checkout path by path: a file that was already dirty at the last probe never dates a 99s-old edit elsewhere as fresh", async () => {
    const { probe, decide, edit } = writeProgressHarness();
    await edit("already-dirty.txt", 0); // dirty (and fresh by mtime) before the baseline
    await probe();
    await edit("stale.txt", 99); // the only path that changed since the baseline, edited 99s ago
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    // A touch of the already-dirty path with identical content is no edit either.
    const touched = new Date();
    await utimes(join(repo, "already-dirty.txt"), touched, touched);
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    // Control: really changing that path now is progress.
    await writeFile(join(repo, "already-dirty.txt"), "new content\n");
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  });

  it("only counts edits inside the subtask's declared scope as progress", async () => {
    const { probe, decide, edit } = writeProgressHarness(["src/**"]);
    await probe();
    await edit("docs/outside.md", 0); // fresh, but outside the declared scope
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    await edit("src/inside.ts", 0);
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  });

  it("never counts a touch of an unchanged file over 1 MiB as progress, but does count a real write to it", async () => {
    const { probe, decide } = writeProgressHarness();
    const big = join(repo, "big.bin");
    await writeFile(big, Buffer.alloc(2 * 1024 * 1024, 7));
    const old = new Date(Date.now() - 99 * SECOND);
    await utimes(big, old, old);
    await probe(); // the baseline: the large file is already dirty
    const touched = new Date();
    await utimes(big, touched, touched); // fresh mtime and ctime, identical content
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    // Control: the same size with one changed byte is a real edit.
    const edited = Buffer.alloc(2 * 1024 * 1024, 7);
    edited[1024 * 1024 + 5] = 9;
    await writeFile(big, edited);
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  });

  const MIB = 1024 * 1024;
  /** A sparse file of the given size (cheap to create, still streamed in full when hashed). */
  const sparseFile = async (relative: string, size: number, ageSec = 0) => {
    const target = join(repo, relative);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, "");
    await truncate(target, size);
    const when = new Date(Date.now() - ageSec * SECOND);
    await utimes(target, when, when);
  };
  /** Counts the bytes read from files whose name contains `marker` while `run` executes. */
  const countBytesRead = async (marker: string, run: () => Promise<void>): Promise<number> => {
    const realOpen = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
    let bytes = 0;
    vi.mocked(open).mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (!String(args[0]).includes(marker)) return handle;
      const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
      (handle as { read: unknown }).read = async (...readArgs: unknown[]) => {
        const result = await read(...readArgs);
        bytes += result.bytesRead;
        return result;
      };
      return handle;
    }) as typeof open);
    try {
      await run();
    } finally {
      vi.mocked(open).mockImplementation(realOpen as typeof open);
    }
    return bytes;
  };

  it("never reads more than the 128 MiB fingerprint budget: five 32 MiB files cost exactly four files' worth of bytes", async () => {
    for (let index = 1; index <= 5; index++) await sparseFile(`budget-${index}.bin`, 32 * MIB);
    let files: Awaited<ReturnType<typeof changedFileStates>>;
    const bytes = await countBytesRead("budget-", async () => { files = await changedFileStates(repo, repo, "budget-job"); });
    expect(bytes).toBe(128 * MIB);
    const modes = [...files!.values()].map(({ signature }) => signature.split(":")[0]);
    expect(modes.filter((mode) => mode === "sha256")).toHaveLength(4);
    expect(modes.filter((mode) => mode === "skipped")).toHaveLength(1);
  }, 30_000);

  it("enforces the 128 MiB budget for symbolic links too: with nothing left, readlink is not called and the link is skipped", async () => {
    for (let index = 1; index <= 5; index++) await sparseFile(`budget-${index}.bin`, 32 * MIB);
    await symlink("somewhere-else", join(repo, "budget-link")); // sorts after the regular files, so it meets an exhausted budget
    vi.mocked(readlink).mockClear();
    let files: Awaited<ReturnType<typeof changedFileStates>>;
    const bytes = await countBytesRead("budget-", async () => { files = await changedFileStates(repo, repo, "budget-job"); });
    expect(bytes).toBe(128 * MIB);
    expect(vi.mocked(readlink)).not.toHaveBeenCalled();
    expect(files!.get("budget-link")?.signature).toBe("skipped:link");
    // Control: with budget left the same link is read and identified by its target.
    for (let index = 1; index <= 5; index++) await rm(join(repo, `budget-${index}.bin`));
    const again = await changedFileStates(repo, repo, "budget-job");
    expect(vi.mocked(readlink)).toHaveBeenCalledTimes(1);
    expect(again!.get("budget-link")?.signature).toMatch(/^link:[0-9a-f]{64}$/);
  }, 30_000);

  it("never lets an out-of-scope large file burn the budget and turn an unchanged in-scope file into false progress", async () => {
    const { probe, decide } = writeProgressHarness(["src/**"]);
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/inside.ts"), "the original content...\n"); // hashed with sha256 while the budget is whole
    const old = new Date(Date.now() - 99 * SECOND);
    await utimes(join(repo, "src/inside.ts"), old, old);
    await probe();
    for (let index = 1; index <= 4; index++) await sparseFile(`a-outside-${index}.bin`, 32 * MIB, 99); // sorts before src/ and costs 128 MiB
    const touched = new Date();
    await utimes(join(repo, "src/inside.ts"), touched, touched); // fresh mtime, identical content
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    // Control: a real same-size edit of the in-scope file is still verified (it was hashed whole, not skipped for lack of budget).
    await writeFile(join(repo, "src/inside.ts"), "a real edit same length\n");
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  }, 30_000);

  it("never reads a signature taken by a different algorithm as a content change", async () => {
    const { probe, decide } = writeProgressHarness(["src/**"]);
    const small = join(repo, "src/z-small.txt");
    await mkdir(join(repo, "src"), { recursive: true });
    for (let index = 1; index <= 4; index++) await sparseFile(`src/b${index}.bin`, 32 * MIB, 99);
    await writeFile(small, "unchanged\n");
    const old = new Date(Date.now() - 99 * SECOND);
    await utimes(small, old, old);
    await probe(); // the four large in-scope files spend the whole budget: z-small.txt is budget-skipped
    await rm(join(repo, "src/b4.bin")); // budget is free again, so z-small.txt is now hashed whole
    const touched = new Date();
    await utimes(small, touched, touched); // fresh mtime, identical content
    await probe();
    expect(decide()).toEqual({ action: "kill", kind: "soft" });
    // Control: once both probes hash it the same way, a real change counts.
    await writeFile(small, "really changed\n");
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  }, 30_000);

  it("still detects a real in-scope edit when the pending diff overflows git's output buffer (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)", async () => {
    const lines = (seed: string) => Array.from({ length: 30_000 }, (_, index) => `${seed}-${index}-${"x".repeat(60)}`).join("\n") + "\n";
    await writeFile(join(repo, "big.txt"), lines("committed"));
    git(repo, "add", "big.txt");
    git(repo, "commit", "-qm", "Add a large tracked file");
    await writeFile(join(repo, "big.txt"), lines("rewritten")); // a pending diff of several MiB
    // The setup really reproduces the failure: the full-patch fingerprint cannot be taken at all.
    await expect(treeFingerprint(repo, repo)).resolves.toBeUndefined();
    const { probe, decide, edit } = writeProgressHarness(["src/**"]);
    await probe(); // the baseline must exist even though the diff overflows
    await edit("src/inside.ts", 0);
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  }, 30_000);

  it.each([
    ["src/**", "src/inside.ts"],
    ["src/runtime/*.{ts,js}", "src/runtime/inside.ts"], // git pathspecs have no braces: only the static prefix goes to git, matchesScope decides
  ])("falls back to the declared scope %s when even the changed-path listing overflows, so an in-scope edit is still progress", async (scopeEntry, editedFile) => {
    const padding = join(repo, "pad");
    await mkdir(padding);
    const name = "n".repeat(200);
    await Promise.all(Array.from({ length: 6_000 }, (_, index) => writeFile(join(padding, `${name}-${index}`), "")));
    const { probe, decide, edit } = writeProgressHarness([scopeEntry]);
    await probe();
    await edit(editedFile, 0);
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  }, 30_000);

  it("does not lose a real write that lands between the Git calls and the file reads, even when the aggregate digest did not change", async () => {
    const { edit } = writeProgressHarness();
    await edit("raced.txt", 0);
    const fingerprint = await treeFingerprint(repo, repo);
    expect(fingerprint?.files.has("raced.txt")).toBe(true);
    // What a probe leaves behind when a write lands after its digest was computed: the digest matches the checkout as it is now,
    // while the recorded signature of the path is the older content. Only the per-path comparison can still date that write.
    const state = {
      record: { job_id: "race-job" }, progressDigest: fingerprint!.digest, lastProductiveAt: undefined as number | undefined,
      progressFiles: new Map([["raced.txt", { signature: "content-before-the-write", mtimeMs: 0 }]]), progressProbedAt: Date.now() - SECOND,
    };
    await (runner as unknown as {
      probeWriteProgress: (state: unknown, worktree: () => undefined, cwd: () => string, top: string, epoch: number) => Promise<void>;
    }).probeWriteProgress(state, () => undefined, () => repo, repo, 0);
    expect(state.lastProductiveAt).toBeDefined();
    expect(performance.now() - state.lastProductiveAt!).toBeLessThan(2 * SECOND);
  });

  it("counts any fresh edit when the subtask declares no scope", async () => {
    const { probe, decide, edit } = writeProgressHarness();
    await probe();
    await edit("docs/anywhere.md", 0);
    await probe();
    expect(decide()).toMatchObject({ action: "extend" });
  });

  it("keeps a bare continuation's fallback selection_source instead of overwriting it with override", async () => {
    runner.savePlan({
      plan_id: "sel", cwd: repo, context_id: "ctx-sel",
      items: [readonlyItem("scan", { selection_source: "preset", prompt: script(refuseCode) })],
    });
    const refused = await runner.run({ plan_id: "sel", subtask_id: "scan" });
    const [alternative] = refused.error?.suggested_alternatives ?? [];
    const rerouted = await runner.run({
      plan_id: "sel", subtask_id: "scan", harness: alternative.harness, model: alternative.model, prompt: script(say("ok")),
    });
    expect(rerouted.selection_source).toBe("fallback");
    const continued = await runner.run({ continue_from_job_id: rerouted.job_id, context_id: "ctx-sel", prompt: script(say("more")) });
    expect(continued).toMatchObject({ model: alternative.model, selection_source: "fallback" });
  });

  it("warns that native_subagents: off is not enforced on a Codex wrapper harness, but not on the stock Codex binary", async () => {
    const item = (id: string) => readonlyItem(id, { harness: "codex", model: "gpt-6.2-sol", native_subagents: "off", prompt: script(say("ok")) });
    runner.savePlan({ plan_id: "stock", cwd: repo, items: [item("scan")] });
    const stock = await runner.run({ plan_id: "stock", subtask_id: "scan" });
    expect(stock.warnings.join("\n")).not.toContain('native_subagents = "off"');
    await runner.shutdown();
    runner = await makeRunner('\n[harnesses.codex]\nbinary = "/usr/local/bin/codex-wrapper"\n');
    runner.savePlan({ plan_id: "wrapped", cwd: repo, items: [item("scan")] });
    const wrapped = await runner.run({ plan_id: "wrapped", subtask_id: "scan" });
    expect(wrapped.status).toBe("completed");
    expect(wrapped.warnings.join("\n")).toContain('native_subagents = "off"');
  });

  it("validates defaults.worktree_seed before any wave snapshot ref is created", async () => {
    await runner.shutdown();
    runner = await makeRunner('dirty_worktree_snapshot = true\nworktree_seed = ["../outside-the-checkout"]');
    await writeFile(join(repo, "tracked.txt"), "dirty\n");
    runner.savePlan({ plan_id: "seed", cwd: repo, items: [writeItem("author", { prompt: script(writeFileCode("feature.txt", "1") + say("ok")) })] });
    const job = await runner.run({ plan_id: "seed", subtask_id: "author" });
    expect(job.status).toBe("failed");
    expect(git(repo, "for-each-ref", "refs/orch").trim()).toBe("");
  });

});

describe("progress probes at deadlines that cannot extend", () => {
  const SOFT_SEC = 0.1;
  async function killTimeMs(
    policy: Partial<ConstructorParameters<typeof DeadlineTimer>[0]["policy"]>, probeMs: number, cpu: { pgid?: number; sampleMs?: number } = {},
  ): Promise<{ killedAt: number; probeCalls: number; kind?: string }> {
    const startedAt = performance.now();
    let probeCalls = 0;
    let killedAt = -1;
    let kind: string | undefined;
    let killed!: () => void;
    const done = new Promise<void>((resolveDone) => { killed = resolveDone; });
    const timer = new DeadlineTimer({
      policy: {
        outputMode: "buffered", softSec: SOFT_SEC, hardSec: 30, idleSec: 0, autoExtend: true, strict: false, chunkSec: 1, windowSec: 1,
        extensionGate: { startedAt, maxExtensions: 4, lastProductiveAt: () => undefined }, ...policy,
      },
      startedAt,
      sampleCpu: async () => {
        if (cpu.sampleMs) await delay(cpu.sampleMs);
        return undefined;
      },
      probeProgress: async () => { probeCalls += 1; await delay(probeMs); },
      onExtend: () => {},
      onKill: (killKind) => { kind = killKind; killedAt = performance.now() - startedAt; killed(); },
    });
    timer.markSpawned({ ...(cpu.pgid === undefined ? {} : { pgid: cpu.pgid }), outputMode: "buffered", progressCounterAvailable: false });
    await Promise.race([done, delay(3_000)]);
    timer.freeze();
    return { killedAt, probeCalls, kind };
  }

  it("does not let a slow 200ms probe delay a 100ms strict timeout, and never starts it", async () => {
    const { killedAt, probeCalls } = await killTimeMs({ strict: true }, 200);
    expect(killedAt).toBeGreaterThanOrEqual(0);
    expect(killedAt).toBeLessThan(180);
    expect(probeCalls).toBe(0);
  });

  it("skips the probe at a deadline where auto_extend is off or every extension is spent", async () => {
    const off = await killTimeMs({ autoExtend: false }, 200);
    expect(off.killedAt).toBeLessThan(180);
    expect(off.probeCalls).toBe(0);
    const spent = await killTimeMs({ extensionGate: { startedAt: performance.now(), maxExtensions: 0, lastProductiveAt: () => undefined } }, 200);
    expect(spent.killedAt).toBeGreaterThanOrEqual(0);
    expect(spent.killedAt).toBeLessThan(180);
  });

  it("still probes a deadline that can extend", async () => {
    const { probeCalls } = await killTimeMs({}, 5);
    expect(probeCalls).toBeGreaterThan(0);
  });

  it("kills a deadline that cannot extend at 100ms despite a 350ms CPU probe with a process group, and runs no probe at startup either", async () => {
    const noExtensions = { extensionGate: { startedAt: performance.now(), maxExtensions: 0, lastProductiveAt: () => undefined } };
    for (const policy of [noExtensions, { autoExtend: false }, { strict: true }, { softSec: SOFT_SEC, hardSec: SOFT_SEC }]) {
      const { killedAt, probeCalls, kind } = await killTimeMs(policy, 200, { pgid: 4242, sampleMs: 350 });
      expect(killedAt).toBeGreaterThanOrEqual(0);
      expect(killedAt).toBeLessThan(250);
      expect(probeCalls).toBe(0);
      expect(kind).toMatch(/^(soft|hard)$/);
    }
  });

  it("runs zero CPU and file probes when markSpawned finds a non-extendable deadline already expired", async () => {
    let clock = 0;
    let cpuProbes = 0;
    let fileProbes = 0;
    const kills: string[] = [];
    const timer = new DeadlineTimer({
      policy: {
        outputMode: "buffered", softSec: SOFT_SEC, hardSec: 30, idleSec: 0, autoExtend: false, strict: false, chunkSec: 1, windowSec: 1,
        extensionGate: { startedAt: 0, maxExtensions: 4, lastProductiveAt: () => undefined },
      },
      startedAt: 0, now: () => clock,
      sampleCpu: async () => { cpuProbes += 1; return undefined; },
      probeProgress: async () => { fileProbes += 1; },
      onExtend: () => {}, onKill: (kind) => { kills.push(kind); },
    });
    // The 100ms limit passes before the child is reported as spawned (t=101ms).
    clock = 101;
    timer.markSpawned({ pgid: 4242, outputMode: "buffered", progressCounterAvailable: false });
    await vi.waitFor(() => expect(kills).toEqual(["soft"]), { interval: 5 });
    timer.freeze();
    expect({ cpuProbes, fileProbes }).toEqual({ cpuProbes: 0, fileProbes: 0 });
  });

  it("still waits for the CPU sample at a deadline that can extend", async () => {
    // Control: an extendable deadline needs the evidence, so the slow sample does hold the decision back.
    const { killedAt } = await killTimeMs({}, 0, { pgid: 4242, sampleMs: 350 });
    expect(killedAt).toBeGreaterThanOrEqual(300);
  });

  describe("a child that exits after the non-extendable deadline", () => {
    function timerWithClock(policy: Partial<DeadlinePolicy>) {
      let clock = 0;
      const kills: string[] = [];
      const timer = new DeadlineTimer({
        policy: {
          outputMode: "buffered", softSec: SOFT_SEC, hardSec: 30, idleSec: 0, autoExtend: true, strict: false, chunkSec: 1, windowSec: 1,
          extensionGate: { startedAt: 0, maxExtensions: 0, lastProductiveAt: () => clock }, ...policy,
        },
        startedAt: 0, now: () => clock, sampleCpu: async () => undefined, probeProgress: async () => {},
        onExtend: () => {}, onKill: (kind) => { kills.push(kind); },
      });
      timer.markSpawned({ pgid: 4242, outputMode: "buffered", progressCounterAvailable: false });
      return { timer, kills, setClock: (ms: number) => { clock = ms; } };
    }

    it("still reports the soft timeout when the job is frozen with its extensions disabled", () => {
      const { timer, kills, setClock } = timerWithClock({});
      setClock(150);
      timer.freeze();
      timer.freeze();
      expect(kills).toEqual(["soft"]);
    });

    it("still reports the soft timeout when the job is frozen after every extension was spent", async () => {
      const { timer, kills, setClock } = timerWithClock({ extensionGate: { startedAt: 0, maxExtensions: 1, lastProductiveAt: () => 100 } });
      setClock(100);
      timer.noteStderr();
      // The soft deadline (100ms) is extended once, by one 1s chunk.
      await delay(150);
      expect(kills).toEqual([]);
      expect(timer.progress()).toMatchObject({ extensionsUsed: 1, effectiveSec: 1 });
      // The only extension is spent and its deadline has passed: the child exiting now must not hide the timeout.
      setClock(1_150);
      timer.freeze();
      expect(kills).toEqual(["soft"]);
    });

    it("does not report a timeout for a job frozen while it can still extend", () => {
      const { timer, kills, setClock } = timerWithClock({ extensionGate: { startedAt: 0, maxExtensions: 4, lastProductiveAt: () => 150 } });
      setClock(150);
      timer.freeze();
      expect(kills).toEqual([]);
    });
  });
});

describe("v0.4.0 MCP review fixes", () => {
  type Runner = ToolDependencies["runner"];
  const PLAN_ID = "plan_review_fixes";
  const CREATED_AT = "2026-11-30T00:00:00.000Z";
  let root: string;
  let client: Client;
  let server: ReturnType<typeof createOrchestratorMcpServer>;
  let configManager: ConfigManager;
  let runner: ReturnType<typeof mockRunner>;

  function mockRunner() {
    return {
      savePlan: vi.fn<Runner["savePlan"]>(), getPlan: vi.fn<Runner["getPlan"]>(),
      getRuntimeDegradations: vi.fn<Runner["getRuntimeDegradations"]>(() => []),
      clearRuntimeDegradations: vi.fn<Runner["clearRuntimeDegradations"]>(),
      run: vi.fn<Runner["run"]>(), getJob: vi.fn<Runner["getJob"]>(), listJobs: vi.fn<Runner["listJobs"]>(() => []),
      waitForStatus: vi.fn<Runner["waitForStatus"]>(async () => []),
      waitForStatusDetailed: vi.fn<NonNullable<Runner["waitForStatusDetailed"]>>(),
      readLogs: vi.fn<Runner["readLogs"]>(), cancelJob: vi.fn<Runner["cancelJob"]>(), shutdown: vi.fn<Runner["shutdown"]>(),
      getPersistedPlan: vi.fn<NonNullable<Runner["getPersistedPlan"]>>(),
      getPlanProgress: vi.fn<NonNullable<Runner["getPlanProgress"]>>(),
      getJudgeLabelMap: vi.fn<NonNullable<Runner["getJudgeLabelMap"]>>(),
      launchReady: vi.fn<NonNullable<Runner["launchReady"]>>(),
      cancelPlan: vi.fn<NonNullable<Runner["cancelPlan"]>>(),
      integrate: vi.fn<NonNullable<Runner["integrate"]>>(),
      recursionLimitError: vi.fn<NonNullable<Runner["recursionLimitError"]>>(() => null),
    } satisfies Runner;
  }

  function limitOutput(bytes: number) {
    const config = configManager.reloadIfChanged();
    vi.spyOn(configManager, "reloadIfChanged").mockReturnValue({ ...config, defaults: { ...config.defaults, max_mcp_output_bytes: bytes } });
  }

  async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { data: JSON.parse(text) as T, text, isError: reply.isError === true };
  }

  const advisorJob = (id: string, status: JobRecord["status"]): JobRecord => ({
    job_id: id, plan_id: PLAN_ID, subtask_id: id, version: 2, status, harness: "codex", driver: "codex", model: "gpt-6.2-sol",
    cli_model: "test", effort: "medium", mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: "/tmp",
    effective_cwd: "/tmp", log_path: `/tmp/runs/${id}`, created_at: CREATED_AT, warnings: [],
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-v040-mcp-")));
    configManager = new ConfigManager({ defaultPath: join(import.meta.dirname, "../../defaults/catalog.toml"), userPath: join(root, "config.toml") });
    const adapterRegistry = new AdapterRegistry();
    const health = (id: string, harness: { driver: JobRecord["driver"] }) => ({
      harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready" as const,
      security_guarantees: { readonly: "os_sandbox" as const, write: "os_sandbox" as const }, checked_at: CREATED_AT,
    });
    vi.spyOn(adapterRegistry, "probeHarness").mockImplementation(async (id, harness) => health(id, harness));
    vi.spyOn(adapterRegistry, "getCachedHealth").mockImplementation((id, harness) => health(id, harness));
    runner = mockRunner();
    server = createOrchestratorMcpServer({ configManager, adapterRegistry, runner, settleMs: 0 });
    client = new Client({ name: "v040-review-fixes", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await client.close();
      await server.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the next status action on a deadline wake while an advisor is still pending in the straggler grace, vendor coverage met", async () => {
    const done = [advisorJob("a", "completed"), advisorJob("b", "completed")];
    const pending = advisorJob("slow", "running");
    const quorum = { min_completed: 2, completed_count: 2, vendors: ["anthropic", "openai"], required_vendors: [], satisfied: true, straggler_grace_sec: 180, stragglers: ["slow"] };
    const page = { cursor: "boot:3", changedJobIds: ["a", "b"], heldMs: 5, activity: { slow: { output_bytes: 0, straggler: true } },
      jobSeqs: { a: { changeSeq: 1, terminalSeq: 1 }, b: { changeSeq: 2, terminalSeq: 2 }, slow: { changeSeq: 3 } }, quorum };
    runner.getPlanProgress.mockResolvedValue(undefined);
    runner.listJobs.mockReturnValue([...done, pending]);
    runner.getJob.mockImplementation((id) => [...done, pending].find((entry) => entry.job_id === id));
    // The grace is still running: the wait ended at its deadline, so the caller must keep waiting.
    runner.waitForStatusDetailed.mockResolvedValue({ ...page, jobs: [...done, pending], wakeReason: "deadline" });
    const held = await call<{ next?: { tool: string; args: Record<string, unknown> } }>(
      "orch_status", { job_ids: ["a", "b", "slow"], until: "quorum", wait_ms: 5, straggler_grace_sec: 180 });
    expect(held.isError).toBe(false);
    expect(held.data.next).toMatchObject({ tool: "orch_status", args: { until: "quorum", straggler_grace_sec: 180 } });
    // A quorum wake (the grace ended) still leaves the straggler decision to the caller.
    runner.waitForStatusDetailed.mockResolvedValue({ ...page, jobs: [...done, pending], wakeReason: "quorum" });
    const settled = await call<{ next?: unknown }>("orch_status", { job_ids: ["a", "b", "slow"], until: "quorum", wait_ms: 5, straggler_grace_sec: 180 });
    expect(settled.data.next).toBeUndefined();
  });

  it("never drops the review_exhausted signal under a 1,024-byte budget with 12 long artifact IDs", async () => {
    limitOutput(1_024);
    const review_exhausted = Array.from({ length: 12 }, (_, id) => `artifact-${id}-${"x".repeat(120)}`);
    runner.listJobs.mockReturnValue([advisorJob("a", "completed")]);
    runner.getPlanProgress.mockResolvedValue({
      plan_id: PLAN_ID, total_nodes: 2, completed_nodes: 1, running_nodes: 0, queued_nodes: 0, failed_nodes: 0, pending_nodes: 1,
      waves: [["a"], ["b"]], ready: [], blocked: {}, failed_blocking: [], unintegrated: [], unverified: [], stalled_jobs: [],
      next_actions: [], review_exhausted, review_rounds: { [review_exhausted[0]]: { round: 3, max_rounds: 3 } },
    });
    const reply = await call<{ plan_progress?: { review_exhausted?: string[]; review_exhausted_count?: number; truncated?: boolean } }>(
      "orch_status", { plan_id: PLAN_ID });
    expect(reply.isError).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(1_024);
    const signal = reply.data.plan_progress;
    expect(signal).toMatchObject({ truncated: true });
    // Either a shorter list or the bare count survives; never nothing.
    expect((signal?.review_exhausted?.length ?? 0) > 0 || signal?.review_exhausted_count === review_exhausted.length).toBe(true);
    if (signal?.review_exhausted_count !== undefined) expect(signal.review_exhausted_count).toBe(12);
  });

  it("keeps the exhaustion count in a quorum wait with 8 jobs, pending advisors and 12 long artifact IDs at a 1,024-byte budget", async () => {
    limitOutput(1_024);
    const review_exhausted = Array.from({ length: 12 }, (_, id) => `artifact-${id}-${"x".repeat(120)}`);
    const done = Array.from({ length: 6 }, (_, id) => advisorJob(`done-${id}-${"d".repeat(30)}`, "completed"));
    const pending = ["slow-advisor-one", "slow-advisor-two"].map((id) => advisorJob(`${id}-${"s".repeat(120)}`, "running"));
    const jobs = [...done, ...pending];
    const quorum = {
      min_completed: 2, completed_count: 6, vendors: ["anthropic", "google", "openai"], required_vendors: ["anthropic", "openai"], satisfied: true,
      straggler_grace_sec: 180, stragglers: pending.map((job) => job.job_id),
    };
    runner.listJobs.mockReturnValue(jobs);
    runner.getJob.mockImplementation((id) => jobs.find((entry) => entry.job_id === id));
    runner.getPlanProgress.mockResolvedValue({
      plan_id: PLAN_ID, total_nodes: 8, completed_nodes: 6, running_nodes: 2, queued_nodes: 0, failed_nodes: 0, pending_nodes: 0,
      waves: [jobs.map((job) => job.job_id)], ready: [], blocked: {}, failed_blocking: [], unintegrated: [], unverified: [], stalled_jobs: [],
      next_actions: [], review_exhausted, review_rounds: { [review_exhausted[0]]: { round: 3, max_rounds: 3 } },
    });
    runner.waitForStatusDetailed.mockResolvedValue({
      cursor: "boot:8", changedJobIds: done.map((job) => job.job_id), heldMs: 5, wakeReason: "deadline", jobs, quorum,
      activity: Object.fromEntries(pending.map((job) => [job.job_id, { output_bytes: 0, straggler: true }])),
      jobSeqs: Object.fromEntries(jobs.map((job, index) => [job.job_id, { changeSeq: index + 1, ...(index < 6 ? { terminalSeq: index + 1 } : {}) }])),
    });
    const reply = await call<{ quorum?: { satisfied?: boolean }; plan_progress?: { review_exhausted?: string[]; review_exhausted_count?: number } }>(
      "orch_status", { plan_id: PLAN_ID, until: "quorum", wait_ms: 5 });
    expect(reply.isError).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(1_024);
    const signal = reply.data.plan_progress;
    expect((signal?.review_exhausted?.length ?? 0) > 0 || signal?.review_exhausted_count === review_exhausted.length).toBe(true);
    if (signal?.review_exhausted_count !== undefined) expect(signal.review_exhausted_count).toBe(12);
    // The optional quorum details were shed, not the verdict of the quorum itself.
    expect(reply.data.quorum?.satisfied).toBe(true);
  });

  it("carries native_subagents: off onto every expanded best_of_n candidate and judge of the saved plan", async () => {
    const reply = await call<{ items: Array<{ id: string; tournament_group?: string; native_subagents?: string }> }>("orch_plan_preview", {
      subtasks: [{ id: "solve", task_type: "implementation", candidates: "2", native_subagents: "off", prompt: "Implement it." }],
    });
    expect(reply.isError).toBe(false);
    const grouped = reply.data.items.filter((item) => item.tournament_group === "solve");
    expect(grouped.length).toBeGreaterThanOrEqual(3);
    expect(grouped.every((item) => item.native_subagents === "off")).toBe(true);
    const saved = runner.savePlan.mock.calls[0][0] as { items: Array<{ tournament_group?: string; native_subagents?: string }> };
    const savedGroup = saved.items.filter((item) => item.tournament_group === "solve");
    expect(savedGroup).toHaveLength(grouped.length);
    expect(savedGroup.every((item) => item.native_subagents === "off")).toBe(true);
  });

  it("keeps a launchable preview at a tight byte budget by shedding the built-in latency advisory, and keeps it in a full response", async () => {
    const subtasks = [{ id: "a", task_type: "implementation" }];
    const full = await call<{ wave_floor_p50?: unknown[]; plan_id?: string; markdown_table?: string; warnings?: unknown; items: Array<Record<string, unknown>> }>("orch_plan_preview", { subtasks });
    expect(full.isError).toBe(false);
    expect(full.data.wave_floor_p50?.length).toBeGreaterThan(0);
    const { markdown_table: _t, warnings: _w, ...withoutWarnings } = full.data;
    const bareItems = full.data.items.map(({ alternatives: _a, ...item }) => item);
    const withLatencyBytes = Buffer.byteLength(JSON.stringify({ ...withoutWarnings, items: bareItems }));
    const tightBudget = withLatencyBytes - 1;
    limitOutput(tightBudget);
    const tight = await call<{ error?: { code: string }; plan_id?: string; wave_floor_p50?: unknown }>("orch_plan_preview", { subtasks });
    expect(tight.isError).toBe(false);
    expect(tight.data.error).toBeUndefined();
    expect(tight.data.plan_id).toEqual(expect.any(String));
    expect(tight.data.wave_floor_p50).toBeUndefined();
    expect(Buffer.byteLength(tight.text)).toBeLessThanOrEqual(tightBudget);
    expect(runner.savePlan).toHaveBeenCalledTimes(2);
  });
});
