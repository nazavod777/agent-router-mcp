import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { BoundedEventQueue, type AdapterRegistryLike, type AssistantTurnEvent, type CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { DRIVER_METADATA } from "../../src/drivers.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { buildPlanPreview, type PlanSubtaskInput } from "../../src/planner/preview.js";
import { currentHostId } from "../../src/runtime/job-store.js";
import { readPlanTimeline } from "../../src/runtime/plan-events.js";
import { PlanLedger, buildPersistedPlanRecord, computePlanProgress, type PersistedMcpTightening } from "../../src/runtime/plan-ledger.js";
import { OrchestratorRunner, type RunJobRequest, type StoredPlan, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { HarnessConfig, HarnessHealth, JobRecord } from "../../src/types.js";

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
 * Wave 4: the node-level caller reroute (`orch_run` with `reroute: true`) and the durable skip of an optional leaf (`orch_cancel`
 * with `skip: true`). Everything runs offline against a mock CLI that executes the script at the end of its prompt.
 */

const SCRIPT_MARKER = "SCRIPT:";
const OVERLOADED_EXIT = 3;
const WAIT_TIMEOUT_MS = 8_000;
const POLL_MS = 20;
const SECRET = "sk-test-secret-value-1234567890abcdef";
const CYBER_REFUSAL =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. " +
  "Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier.";

const script = (code: string) => `${SCRIPT_MARKER}${code}`;
const say = (text: string) => `require("node:fs").writeSync(1, JSON.stringify(${JSON.stringify(text)}) + "\\n");`;
const OK = script(say("ok"));
/** A job-scoped failure of a readonly run: nothing was touched, so it is safe to reroute. */
const FAIL = script("process.exitCode = 2;");
/** A provider-scoped failure auto_advance reroutes on its own. */
const OVERLOADED = script(`process.exit(${OVERLOADED_EXIT});`);
const REFUSE = script(`process.stderr.write(${JSON.stringify(CYBER_REFUSAL)}); process.exit(1);`);
const SLOW = script("setTimeout(() => {}, 4_000);");

/** A saved plan row as the MCP layer stores it: the planner's `optional` and `peer_group` ride along with the runner's own fields. */
type PlanItem = StoredPlanItem & { optional?: boolean; peer_group?: string };
const BASE_ITEM = { harness: "claude", model: "claude-sonnet-5-5", effort: "low" } as const;
const readonlyItem = (id: string, extra: Partial<PlanItem> = {}): PlanItem =>
  ({ ...BASE_ITEM, id, mode: "readonly", isolation: "shared", prompt: OK, ...extra });

/** The PID of a process that has already exited: an owner the operating system proves gone. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  if (child.status !== 0 || child.pid === 0) throw new Error("Could not run a short-lived process.");
  return child.pid;
}

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const catalog = () => new ConfigManager({ defaultPath: CATALOG_PATH, userPath: join(import.meta.dirname, "__no_user_config__.toml") }).load();

describe("node reroute and skip in the plan ledger", () => {
  let root: string;
  let dir: string;
  let ledger: PlanLedger;
  const config = catalog();
  const FAILED_ROUTE = { harness: "claude", model: "claude-sonnet-5-5", scope: "model" } as const;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-w4-ledger-"));
    dir = join(root, "plans");
    ledger = new PlanLedger(dir);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function savePlan(subtasks: PlanSubtaskInput[]): Promise<string> {
    const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks }));
    await ledger.savePlan(record);
    return record.plan_id;
  }
  const stateOf = async (planId: string, id: string) => (await new PlanLedger(dir).loadPlan(planId))!.nodes[id].state;

  it("lets exactly one of many concurrent reservations spend a slot, across ledger instances, and gives a denied one back", async () => {
    const planId = await savePlan([{ id: "scan", title: "Scan", task_type: "review" }]);
    await ledger.updateNode(planId, "scan", { latest_job_id: "failed-1", status: "failed" });
    const contenders = [ledger, new PlanLedger(dir), new PlanLedger(dir), ledger];
    const outcomes = await Promise.all(contenders.map((contender, index) => contender.reserveNodeReroute(planId, "scan", {
      jobId: `reroute-${index}`, maxReroutes: 4, expectedLatestJobId: "failed-1", failedRoute: FAILED_ROUTE,
    })));
    const winners = outcomes.flatMap((outcome, index) => (outcome.ok ? [{ outcome, jobId: `reroute-${index}` }] : []));
    expect(winners).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok).map((outcome) => !outcome.ok && outcome.reason).every((reason) =>
      reason === "active" || reason === "state_changed")).toBe(true);
    const [{ outcome: won, jobId }] = winners;
    expect(won).toMatchObject({ reroutes_used: 1, max_reroutes: 4 });
    expect(await stateOf(planId, "scan")).toMatchObject({ status: "queued", latest_job_id: jobId, reroutes: 1, failed_routes: [FAILED_ROUTE] });

    // The admission was refused before the job was queued: the slot, the node's state and its failed routes all go back.
    await new PlanLedger(dir).releaseNodeReroute(planId, "scan", jobId, won.snapshot);
    const restored = await stateOf(planId, "scan");
    expect(restored).toMatchObject({ status: "failed", latest_job_id: "failed-1" });
    expect(restored.reroutes).toBeUndefined();
    expect(restored.failed_routes).toBeUndefined();
  });

  it("stops at the cap, refuses everything at 0, and answers a repeated client_request_id without spending again", async () => {
    const planId = await savePlan([{ id: "scan", title: "Scan", task_type: "review" }]);
    await ledger.updateNode(planId, "scan", { latest_job_id: "failed-1", status: "failed" });
    const reserve = (jobId: string, maxReroutes: number, extra: object = {}) => ledger.reserveNodeReroute(planId, "scan", {
      jobId, maxReroutes, expectedLatestJobId: "failed-1", failedRoute: FAILED_ROUTE, ...extra,
    });
    expect(await reserve("never", 0)).toEqual({ ok: false, reason: "limit", reroutes_used: 0 });
    expect((await stateOf(planId, "scan")).reroutes).toBeUndefined();
    expect(await reserve("unknown", 4, { expectedLatestJobId: "stale" })).toMatchObject({ ok: false, reason: "state_changed" });
    expect(await ledger.reserveNodeReroute(planId, "nope", { jobId: "x", maxReroutes: 4 })).toMatchObject({ ok: false, reason: "unknown_node" });

    const request = { clientRequestId: "request-1", requestFingerprint: "payload-a", route: { harness: "codex", model: "gpt-6.2-sol", effort: "medium" } };
    expect(await reserve("reroute-1", 1, request)).toMatchObject({ ok: true, reroutes_used: 1 });
    const plan = (await ledger.loadPlan(planId))!;
    expect(plan.nodes.scan).toMatchObject({ harness: "codex", model: "gpt-6.2-sol", effort: "medium", selection_source: "reroute" });
    expect(await reserve("reroute-2", 1, request)).toEqual({ ok: false, reason: "replay", job_id: "reroute-1" });
    expect(await reserve("reroute-2", 1, { ...request, requestFingerprint: "payload-b" }))
      .toEqual({ ok: false, reason: "idempotency_conflict", job_id: "reroute-1" });

    // The rerouted attempt failed too: the next attempt keeps the spent count, and the cap now refuses.
    await ledger.updateNode(planId, "scan", { latest_job_id: "reroute-1", status: "failed" });
    expect(await new PlanLedger(dir).reserveNodeReroute(planId, "scan", { jobId: "reroute-3", maxReroutes: 1, expectedLatestJobId: "reroute-1" }))
      .toEqual({ ok: false, reason: "limit", reroutes_used: 1 });
    expect((await stateOf(planId, "scan")).reroutes).toBe(1);
  });

  it("never lets a skipped node stand in for a completed dependency, and refuses to skip a required one", async () => {
    const planId = await savePlan([
      { id: "source", title: "Source", task_type: "research" },
      { id: "reader", title: "Reader", task_type: "research", depends_on: ["source"] },
      { id: "extra", title: "Extra", task_type: "research", optional: true },
    ]);
    expect(await ledger.skipNode(planId, "source", "Not needed.")).toEqual({ ok: false, reason: "not_optional" });
    expect(await ledger.skipNode(planId, "nope", "Not needed.")).toEqual({ ok: false, reason: "unknown_node" });
    const first = await ledger.skipNode(planId, "extra", "Not needed.");
    expect(first).toMatchObject({ ok: true, already_skipped: false, skip_reason: "Not needed." });
    expect(await new PlanLedger(dir).skipNode(planId, "extra", "Another reason.")).toMatchObject({
      ok: true, already_skipped: true, skip_reason: "Not needed.", skipped_at: first.ok ? first.skipped_at : "",
    });
    // A late write of an earlier attempt never revives a skipped node, and a reroute of it is refused.
    await ledger.updateNode(planId, "extra", { latest_job_id: "late", status: "completed" });
    expect(await stateOf(planId, "extra")).toMatchObject({ status: "skipped", skip_reason: "Not needed." });
    expect(await ledger.reserveNodeReroute(planId, "extra", { jobId: "x", maxReroutes: 4 })).toEqual({ ok: false, reason: "skipped" });

    // Even a skipped state written onto a producer (a legacy or hand-edited ledger) satisfies nothing downstream.
    await ledger.updateNode(planId, "source", { status: "skipped", skip_reason: "Forged.", skipped_at: new Date().toISOString() });
    const progress = computePlanProgress((await ledger.loadPlan(planId))!);
    expect(progress).toMatchObject({ total_nodes: 3, completed_nodes: 0, skipped_nodes: 2, ready: [] });
    expect([...progress.skipped].sort()).toEqual(["extra", "source"]);
    expect(progress.blocked.reader.join(" ")).toContain("was skipped");
  });

  it("records who reserved a node and what to restore, and rolls back only a reservation whose owner is provably gone", async () => {
    const planId = await savePlan([{ id: "scan", title: "Scan", task_type: "review" }]);
    const planned = (await ledger.loadPlan(planId))!.nodes.scan;
    await ledger.updateNode(planId, "scan", { latest_job_id: "failed-1", status: "failed" });
    const deadOwner = { pid: exitedPid(), host_id: currentHostId() };
    const reserve = (jobId: string, owner?: { pid: number; host_id: string }) => ledger.reserveNodeReroute(planId, "scan", {
      jobId, maxReroutes: 4, expectedLatestJobId: "failed-1", failedRoute: FAILED_ROUTE, clientRequestId: `request-${jobId}`,
      requestFingerprint: "payload", route: { harness: "codex", model: "gpt-6.2-sol", effort: "medium" }, ...(owner ? { owner } : {}),
    });
    const untouched = { status: "failed", latest_job_id: "failed-1" };

    expect(await reserve("ghost", deadOwner)).toMatchObject({ ok: true, reroutes_used: 1 });
    expect((await stateOf(planId, "scan")).reservation).toMatchObject({
      job_id: "ghost", kind: "reroute", ...deadOwner, reserved_at: expect.any(String), previous_state: untouched,
      previous_route: { harness: planned.harness, model: planned.model, effort: planned.effort },
    });
    expect(await new PlanLedger(dir).deadNodeReservations(planId)).toEqual([{ subtask_id: "scan", job_id: "ghost", kind: "reroute" }]);
    // Only the reservation that is named is rolled back.
    const untouchedRollback = { rolled_back: false, admission_released: false, cleared_halt: false, restored_auto_advance: false };
    expect(await ledger.rollbackDeadNodeReservation(planId, "scan", "another-job")).toEqual(untouchedRollback);
    expect((await stateOf(planId, "scan")).status).toBe("queued");
    // The plan has no budget, so the dead job holds no admission to give back.
    expect(await new PlanLedger(dir).rollbackDeadNodeReservation(planId, "scan", "ghost")).toEqual({ ...untouchedRollback, rolled_back: true });
    // The slot, the failed route, the phantom client_request_id and the rewritten route all go back.
    const restored = await stateOf(planId, "scan");
    expect(restored).toMatchObject(untouched);
    for (const key of ["reroutes", "failed_routes", "reroute_requests", "reservation"] as const) expect(restored[key]).toBeUndefined();
    const node = (await ledger.loadPlan(planId))!.nodes.scan;
    expect(node).toMatchObject({ harness: planned.harness, model: planned.model, effort: planned.effort });
    expect(node.selection_source).toBe(planned.selection_source);

    // Negative controls: a live owner (this process) and an owner on another host are never judged dead.
    const live = await reserve("live");
    expect(live.ok).toBe(true);
    expect((await stateOf(planId, "scan")).reservation).toMatchObject({ job_id: "live", pid: process.pid, host_id: currentHostId() });
    expect(await ledger.deadNodeReservations(planId, "scan")).toEqual([]);
    expect(await ledger.rollbackDeadNodeReservation(planId, "scan", "live")).toEqual(untouchedRollback);
    expect(await stateOf(planId, "scan")).toMatchObject({ status: "queued", latest_job_id: "live", reroutes: 1 });
    if (live.ok) await ledger.releaseNodeReroute(planId, "scan", "live", live.snapshot);

    expect((await reserve("remote", { pid: deadOwner.pid, host_id: "another-host" })).ok).toBe(true);
    expect(await ledger.deadNodeReservations(planId)).toEqual([]);
    expect(await ledger.rollbackDeadNodeReservation(planId, "scan", "remote")).toEqual(untouchedRollback);
    expect(await stateOf(planId, "scan")).toMatchObject({ status: "queued", latest_job_id: "remote" });

    // Once the job's own record moved the node on, the reservation is settled: a dead owner changes nothing any more.
    await ledger.updateNode(planId, "scan", { status: "failed" });
    expect((await stateOf(planId, "scan")).reservation).toBeUndefined();
    expect((await reserve("moved", deadOwner)).ok).toBe(false);
    const moved = await ledger.reserveNodeReroute(planId, "scan", { jobId: "moved", maxReroutes: 4, expectedLatestJobId: "remote", owner: deadOwner });
    expect(moved.ok).toBe(true);
    await ledger.updateNode(planId, "scan", { status: "running" });
    expect(await ledger.deadNodeReservations(planId)).toEqual([]);
    expect(await ledger.rollbackDeadNodeReservation(planId, "scan", "moved")).toEqual(untouchedRollback);
    expect(await stateOf(planId, "scan")).toMatchObject({ status: "running", latest_job_id: "moved", reroutes: 2 });
  });

  it("admits a node and skips it under one lock, so exactly one of the two wins", async () => {
    const ids = Array.from({ length: 8 }, (_unused, index) => `extra-${index}`);
    const planId = await savePlan([
      { id: "main", title: "Main", task_type: "research" },
      ...ids.map((id) => ({ id, title: id, task_type: "research" as const, optional: true })),
      { id: "solo", title: "Solo", task_type: "research", optional: true },
    ]);
    expect(await ledger.reserveNodeAdmission(planId, "nope", { jobId: "x" })).toEqual({ ok: false, reason: "unknown_node" });
    expect(await ledger.reserveNodeAdmission("no-such-plan", "solo", { jobId: "x" })).toEqual({ ok: false, reason: "plan_missing" });

    // An admitted node is active for a skip; a released admission leaves no trace, and then the skip wins.
    const admitted = await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-1" });
    expect(admitted).toMatchObject({ ok: true, snapshot: {}, integration_gated: false });
    expect(await stateOf(planId, "solo")).toMatchObject({
      status: "queued", latest_job_id: "job-1", job_ids: ["job-1"],
      reservation: { job_id: "job-1", kind: "admission", pid: process.pid, host_id: currentHostId(), previous_state: {} },
    });
    expect(await new PlanLedger(dir).skipNode(planId, "solo", "Not needed.")).toEqual({ ok: false, reason: "active", job_id: "job-1" });
    // A release naming another job is a no-op.
    await ledger.releaseNodeAdmission(planId, "solo", "job-2", {});
    expect((await stateOf(planId, "solo")).status).toBe("queued");
    if (admitted.ok) await ledger.releaseNodeAdmission(planId, "solo", "job-1", admitted.snapshot);
    expect(await stateOf(planId, "solo")).toEqual({});
    expect(await ledger.skipNode(planId, "solo", "Not needed.")).toMatchObject({ ok: true, already_skipped: false });
    expect(await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-3" })).toMatchObject({
      ok: false, reason: "skipped", state: { status: "skipped", skip_reason: "Not needed." },
    });
    expect(await stateOf(planId, "solo")).toMatchObject({ status: "skipped" });
    expect((await stateOf(planId, "solo")).latest_job_id).toBeUndefined();

    // Raced across ledger instances, every node ends either skipped or queued: never both, never neither.
    const outcomes = await Promise.all(ids.map(async (id, index) => {
      const skipFirst = index % 2 === 0;
      const skip = () => new PlanLedger(dir).skipNode(planId, id, "Raced.");
      const admit = () => new PlanLedger(dir).reserveNodeAdmission(planId, id, { jobId: `job-${id}` });
      const [skipped, admission] = skipFirst ? await Promise.all([skip(), admit()]) : (await Promise.all([admit(), skip()])).reverse() as
        [Awaited<ReturnType<typeof skip>>, Awaited<ReturnType<typeof admit>>];
      return { id, skipped, admission };
    }));
    for (const { id, skipped, admission } of outcomes) {
      expect(Number(skipped.ok) + Number(admission.ok), id).toBe(1);
      const state = await stateOf(planId, id);
      if (skipped.ok) {
        expect(admission).toMatchObject({ ok: false, reason: "skipped" });
        expect(state).toMatchObject({ status: "skipped" });
        expect(state.latest_job_id).toBeUndefined();
      } else {
        expect(skipped).toEqual({ ok: false, reason: "active", job_id: `job-${id}` });
        expect(state).toMatchObject({ status: "queued", latest_job_id: `job-${id}` });
      }
    }
  });

  it("refuses a second admission while another job's reservation holds the node, whichever of the two gives up first", async () => {
    const planId = await savePlan([
      { id: "main", title: "Main", task_type: "research" },
      { id: "solo", title: "Solo", task_type: "research", optional: true },
    ]);
    const heldBy = (jobId: string) => ({ ok: false, reason: "active", job_id: jobId });
    const firstAttempt = {
      status: "queued", latest_job_id: "job-a", job_ids: ["job-a"],
      reservation: { job_id: "job-a", kind: "admission", pid: process.pid, host_id: currentHostId(), previous_state: {} },
    };

    // The refused second attempt gives up first: the first one's queued state and owner marker are untouched, and a skip still waits.
    const first = await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-a" });
    expect(first.ok).toBe(true);
    expect(await new PlanLedger(dir).reserveNodeAdmission(planId, "solo", { jobId: "job-b" })).toEqual(heldBy("job-a"));
    expect(await ledger.reserveNodeReroute(planId, "solo", { jobId: "job-r", maxReroutes: 4, expectedLatestJobId: "job-a" }))
      .toEqual({ ok: false, reason: "active" });
    await new PlanLedger(dir).releaseNodeAdmission(planId, "solo", "job-b", {});
    expect(await stateOf(planId, "solo")).toMatchObject(firstAttempt);
    expect(await ledger.skipNode(planId, "solo", "Not needed.")).toEqual(heldBy("job-a"));
    // The holder itself may confirm its reservation.
    expect((await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-a" })).ok).toBe(true);
    expect(await stateOf(planId, "solo")).toMatchObject(firstAttempt);

    // The first attempt gives up first: nothing of it is left, the second attempt takes the node and is the one a skip waits for.
    if (first.ok) await ledger.releaseNodeAdmission(planId, "solo", "job-a", first.snapshot);
    expect(await stateOf(planId, "solo")).toEqual({});
    const second = await new PlanLedger(dir).reserveNodeAdmission(planId, "solo", { jobId: "job-b" });
    expect(second).toMatchObject({ ok: true, snapshot: {} });
    expect(await ledger.skipNode(planId, "solo", "Not needed.")).toEqual(heldBy("job-b"));
    if (second.ok) await ledger.releaseNodeAdmission(planId, "solo", "job-b", second.snapshot);
    expect(await stateOf(planId, "solo")).toEqual({});
    expect(await ledger.skipNode(planId, "solo", "Not needed.")).toMatchObject({ ok: true, already_skipped: false });

    // A reservation whose owner is proven gone holds nothing. Giving its replacement back restores it with its owner marker, so
    // it is still found and rolled back instead of leaving the node queued on a job nobody owns.
    const dead = { pid: exitedPid(), host_id: currentHostId() };
    expect((await ledger.reserveNodeAdmission(planId, "main", { jobId: "ghost", owner: dead })).ok).toBe(true);
    const replacement = await ledger.reserveNodeAdmission(planId, "main", { jobId: "job-c" });
    expect(replacement.ok).toBe(true);
    expect((await stateOf(planId, "main")).reservation).toMatchObject({ job_id: "job-c", pid: process.pid });
    if (replacement.ok) await ledger.releaseNodeAdmission(planId, "main", "job-c", replacement.snapshot);
    expect(await stateOf(planId, "main")).toMatchObject({ status: "queued", latest_job_id: "ghost", reservation: { job_id: "ghost", ...dead } });
    expect(await ledger.deadNodeReservations(planId, "main")).toEqual([{ subtask_id: "main", job_id: "ghost", kind: "admission" }]);
    expect(await ledger.rollbackDeadNodeReservation(planId, "main", "ghost")).toMatchObject({ rolled_back: true });
    expect(await stateOf(planId, "main")).toEqual({});
  });

  it("keeps holding the node while its attempt runs: a second admission, a reroute and a skip are refused until it settles or its owner is gone", async () => {
    const planId = await savePlan([
      { id: "main", title: "Main", task_type: "research" },
      { id: "solo", title: "Solo", task_type: "research", optional: true },
    ]);
    const heldBy = (jobId: string) => ({ ok: false, reason: "active", job_id: jobId });

    // Attempt A is admitted and moves from queued to running: the reservation is spent, but its owner stays on the node.
    expect((await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-a" })).ok).toBe(true);
    await ledger.updateNode(planId, "solo", { status: "running" });
    const running = await stateOf(planId, "solo");
    expect(running).toMatchObject({
      status: "running", latest_job_id: "job-a", active_attempt: { job_id: "job-a", pid: process.pid, host_id: currentHostId() },
    });
    expect(running.reservation).toBeUndefined();

    // Another runner (a second ledger instance over the same files) cannot admit attempt B while A is running, and the node is untouched.
    const peer = new PlanLedger(dir);
    expect(await peer.reserveNodeAdmission(planId, "solo", { jobId: "job-b" })).toEqual(heldBy("job-a"));
    expect(await peer.reserveNodeReroute(planId, "solo", { jobId: "job-r", maxReroutes: 4, expectedLatestJobId: "job-a" }))
      .toEqual({ ok: false, reason: "active" });
    // A skip cannot succeed while A runs either, under the same lock.
    expect(await peer.skipNode(planId, "solo", "Not needed.")).toEqual(heldBy("job-a"));
    expect(await stateOf(planId, "solo")).toEqual(running);

    // Raced across ledgers, exactly one of the admission and the skip may win, and never over a running attempt.
    const [admission, skip] = await Promise.all([
      new PlanLedger(dir).reserveNodeAdmission(planId, "solo", { jobId: "job-c" }),
      new PlanLedger(dir).skipNode(planId, "solo", "Raced."),
    ]);
    expect(admission).toEqual(heldBy("job-a"));
    expect(skip).toEqual(heldBy("job-a"));

    // An explicit fresh start (`supersedeRunning`) may run beside the running attempt, and the marker then follows the new one;
    // a still-queued attempt is never superseded, and the skip stays refused either way.
    expect((await peer.reserveNodeAdmission(planId, "solo", { jobId: "job-f", supersedeRunning: true })).ok).toBe(true);
    expect(await stateOf(planId, "solo")).toMatchObject({ status: "queued", latest_job_id: "job-f", reservation: { job_id: "job-f" } });
    expect(await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-g", supersedeRunning: true })).toEqual(heldBy("job-f"));
    expect(await peer.skipNode(planId, "solo", "Not needed.")).toEqual(heldBy("job-f"));
    await ledger.updateNode(planId, "solo", { status: "running" });
    expect(await stateOf(planId, "solo")).toMatchObject({ status: "running", latest_job_id: "job-f", active_attempt: { job_id: "job-f" } });

    // Once the attempt settles the marker is gone and the next attempt is admitted.
    await ledger.updateNode(planId, "solo", { status: "failed" });
    expect((await stateOf(planId, "solo")).active_attempt).toBeUndefined();
    expect((await peer.reserveNodeAdmission(planId, "solo", { jobId: "job-b" })).ok).toBe(true);

    // A running attempt whose owner is proven gone holds nothing: the new attempt replaces it and the dead marker goes with it.
    const dead = { pid: exitedPid(), host_id: currentHostId() };
    expect((await ledger.reserveNodeAdmission(planId, "main", { jobId: "ghost", owner: dead })).ok).toBe(true);
    await ledger.updateNode(planId, "main", { status: "running" });
    expect(await stateOf(planId, "main")).toMatchObject({ status: "running", active_attempt: { job_id: "ghost", ...dead } });
    expect((await peer.reserveNodeAdmission(planId, "main", { jobId: "job-d" })).ok).toBe(true);
    expect(await stateOf(planId, "main")).toMatchObject({ status: "queued", latest_job_id: "job-d", reservation: { job_id: "job-d" } });
    expect((await stateOf(planId, "main")).active_attempt).toBeUndefined();
  });

  it("rolls a fresh attempt back to the attempt it replaced as that one is NOW: finished if it finished meanwhile, never a ghost `running`", async () => {
    const planId = await savePlan([
      { id: "main", title: "Main", task_type: "research" },
      { id: "solo", title: "Solo", task_type: "research", optional: true },
    ]);
    /** The transition a finished job writes: it answers only for the attempt it belongs to. */
    const finish = (jobId: string, status: JobRecord["status"]) => (state: { latest_job_id?: string }) =>
      state.latest_job_id === jobId ? { ...state, status } : undefined;
    const dead = { pid: exitedPid(), host_id: currentHostId() };
    const startRunning = async (id: string, jobId: string) => {
      expect((await ledger.reserveNodeAdmission(planId, id, { jobId })).ok).toBe(true);
      await ledger.updateNode(planId, id, { status: "running" });
    };

    // Attempt A runs. A `fresh` attempt B is queued beside it by a runner that then dies, and A finishes while B is still queued.
    await startRunning("solo", "job-a");
    expect((await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-b", supersedeRunning: true, owner: dead })).ok).toBe(true);
    expect(await ledger.settlePlanNodeTerminal(planId, "solo", finish("job-a", "failed"), { jobId: "job-a", status: "failed" }))
      .toMatchObject({ node_updated: false });
    // B still holds the node; what its reservation would restore has followed A to its end.
    expect(await stateOf(planId, "solo")).toMatchObject({
      status: "queued", latest_job_id: "job-b", reservation: { job_id: "job-b", previous_state: { status: "failed", latest_job_id: "job-a" } },
    });
    // B's dead reservation is rolled back: the node shows A's real outcome, with no owner marker and nothing `running`.
    expect(await ledger.rollbackDeadNodeReservation(planId, "solo", "job-b")).toMatchObject({ rolled_back: true });
    const restored = await stateOf(planId, "solo");
    expect(restored).toMatchObject({ status: "failed", latest_job_id: "job-a" });
    expect(restored.active_attempt).toBeUndefined();
    expect(restored.reservation).toBeUndefined();
    // So an ordinary retry (no `fresh`) is admitted, instead of being refused by an attempt that no longer exists.
    expect((await new PlanLedger(dir).reserveNodeAdmission(planId, "solo", { jobId: "job-c" })).ok).toBe(true);

    // The same when B's own runner gives the reservation back with the snapshot it took while A was still running.
    await startRunning("main", "job-a2");
    const fresh = await ledger.reserveNodeAdmission(planId, "main", { jobId: "job-b2", supersedeRunning: true });
    expect(fresh).toMatchObject({ ok: true, snapshot: { status: "running", latest_job_id: "job-a2" } });
    await ledger.settlePlanNodeTerminal(planId, "main", finish("job-a2", "completed"), { jobId: "job-a2", status: "completed" });
    if (fresh.ok) await ledger.releaseNodeAdmission(planId, "main", "job-b2", fresh.snapshot);
    const released = await stateOf(planId, "main");
    expect(released).toMatchObject({ status: "completed", latest_job_id: "job-a2" });
    expect(released.active_attempt).toBeUndefined();
  });

  it("rolls a fresh attempt back to a still-running attempt together with its owner, so the node stays held by it", async () => {
    const planId = await savePlan([
      { id: "main", title: "Main", task_type: "research" },
      { id: "solo", title: "Solo", task_type: "research", optional: true },
    ]);
    const heldBy = (jobId: string) => ({ ok: false, reason: "active", job_id: jobId });
    const owner = { job_id: "job-a", pid: process.pid, host_id: currentHostId() };
    const dead = { pid: exitedPid(), host_id: currentHostId() };

    // Attempt A runs, owned by this (live) runner. A `fresh` attempt B is queued beside it by a runner that then dies.
    expect((await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-a" })).ok).toBe(true);
    await ledger.updateNode(planId, "solo", { status: "running" });
    expect(await stateOf(planId, "solo")).toMatchObject({ status: "running", active_attempt: owner });
    expect((await ledger.reserveNodeAdmission(planId, "solo", { jobId: "job-b", supersedeRunning: true, owner: dead })).ok).toBe(true);
    expect((await stateOf(planId, "solo")).reservation).toMatchObject({ job_id: "job-b", previous_state: { status: "running", active_attempt: owner } });

    // B is rolled back while A is still running: A comes back as `running` WITH its owner marker.
    expect(await ledger.rollbackDeadNodeReservation(planId, "solo", "job-b")).toMatchObject({ rolled_back: true });
    const restored = await stateOf(planId, "solo");
    expect(restored).toMatchObject({ status: "running", latest_job_id: "job-a", active_attempt: owner });
    expect(restored.reservation).toBeUndefined();
    // The node is therefore still held: a third ordinary attempt, a reroute and a skip are refused while A runs.
    const peer = new PlanLedger(dir);
    expect(await peer.reserveNodeAdmission(planId, "solo", { jobId: "job-c" })).toEqual(heldBy("job-a"));
    expect(await peer.reserveNodeReroute(planId, "solo", { jobId: "job-r", maxReroutes: 4, expectedLatestJobId: "job-a" }))
      .toEqual({ ok: false, reason: "active" });
    expect(await peer.skipNode(planId, "solo", "Not needed.")).toEqual(heldBy("job-a"));
    // Once A settles, the next attempt is admitted.
    await ledger.updateNode(planId, "solo", { status: "completed" });
    expect((await peer.reserveNodeAdmission(planId, "solo", { jobId: "job-c" })).ok).toBe(true);

    // A running attempt whose own runner is gone is never restored as a holder: only its state comes back.
    expect((await ledger.reserveNodeAdmission(planId, "main", { jobId: "ghost", owner: dead })).ok).toBe(true);
    await ledger.updateNode(planId, "main", { status: "running" });
    const fresh = await ledger.reserveNodeAdmission(planId, "main", { jobId: "job-f", supersedeRunning: true });
    expect(fresh.ok).toBe(true);
    if (fresh.ok) await ledger.releaseNodeAdmission(planId, "main", "job-f", fresh.snapshot);
    expect(await stateOf(planId, "main")).toMatchObject({ status: "running", latest_job_id: "ghost", active_attempt: { job_id: "ghost", ...dead } });
    expect((await peer.reserveNodeAdmission(planId, "main", { jobId: "job-d" })).ok).toBe(true);
  });

  it("gives a dead reservation's budget admission and client_request_id back in the write that rolls its node back", async () => {
    const record = buildPersistedPlanRecord(buildPlanPreview({
      config, subtasks: [{ id: "scan", title: "Scan", task_type: "review" }, { id: "other", title: "Other", task_type: "review" }],
    }));
    record.budget_policy = { max_jobs: 2, wind_down_ratio: 1 };
    await ledger.savePlan(record);
    const planId = record.plan_id;
    const usage = async () => (await new PlanLedger(dir).loadPlan(planId))!.budget_usage!;
    const dead = { pid: exitedPid(), host_id: currentHostId() };

    // A live job and a ghost fill the budget: the ghost was counted under its client_request_id, reserved its node, and died there.
    expect(await ledger.reservePlanAdmission(planId, { jobId: "live-job", clientRequestId: "request-live" })).toMatchObject({ allowed: true });
    expect((await ledger.reserveNodeAdmission(planId, "other", { jobId: "live-job" })).ok).toBe(true);
    expect(await ledger.reservePlanAdmission(planId, { jobId: "ghost", clientRequestId: "request-ghost" })).toMatchObject({ allowed: true });
    expect((await ledger.reserveNodeAdmission(planId, "scan", { jobId: "ghost", owner: dead })).ok).toBe(true);
    // The next admission finds the budget full, which halts the plan; a retry of the ghost's request is answered with the ghost.
    expect(await ledger.reservePlanAdmission(planId, { jobId: "third" })).toMatchObject({ allowed: false, reason: "budget_exhausted" });
    expect((await ledger.loadPlan(planId))!.halt_state).toMatchObject({ reason: "budget_exhausted", triggering_metric: "jobs" });
    expect(await ledger.reservePlanAdmission(planId, { jobId: "retry", clientRequestId: "request-ghost" }))
      .toMatchObject({ allowed: true, already_counted: true, existing_job_id: "ghost" });

    // Negative control: a live owner's reservation is not rolled back, and its admission stays counted.
    expect(await ledger.rollbackDeadNodeReservation(planId, "other", "live-job")).toMatchObject({ rolled_back: false, admission_released: false });
    expect(await usage()).toMatchObject({ admitted_jobs: 2, admitted_job_ids: ["live-job", "ghost"] });

    // The halt only the ghost's admission caused is lifted with it, and so is the auto-advance pause that halt had set.
    expect(await new PlanLedger(dir).rollbackDeadNodeReservation(planId, "scan", "ghost")).toEqual({
      rolled_back: true, admission_released: true, cleared_halt: true, restored_auto_advance: true,
    });
    const after = await usage();
    expect(after).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["live-job"] });
    expect(Object.keys(after.admitted_request_ids ?? {})).toEqual(["request-live"]);
    expect(Object.keys(after.admitted_timestamps ?? {})).toEqual(["live-job"]);
    const lifted = (await ledger.loadPlan(planId))!;
    expect(lifted.halt_state).toBeUndefined();
    expect(lifted.auto_advance_paused).toBe(false);
    // The retry is a new admission now: it is counted once, as its own job.
    expect(await ledger.reservePlanAdmission(planId, { jobId: "retry", clientRequestId: "request-ghost" }))
      .toMatchObject({ allowed: true, already_counted: false });
    expect(await usage()).toMatchObject({ admitted_jobs: 2, admitted_job_ids: ["live-job", "retry"] });
  });

  it("saves the route of every reroute and never gives two candidates of a tournament the same model, also when they race", async () => {
    const record = buildPersistedPlanRecord(buildPlanPreview({
      config,
      subtasks: ["first", "second", "third", "plain"].map((id) => ({ id, title: id, task_type: "research" as const })),
    }));
    const candidates = ["first", "second", "third"];
    for (const [index, id] of candidates.entries()) {
      Object.assign(record.nodes[id], { tournament_group: "contest", candidate_index: index, harness: "claude", model: `planned-${id}`, effort: "low" });
    }
    await ledger.savePlan(record);
    const planId = record.plan_id;
    for (const id of [...candidates, "plain"]) await ledger.updateNode(planId, id, { latest_job_id: `failed-${id}`, status: "failed" });
    const moveTo = (id: string, model: string, target: PlanLedger = ledger) => target.reserveNodeReroute(planId, id, {
      jobId: `reroute-${id}-${model}`, maxReroutes: 4, expectedLatestJobId: `failed-${id}`, route: { harness: "codex", model, effort: "medium" },
    });
    const modelOf = async (id: string) => (await new PlanLedger(dir).loadPlan(planId))!.nodes[id].model;

    // A reroute without a caller's client_request_id (auto_advance) saves its route exactly like a caller's does.
    expect(await moveTo("first", "fallback")).toMatchObject({ ok: true, reroutes_used: 1 });
    expect((await ledger.loadPlan(planId))!.nodes.first).toMatchObject({ harness: "codex", model: "fallback", effort: "medium", selection_source: "reroute" });
    // The next candidate's reroute is judged against where the first one runs now, not where it was planned.
    expect(await moveTo("second", "fallback")).toEqual({ ok: false, reason: "tournament_diversity" });
    expect(await modelOf("second")).toBe("planned-second");
    expect((await new PlanLedger(dir).loadPlan(planId))!.nodes.second.state.reroutes).toBeUndefined();
    // The model the first candidate left is free again; a node outside the tournament is never held to the rule.
    expect((await moveTo("plain", "fallback")).ok).toBe(true);
    expect((await moveTo("second", "planned-first")).ok).toBe(true);

    // Two candidates rerouted to one model at the same moment, through separate ledger instances: exactly one gets it.
    const racedPlan = buildPersistedPlanRecord(buildPlanPreview({
      config, subtasks: ["left", "right"].map((id) => ({ id, title: id, task_type: "research" as const })),
    }));
    for (const [index, id] of ["left", "right"].entries()) {
      Object.assign(racedPlan.nodes[id], { tournament_group: "contest", candidate_index: index, model: `planned-${id}` });
      racedPlan.nodes[id].state = { latest_job_id: `failed-${id}`, status: "failed" };
    }
    await ledger.savePlan(racedPlan);
    const raced = await Promise.all(["left", "right"].map((id) => new PlanLedger(dir).reserveNodeReroute(racedPlan.plan_id, id, {
      jobId: `reroute-${id}`, maxReroutes: 4, expectedLatestJobId: `failed-${id}`, route: { harness: "codex", model: "shared", effort: "medium" },
    })));
    expect(raced.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(raced.find((outcome) => !outcome.ok)).toEqual({ ok: false, reason: "tournament_diversity" });
    const racedNodes = (await ledger.loadPlan(racedPlan.plan_id))!.nodes;
    expect([racedNodes.left.model, racedNodes.right.model].filter((model) => model === "shared")).toHaveLength(1);
  });

  it("never lets a late terminal settlement revive a skipped node, while its usage is still counted once", async () => {
    const record = buildPersistedPlanRecord(buildPlanPreview({
      config,
      subtasks: [{ id: "main", title: "Main", task_type: "research" }, { id: "extra", title: "Extra", task_type: "research", optional: true }],
    }));
    record.kill_after_consecutive_failures = 5;
    await ledger.savePlan(record);
    const planId = record.plan_id;
    await ledger.updateNode(planId, "extra", { latest_job_id: "late", status: "failed" });
    expect((await ledger.skipNode(planId, "extra", "Not needed.")).ok).toBe(true);

    const settle = (subtaskId: string, jobId: string) => new PlanLedger(dir).settlePlanNodeTerminal(
      planId, subtaskId, (state) => ({ ...state, latest_job_id: jobId, status: "completed" }), { jobId, status: "completed" });
    expect(await settle("extra", "late")).toMatchObject({ node_updated: false });
    expect(await stateOf(planId, "extra")).toMatchObject({ status: "skipped", skip_reason: "Not needed." });
    expect(computePlanProgress((await ledger.loadPlan(planId))!)).toMatchObject({ completed_nodes: 0, skipped_nodes: 1, skipped: ["extra"] });
    // A replayed settlement changes neither the node nor the count.
    expect(await settle("extra", "late")).toMatchObject({ node_updated: false });
    expect((await ledger.loadPlan(planId))!.budget_usage?.counted_job_ids).toEqual(["late"]);

    // Negative control: the same settlement does land on a node that was not skipped.
    expect(await settle("main", "main-1")).toMatchObject({ node_updated: true });
    expect(await stateOf(planId, "main")).toMatchObject({ status: "completed", latest_job_id: "main-1" });
    expect((await ledger.loadPlan(planId))!.budget_usage?.counted_job_ids).toEqual(["late", "main-1"]);
  });

  it("persists an attempt's MCP tightening with its reservation, and only ever narrows the plan's own", async () => {
    const planId = await savePlan([{ id: "scan", title: "Scan", task_type: "review" }, { id: "other", title: "Other", task_type: "review" }]);
    const tightest = (current: PersistedMcpTightening | undefined): PersistedMcpTightening => ({ ...current, inherit_mcp: false });
    const read = async () => {
      const plan = (await new PlanLedger(dir).loadPlan(planId))!;
      return { plan: plan.mcp_tightening, scan: plan.nodes.scan.state.mcp_tightening, other: plan.nodes.other.state.mcp_tightening };
    };

    // Negative control: an attempt that records nothing leaves nothing behind.
    const plain = await ledger.reserveNodeAdmission(planId, "other", { jobId: "plain" });
    expect(plain).not.toHaveProperty("plan_mcp_tightening");
    expect(await read()).toEqual({ plan: undefined, scan: undefined, other: undefined });
    // An empty tightening is "ran with no restriction", which is recorded and differs from "not known".
    const open = await ledger.reserveNodeAdmission(planId, "scan", { jobId: "open", mcp: { node: {} } });
    expect(await read()).toEqual({ plan: undefined, scan: {}, other: undefined });
    if (open.ok) await ledger.releaseNodeAdmission(planId, "scan", "open", open.snapshot);
    expect((await read()).scan).toBeUndefined();

    const first = await ledger.reserveNodeAdmission(planId, "scan", {
      jobId: "first", mcp: { node: { mcp_allowlist: ["docs"] }, foldIntoPlan: (current) => ({ ...current, mcp_allowlist: ["docs"] }) },
    });
    expect(first).toMatchObject({ ok: true, plan_mcp_tightening: { mcp_allowlist: ["docs"] } });
    expect(await read()).toEqual({ plan: { mcp_allowlist: ["docs"] }, scan: { mcp_allowlist: ["docs"] }, other: undefined });

    // The rerouted attempt writes its own tightening in the write that queues it; a fold that returns nothing keeps the plan's.
    await ledger.updateNode(planId, "scan", { status: "failed" });
    const rerouted = await ledger.reserveNodeReroute(planId, "scan", {
      jobId: "second", maxReroutes: 4, expectedLatestJobId: "first", mcp: { node: { inherit_mcp: false }, foldIntoPlan: () => undefined },
    });
    expect(rerouted).toMatchObject({ ok: true, plan_mcp_tightening: { mcp_allowlist: ["docs"] } });
    expect(await read()).toEqual({ plan: { mcp_allowlist: ["docs"] }, scan: { inherit_mcp: false }, other: undefined });
    // A refused admission gives the node's own record back; what the plan already narrowed to stays.
    if (rerouted.ok) await ledger.releaseNodeReroute(planId, "scan", "second", rerouted.snapshot);
    expect(await read()).toEqual({ plan: { mcp_allowlist: ["docs"] }, scan: { mcp_allowlist: ["docs"] }, other: undefined });

    expect(await ledger.tightenPlanMcp(planId, tightest)).toEqual({ mcp_allowlist: ["docs"], inherit_mcp: false });
    expect(await ledger.tightenPlanMcp("no-such-plan", tightest)).toBeUndefined();
    expect((await read()).plan).toEqual({ mcp_allowlist: ["docs"], inherit_mcp: false });
  });
});

describe("node-level reroute and skip in the runner", { timeout: 20_000 }, () => {
  let root: string;
  let repo: string;
  let runner: OrchestratorRunner;
  let runners: OrchestratorRunner[];
  let mcpCloses: Array<() => Promise<void>>;
  /** What every started attempt was launched with, oldest first. */
  let invocations: Array<{ mode: string; inheritMcp: boolean; mcpAllowlist?: readonly string[] }>;
  /** Whether the mock CLI of the next runner declares that it loads MCP servers one by one in write mode. */
  let selectiveMcp: boolean;

  function createAdapter(): CliAdapter {
    return {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      ...(selectiveMcp ? {
        ecosystemEnvelopes: {
          readonly: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "enforced" },
          write: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "selective_allowlist" },
        },
      } : {}),
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        invocations.push({
          mode: input.mode, inheritMcp: input.inheritMcp, ...(input.mcpAllowlist !== undefined ? { mcpAllowlist: [...input.mcpAllowlist] } : {}),
        });
        const at = input.prompt.lastIndexOf(SCRIPT_MARKER);
        const code = at >= 0 ? input.prompt.slice(at + SCRIPT_MARKER.length) : input.prompt;
        return { command: process.execPath, args: ["-e", code], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode: "buffered" };
      },
      createStreamParser() {
        const text: string[] = [];
        const actions = new BoundedEventQueue<never>();
        const turns = new BoundedEventQueue<AssistantTurnEvent>();
        return {
          pushLine(line) {
            if (!line) return;
            const value = JSON.parse(line) as unknown;
            if (typeof value === "string") text.push(value);
          },
          finish(input) {
            if (input.exitCode === OVERLOADED_EXIT) {
              return { ok: false, summary: text.join("\n"), error: { code: "PROVIDER_OVERLOADED", message: "The provider is overloaded.", retryable: true } };
            }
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

  /** A runner over the shared run directory; `config` is appended to the `[defaults]` table (a later table may follow it). */
  async function makeRunner(config = "", env: NodeJS.ProcessEnv = {}): Promise<OrchestratorRunner> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, `[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 6\n${config}\n`);
    const adapter = createAdapter();
    const created = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: {
        get: () => adapter,
        async probeHarness() { throw new Error("No live probe expected"); },
        // Every harness counts as installed and logged in, so a reroute has targets.
        getCachedHealth: (id, harness) => ({
          harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
          security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
        }),
      },
      runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env, terminateGraceMs: 80, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    runners.push(created);
    return created;
  }

  /** Replaces the current runner with a fresh one over the same directories, as a restarted server would. */
  async function restart(config = ""): Promise<void> {
    await runner.shutdown();
    runner = await makeRunner(config);
  }

  async function connectMcp(target: OrchestratorRunner) {
    const configManager = new ConfigManager({ userPath: join(root, "override.toml") });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: hostFreeRegistry(), runner: target, settleMs: 0 });
    const client = new Client({ name: "node-reroute-skip", version: "1.0.0" });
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
      return { isError: reply.isError === true, data: JSON.parse(text) as Record<string, any> };
    };
  }

  async function waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, what: string): Promise<T> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    for (;;) {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise((resolveWait) => setTimeout(resolveWait, POLL_MS));
    }
  }

  const savePlan = (plan: StoredPlan): void => runner.savePlan(plan);
  /** The plan's persisted record once every pending ledger write has landed. */
  async function persisted(planId: string) {
    const plan = await runner.getPersistedPlan(planId);
    if (!plan) throw new Error(`Plan ${planId} is not stored.`);
    return plan;
  }
  const stateOf = async (planId: string, id = "scan") => (await persisted(planId)).nodes[id].state;
  const eventsOf = async (planId: string) => {
    await persisted(planId);
    return (await readPlanTimeline({ planId, plansDir: join(root, "runs", "plans") })).events;
  };
  const isDone = (job: JobRecord | undefined) => job !== undefined && job.status !== "queued" && job.status !== "running";
  /** Resolves once every auto_advance step the plan has in flight has ended, whether it launched something or not. */
  async function advanceSettled(planId: string): Promise<void> {
    const steps = (runner as unknown as { inFlightPlanAdmissions: Map<string, Set<Promise<unknown>>> }).inFlightPlanAdmissions;
    await Promise.allSettled([...(steps.get(planId) ?? [])]);
  }

  /** Saves a one-node plan and fails its node `scan` once with a job-scoped failure that is safe to reroute. */
  async function failedNode(planId: string, extra: Partial<PlanItem> = {}): Promise<JobRecord> {
    savePlan({ plan_id: planId, cwd: repo, items: [readonlyItem("scan", extra)] });
    const failed = await runner.run({ plan_id: planId, subtask_id: "scan", prompt: FAIL });
    expect(failed).toMatchObject({ status: "failed", error: { code: "NON_ZERO_EXIT", safe_to_reroute: true } });
    return failed;
  }
  let requestSeq = 0;
  /** A caller reroute of node `scan`; every call gets its own `client_request_id` unless one is given. */
  const reroute = (planId: string, extra: Partial<RunJobRequest> = {}) => runner.run({
    plan_id: planId, subtask_id: "scan", reroute: true, client_request_id: `${planId}-${requestSeq += 1}`, prompt: OK, ...extra,
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-w4-")));
    runners = [];
    mcpCloses = [];
    invocations = [];
    selectiveMcp = false;
    repo = join(root, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
      cwd: repo, stdio: ["ignore", "pipe", "pipe"],
    });
    git("init", "-q");
    await writeFile(join(repo, "tracked.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "Initial");
    runner = await makeRunner();
  });

  afterEach(async () => {
    try {
      for (const close of mcpCloses) await close();
      for (const created of runners) await created.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  describe("orch_run with reroute: true", () => {
    it("moves a failed node to the next eligible route, spends one shared reroute and journals it", async () => {
      const failed = await failedNode("next");
      const job = await reroute("next");
      expect(job).toMatchObject({ status: "completed", plan_id: "next", subtask_id: "scan" });
      expect(`${job.harness}/${job.model}`).not.toBe(`${failed.harness}/${failed.model}`);

      const plan = await persisted("next");
      expect(plan.nodes.scan).toMatchObject({ harness: job.harness, model: job.model, selection_source: "reroute" });
      expect(plan.nodes.scan.state).toMatchObject({
        status: "completed", latest_job_id: job.job_id, reroutes: 1, failed_routes: [{ harness: failed.harness, model: failed.model }],
      });
      expect((await eventsOf("next")).filter((event) => event.kind === "node_rerouted")).toMatchObject([{
        subtask_id: "scan", job_id: job.job_id, from_route: `${failed.harness}/${failed.model}`, to_route: `${job.harness}/${job.model}`,
        reroutes_used: 1, source: "caller",
      }]);
      expect(await runner.getPlanProgress("next")).toMatchObject({ completed_nodes: 1, failed_nodes: 0, skipped_nodes: 0, skipped: [] });
    });

    it("runs a named route at a named effort, and never a route that already failed on the node", async () => {
      const failed = await failedNode("named");
      await expect(reroute("named", { harness: failed.harness, model: failed.model })).rejects.toMatchObject({
        code: "REROUTE_NOT_ALLOWED", retryable: false, safe_to_reroute: false, details: { reason: "same_failed_route" },
      });
      await expect(reroute("named", { model: "no-such-model" })).rejects.toMatchObject({ code: "MODEL_UNSUPPORTED" });
      // Neither refusal spent a slot or started a job.
      expect((await stateOf("named")).reroutes).toBeUndefined();
      expect(runner.listJobs({ planId: "named" })).toHaveLength(1);

      const job = await reroute("named", { model: "claude-opus-5-5", effort: "medium" });
      expect(job).toMatchObject({ status: "completed", harness: "claude", model: "claude-opus-5-5", effort: "medium" });
      expect(await stateOf("named")).toMatchObject({ reroutes: 1, status: "completed" });
    });

    it("needs plan_id, subtask_id and client_request_id, and changes nothing but the route", async () => {
      const failed = await failedNode("strict");
      const base = { plan_id: "strict", subtask_id: "scan", reroute: true, prompt: OK } as const;
      await expect(runner.run({ ...base })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.run({ ...base, subtask_id: undefined, client_request_id: "strict-a" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.run({ reroute: true, cwd: repo, model: "claude-opus-5-5", mode: "readonly", prompt: OK, client_request_id: "strict-b" }))
        .rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(reroute("strict", { subtask_id: "nope" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      const changes: Array<Partial<RunJobRequest>> = [
        { mode: "write" }, { isolation: "worktree" }, { role: "review" }, { output: "verdict" }, { scope: ["src"] }, { acceptance: ["A1"] },
        { continue_from_job_id: failed.job_id },
      ];
      for (const change of changes) {
        await expect(reroute("strict", change), JSON.stringify(change)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      expect((await stateOf("strict")).reroutes).toBeUndefined();
      expect(runner.listJobs({ planId: "strict" })).toHaveLength(1);
    });

    it("never widens the MCP policy the failed attempt ran under", async () => {
      savePlan({ plan_id: "mcp-policy", cwd: repo, items: [readonlyItem("scan")] });
      const failed = await runner.run({ plan_id: "mcp-policy", subtask_id: "scan", prompt: FAIL, inherit_mcp: false });
      expect(failed.status).toBe("failed");
      await expect(reroute("mcp-policy", { inherit_mcp: true })).rejects.toMatchObject({ code: "SANDBOX_POLICY_VIOLATION", retryable: false });
      expect((await stateOf("mcp-policy")).reroutes).toBeUndefined();
      expect((await reroute("mcp-policy")).status).toBe("completed");
    });

    it("follows a failure only: an untouched, a completed and an active node are refused", async () => {
      savePlan({ plan_id: "idle", cwd: repo, items: [readonlyItem("scan")] });
      await expect(reroute("idle")).rejects.toMatchObject({
        code: "REROUTE_NOT_ALLOWED", retryable: false, safe_to_reroute: false, details: { reason: "no_failure" },
      });
      expect((await runner.run({ plan_id: "idle", subtask_id: "scan" })).status).toBe("completed");
      await expect(reroute("idle")).rejects.toMatchObject({
        code: "REROUTE_NOT_ALLOWED", retryable: false, safe_to_reroute: false, details: { reason: "completed" },
      });

      savePlan({ plan_id: "busy", cwd: repo, items: [readonlyItem("scan", { prompt: SLOW })] });
      const active = await runner.run({ plan_id: "busy", subtask_id: "scan", async: true });
      await expect(reroute("busy")).rejects.toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
      await runner.cancelJob(active.job_id);
      expect(runner.listJobs({ planId: "busy" })).toHaveLength(1);
    });

    it("never reroutes a timeout (it is continued on the same model) or a failure that is not safe to reroute", async () => {
      savePlan({ plan_id: "slow", cwd: repo, items: [readonlyItem("scan")] });
      const timedOut = await runner.run({ plan_id: "slow", subtask_id: "scan", prompt: SLOW, timeout_sec: 1, strict_timeout: true });
      expect(timedOut).toMatchObject({ status: "timed_out", error: { code: "TIMEOUT" } });
      await expect(reroute("slow")).rejects.toMatchObject({
        code: "REROUTE_NOT_ALLOWED", retryable: false, safe_to_reroute: false, details: { reason: "timeout_same_model", job_id: timedOut.job_id },
      });

      savePlan({ plan_id: "dirty", cwd: repo, items: [{ ...BASE_ITEM, id: "scan", mode: "write", isolation: "shared" }] });
      const unsafe = await runner.run({
        plan_id: "dirty", subtask_id: "scan", prompt: script('require("node:fs").writeFileSync("partial.txt", "partial"); process.exitCode = 2;'),
      });
      expect(unsafe).toMatchObject({ status: "failed", error: { code: "NON_ZERO_EXIT", safe_to_reroute: false } });
      await expect(reroute("dirty")).rejects.toMatchObject({
        code: "REROUTE_NOT_ALLOWED", retryable: false, safe_to_reroute: false, details: { reason: "not_safe_to_reroute", error_code: "NON_ZERO_EXIT" },
      });
      for (const planId of ["slow", "dirty"]) {
        expect((await stateOf(planId)).reroutes).toBeUndefined();
        expect(runner.listJobs({ planId })).toHaveLength(1);
      }
    });

    it("refuses to move one peer deliverable off the route its peers share", async () => {
      await failedNode("peers", { peer_group: "stage-review" });
      await expect(reroute("peers")).rejects.toMatchObject({
        code: "CAPABILITY_MISMATCH", retryable: false, safe_to_reroute: false, details: { reason: "peer_route_skew", peer_group: "stage-review" },
      });
      expect((await stateOf("peers")).reroutes).toBeUndefined();
    });

    it("records a pre-spawn availability failure on a never-started node and lets that node be rerouted", async () => {
      await restart('\n[models."claude-sonnet-5-5"]\nenabled = false');
      savePlan({ plan_id: "down", cwd: repo, items: [readonlyItem("scan")] });
      const refusal = await runner.run({ plan_id: "down", subtask_id: "scan" }).catch((cause: unknown) => cause);
      expect(refusal).toMatchObject({ code: "MODEL_UNSUPPORTED" });
      expect((await stateOf("down")).last_admission_error).toMatchObject({
        code: "MODEL_UNSUPPORTED", harness: "claude", model: "claude-sonnet-5-5", at: expect.any(String),
      });
      expect(runner.listJobs({ planId: "down" })).toEqual([]);

      const job = await reroute("down");
      expect(job.status).toBe("completed");
      expect(job.model).not.toBe("claude-sonnet-5-5");
      expect(await stateOf("down")).toMatchObject({ reroutes: 1, failed_routes: [{ harness: "claude", model: "claude-sonnet-5-5" }] });
    });

    it("picks the effort of a named reroute model on the effort the CLI runs at: Claude's `maximum` is native `max`, above max_effort", async () => {
      // `maximum` is ranked `high` by the card, but Claude runs it as `max`: the effort ceiling and the `max` rule judge the native one.
      await restart([
        'max_effort = "high"', '[models."claude-opus-5-5"]', 'efforts = ["low", "medium", "high", "maximum", "max"]',
        'default_effort = "maximum"', 'effort_profile = { maximum = { rank = "high" } }',
      ].join("\n"));
      await failedNode("native");
      const rerouted = await reroute("native", { model: "claude-opus-5-5" });
      expect(rerouted).toMatchObject({ status: "completed", harness: "claude", model: "claude-opus-5-5", effort: "high" });
      expect((await persisted("native")).nodes.scan).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
      // An effort the caller names is never picked for them: it is judged as it is (here refused by the ceiling).
      await failedNode("native-explicit");
      await expect(reroute("native-explicit", { model: "claude-opus-5-5", effort: "maximum" })).rejects.toMatchObject({ code: "CAPABILITY_MISMATCH" });
    });

    it("refuses a named-model reroute without effort when every supported effort maps to native max, while allowing explicit effort", async () => {
      await restart([
        '[models."claude-opus-5-5"]', 'efforts = ["maximum", "max"]', 'default_effort = "maximum"',
        'effort_profile = { maximum = { rank = "high" } }',
      ].join("\n"));
      await failedNode("native-max-only");
      await expect(reroute("native-max-only", { model: "claude-opus-5-5" })).rejects.toMatchObject({
        code: "CAPABILITY_MISMATCH",
        retryable: false,
        details: { reason: "implicit_effort_max", missing_capabilities: ["implicit_effort:max"] },
      });
      // Explicit effort opts into native max when policy allows it.
      const explicit = await reroute("native-max-only", { model: "claude-opus-5-5", effort: "maximum" });
      expect(explicit).toMatchObject({ status: "completed", harness: "claude", model: "claude-opus-5-5", effort: "maximum", native_effort: "max" });
    });

    it("caps reroutes at defaults.max_node_reroutes, across a restart and whatever fresh says", async () => {
      await restart("max_node_reroutes = 1");
      await failedNode("cap");
      const second = await reroute("cap", { prompt: FAIL });
      expect(second).toMatchObject({ status: "failed", error: { safe_to_reroute: true } });
      const limit = {
        code: "REROUTE_LIMIT_EXCEEDED", retryable: false, safe_to_reroute: false, details: { reroutes_used: 1, max_node_reroutes: 1 },
      };
      await expect(reroute("cap")).rejects.toMatchObject(limit);
      await expect(reroute("cap", { fresh: true })).rejects.toMatchObject(limit);
      expect(runner.listJobs({ planId: "cap" })).toHaveLength(2);

      await restart("max_node_reroutes = 1");
      await expect(reroute("cap")).rejects.toMatchObject(limit);
      await expect(reroute("cap", { fresh: true })).rejects.toMatchObject(limit);
      expect((await stateOf("cap")).reroutes).toBe(1);

      // The cap is read from the live config: raising it opens the next slot, and 0 closes every one.
      await restart("max_node_reroutes = 2");
      expect((await reroute("cap")).status).toBe("completed");
      expect((await stateOf("cap")).reroutes).toBe(2);
      await restart("max_node_reroutes = 0");
      await failedNode("off");
      await expect(reroute("off")).rejects.toMatchObject({ code: "REROUTE_LIMIT_EXCEEDED", details: { reroutes_used: 0, max_node_reroutes: 0 } });
    });

    it("shares one budget between auto_advance reroutes and caller reroutes", async () => {
      await restart("max_node_reroutes = 1");
      savePlan({ plan_id: "auto", cwd: repo, auto_advance: true, items: [readonlyItem("scan", { prompt: OVERLOADED })] });
      const failed = await runner.run({ plan_id: "auto", subtask_id: "scan", prompt: OVERLOADED });
      expect(failed.error).toMatchObject({ code: "PROVIDER_OVERLOADED", safe_to_reroute: true });
      // auto_advance spends the node's only reroute; the rerouted attempt is overloaded as well.
      const rerouted = await waitFor(
        () => runner.listJobs({ planId: "auto" }).find((job) => job.job_id !== failed.job_id && isDone(job)), "the auto_advance reroute");
      expect(rerouted).toMatchObject({ status: "failed", subtask_id: "scan" });
      await waitFor(async () => (await stateOf("auto")).latest_job_id === rerouted.job_id && (await stateOf("auto")).status === "failed", "the ledger");
      expect((await stateOf("auto")).reroutes).toBe(1);
      expect((await eventsOf("auto")).filter((event) => event.kind === "node_rerouted")).toMatchObject([{
        job_id: rerouted.job_id, reroutes_used: 1, source: "auto_advance", from_route: `${failed.harness}/${failed.model}`,
      }]);

      await expect(reroute("auto")).rejects.toMatchObject({
        code: "REROUTE_LIMIT_EXCEEDED", details: { reroutes_used: 1, max_node_reroutes: 1 },
      });
      // The spent budget also stops auto_advance: the second failure started nothing.
      expect(runner.listJobs({ planId: "auto" })).toHaveLength(2);
      expect((await stateOf("auto")).reroutes).toBe(1);
    });

    it("answers a retried client_request_id with the same job, also after a restart, and refuses a changed payload", async () => {
      await failedNode("idem");
      const request = { client_request_id: "idem-request" };
      const first = await reroute("idem", request);
      expect(first.status).toBe("completed");
      expect((await reroute("idem", request)).job_id).toBe(first.job_id);
      await expect(reroute("idem", { ...request, prompt: script(say("other")) })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

      await restart();
      expect((await reroute("idem", request)).job_id).toBe(first.job_id);
      await expect(reroute("idem", { ...request, prompt: script(say("other")) })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      expect((await stateOf("idem")).reroutes).toBe(1);
    });

    it("lets exactly one of two concurrent reroutes of the same failure through", async () => {
      await failedNode("race");
      const outcomes = await Promise.allSettled([reroute("race", { prompt: SLOW, async: true }), reroute("race", { prompt: SLOW, async: true })]);
      const admitted = outcomes.filter((outcome): outcome is PromiseFulfilledResult<JobRecord> => outcome.status === "fulfilled");
      const refused = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      expect(admitted).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
      expect(runner.listJobs({ planId: "race" })).toHaveLength(2);
      expect((await stateOf("race")).reroutes).toBe(1);
      await runner.cancelJob(admitted[0].value.job_id);
    });

    it("keeps the single CONTENT_REFUSAL reroute as its own cap next to the shared one: the stricter stop wins", async () => {
      savePlan({ plan_id: "refusal", cwd: repo, items: [readonlyItem("scan", { prompt: REFUSE })] });
      const refused = await runner.run({ plan_id: "refusal", subtask_id: "scan" });
      expect(refused.error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "reroute_independent_once" });
      // Another model of the refuser's own vendor is not independent: the refusal gate answers, and nothing is spent.
      await expect(reroute("refusal", { model: "claude-opus-5-5", effort: "medium" })).rejects.toMatchObject({ code: "CONTENT_REFUSAL" });
      expect(await stateOf("refusal")).not.toHaveProperty("reroutes");

      // The one refusal reroute goes to an independent vendor and spends both counters.
      const rerouted = await reroute("refusal", { prompt: REFUSE });
      expect(rerouted).toMatchObject({ status: "failed", error: { code: "CONTENT_REFUSAL", remediation: "stop" } });
      expect(rerouted.model.startsWith("claude-")).toBe(false);
      expect(await stateOf("refusal")).toMatchObject({ refusal_reroutes: 1, reroutes: 1 });

      // The shared budget still has three slots (default 4), yet the refusal cap of one stops the second reroute.
      await expect(reroute("refusal")).rejects.toMatchObject({ code: "CONTENT_REFUSAL", remediation: "stop" });
      expect(await stateOf("refusal")).toMatchObject({ refusal_reroutes: 1, reroutes: 1 });
      expect(runner.listJobs({ planId: "refusal" })).toHaveLength(2);

      // And the other way round: an open refusal reroute is still stopped by a spent shared budget.
      await restart("max_node_reroutes = 0");
      savePlan({ plan_id: "refusal-capped", cwd: repo, items: [readonlyItem("scan", { prompt: REFUSE })] });
      expect((await runner.run({ plan_id: "refusal-capped", subtask_id: "scan" })).error).toMatchObject({ code: "CONTENT_REFUSAL" });
      await expect(reroute("refusal-capped")).rejects.toMatchObject({ code: "REROUTE_LIMIT_EXCEEDED" });
      expect((await stateOf("refusal-capped")).refusal_reroutes).toBeUndefined();
    });

    it("keeps the failed attempt's MCP policy across a server restart", async () => {
      savePlan({ plan_id: "mcp-restart", cwd: repo, items: [readonlyItem("scan")] });
      expect((await runner.run({ plan_id: "mcp-restart", subtask_id: "scan", prompt: FAIL, inherit_mcp: false })).status).toBe("failed");
      // Written before the attempt was spawned, on its node and on the plan: the only copy a restarted server has.
      expect((await stateOf("mcp-restart")).mcp_tightening).toEqual({ inherit_mcp: false });
      expect((await persisted("mcp-restart")).mcp_tightening).toEqual({ inherit_mcp: false });

      // The reroute rule answers, by name: not the general rule that no readonly run may ask for MCP.
      const widening = { code: "SANDBOX_POLICY_VIOLATION", retryable: false, message: expect.stringContaining("cannot widen the MCP policy of subtask") };
      await restart();
      await expect(reroute("mcp-restart", { inherit_mcp: true })).rejects.toMatchObject(widening);
      expect((await stateOf("mcp-restart")).reroutes).toBeUndefined();
      expect((await reroute("mcp-restart")).status).toBe("completed");
      // The rerouted attempt is recorded under the policy it inherited, so the next reroute cannot widen it either.
      expect((await stateOf("mcp-restart")).mcp_tightening).toEqual({ inherit_mcp: false });

      // Negative control: an attempt that ran unrestricted is recorded as such, and the reroute rule has nothing to say about it.
      savePlan({ plan_id: "mcp-open", cwd: repo, items: [readonlyItem("scan")] });
      expect((await runner.run({ plan_id: "mcp-open", subtask_id: "scan", prompt: FAIL })).status).toBe("failed");
      expect((await stateOf("mcp-open")).mcp_tightening).toEqual({});
      expect((await persisted("mcp-open")).mcp_tightening).toBeUndefined();
      await restart();
      await expect(reroute("mcp-open", { inherit_mcp: true })).rejects.toMatchObject({
        code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining("A readonly run never loads MCP servers"),
      });
      expect((await reroute("mcp-open")).status).toBe("completed");
    });

    it("reroutes a write attempt with MCP off when the ledger never recorded what that attempt ran under", async () => {
      // The mock harness loads the user's MCP servers in write mode, so "unrestricted" and "MCP off" are told apart.
      const mcpOn = '\n[harnesses.claude]\ninherit_mcp = true';
      await restart(mcpOn);
      const writeNode = { ...BASE_ITEM, id: "scan", mode: "write", isolation: "worktree", prompt: FAIL } as PlanItem;
      for (const planId of ["mcp-recorded", "mcp-legacy"]) {
        savePlan({ plan_id: planId, cwd: repo, items: [writeNode] });
        expect(await runner.run({ plan_id: planId, subtask_id: "scan" }))
          .toMatchObject({ status: "failed", mode: "write", error: { safe_to_reroute: true } });
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: true });
        expect((await stateOf(planId)).mcp_tightening).toEqual({});
      }
      // A third attempt ran with MCP off; of its two durable copies only the node's own survives (the plan's is lost below).
      savePlan({ plan_id: "mcp-node-only", cwd: repo, items: [writeNode] });
      expect((await runner.run({ plan_id: "mcp-node-only", subtask_id: "scan", inherit_mcp: false })).status).toBe("failed");
      expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
      expect((await stateOf("mcp-node-only")).mcp_tightening).toEqual({ inherit_mcp: false });

      // A ledger from before the tightening was recorded: the attempt is there, what it ran under is not.
      await runner.shutdown();
      const ledger = new PlanLedger(join(root, "runs", "plans"));
      const legacy = (await ledger.loadPlan("mcp-legacy"))!;
      delete legacy.nodes.scan.state.mcp_tightening;
      await ledger.savePlan(legacy);
      const nodeOnly = (await ledger.loadPlan("mcp-node-only"))!;
      delete nodeOnly.mcp_tightening;
      await ledger.savePlan(nodeOnly);
      runner = await makeRunner(mcpOn);

      // Both reroutes stay on the same harness, so only the recorded tightening decides.
      const sameHarness = { model: "claude-opus-5-5", effort: "medium" };
      await expect(reroute("mcp-legacy", { ...sameHarness, inherit_mcp: true })).rejects.toMatchObject({
        code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining("cannot widen the MCP policy of subtask"),
      });
      expect((await reroute("mcp-legacy", sameHarness)).status).toBe("completed");
      expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
      expect((await stateOf("mcp-legacy")).mcp_tightening).toEqual({ inherit_mcp: false });
      // The node's own record is read back after the restart and binds the reroute, with no plan-level copy to lean on.
      await expect(reroute("mcp-node-only", { ...sameHarness, inherit_mcp: true })).rejects.toMatchObject({
        code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining("cannot widen the MCP policy of subtask"),
      });
      expect((await reroute("mcp-node-only", sameHarness)).status).toBe("completed");
      expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
      // Negative control: the same restart with the record intact keeps the attempt's unrestricted policy.
      expect((await reroute("mcp-recorded", { ...sameHarness, inherit_mcp: true })).status).toBe("completed");
      expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: true });
    });

    describe("a persisted MCP allowlist on a reroute to a harness configured with another one", () => {
      const CODEX = { harness: "codex", model: "gpt-6.2-sol", effort: "medium" } as const;
      /** The first route (claude) is configured with one allowlist, every other harness with another. */
      const mcpConfig = (claude: string[], others: string[], extra = "") =>
        `inherit_mcp = true\nmcp_allowlist = ${JSON.stringify(others)}\n[harnesses.claude]\nmcp_allowlist = ${JSON.stringify(claude)}${extra}`;
      const writeNode = (prompt: string) => ({ ...BASE_ITEM, id: "scan", mode: "write", isolation: "worktree", prompt }) as PlanItem;
      /** Overloaded on the first attempt of a plan, fine on the next one. */
      const overloadedOnce = (planId: string) => {
        const flag = JSON.stringify(join(root, `${planId}.attempted`));
        return script(`const fs = require("node:fs"); if (fs.existsSync(${flag})) { ${say("ok")} } ` +
          `else { fs.writeFileSync(${flag}, ""); process.exit(${OVERLOADED_EXIT}); }`);
      };

      /** Fails node `scan` once on claude under `allowlist`, which the ledger records before the attempt is spawned. */
      async function failUnderAllowlist(planId: string, allowlist: string[]): Promise<JobRecord> {
        savePlan({ plan_id: planId, cwd: repo, items: [writeNode(FAIL)] });
        const failed = await runner.run({ plan_id: planId, subtask_id: "scan", mcp_allowlist: allowlist });
        expect(failed).toMatchObject({ status: "failed", harness: "claude", error: { safe_to_reroute: true } });
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: true, mcpAllowlist: allowlist });
        expect((await stateOf(planId)).mcp_tightening).toEqual({ mcp_allowlist: allowlist });
        return failed;
      }

      /** Runs node `scan` under `allowlist` with auto_advance on: the first attempt is overloaded and auto_advance reroutes it. */
      async function autoReroutedUnderAllowlist(planId: string, allowlist: string[]): Promise<JobRecord> {
        runner.clearRuntimeDegradations();
        savePlan({ plan_id: planId, cwd: repo, auto_advance: true, items: [writeNode(overloadedOnce(planId))] });
        const failed = await runner.run({ plan_id: planId, subtask_id: "scan", mcp_allowlist: allowlist });
        expect(failed).toMatchObject({ harness: "claude", error: { code: "PROVIDER_OVERLOADED", safe_to_reroute: true } });
        expect((await stateOf(planId)).mcp_tightening).toEqual({ mcp_allowlist: allowlist });
        await advanceSettled(planId);
        const rerouted = await waitFor(
          () => runner.listJobs({ planId }).find((job) => job.job_id !== failed.job_id && isDone(job)), `the auto_advance reroute of ${planId}`);
        expect(rerouted.harness).not.toBe("claude");
        return rerouted;
      }

      beforeEach(() => { selectiveMcp = true; });

      it("keeps only the servers both allowlists name, on a caller reroute after a restart and on auto_advance", async () => {
        const config = mcpConfig(["alpha", "beta"], ["beta", "gamma"]);
        await restart(config);
        await failUnderAllowlist("mcp-overlap", ["alpha", "beta"]);
        // After the restart the ledger's record of the failed attempt is the only copy of what it ran under.
        await restart(config);
        const job = await reroute("mcp-overlap", CODEX);
        expect(job).toMatchObject({ status: "completed", harness: "codex", mode: "write" });
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: true, mcpAllowlist: ["beta"] });
        expect((await stateOf("mcp-overlap")).mcp_tightening).toEqual({ mcp_allowlist: ["beta"] });
        // The caller may narrow further, and still never names a server the failed attempt did not have.
        await failUnderAllowlist("mcp-overlap-named", ["alpha", "beta"]);
        await expect(reroute("mcp-overlap-named", { ...CODEX, mcp_allowlist: ["beta", "gamma"] })).rejects.toMatchObject({
          code: "SANDBOX_POLICY_VIOLATION", details: { outside_allowlist: ["gamma"] },
        });

        // Negative control: a reroute that stays on the failed attempt's harness keeps the whole inherited allowlist.
        await failUnderAllowlist("mcp-same-harness", ["alpha", "beta"]);
        expect((await reroute("mcp-same-harness", { model: "claude-opus-5-5", effort: "medium" })).status).toBe("completed");
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: true, mcpAllowlist: ["alpha", "beta"] });

        const auto = await autoReroutedUnderAllowlist("mcp-overlap-auto", ["alpha", "beta"]);
        expect(auto.status).toBe("completed");
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: true, mcpAllowlist: ["beta"] });
        expect((await stateOf("mcp-overlap-auto")).mcp_tightening).toEqual({ mcp_allowlist: ["beta"] });
      });

      it("switches MCP off when the destination shares no server with it, on a caller reroute after a restart and on auto_advance", async () => {
        const config = mcpConfig(["alpha"], ["gamma"]);
        await restart(config);
        await failUnderAllowlist("mcp-disjoint", ["alpha"]);
        await restart(config);
        const job = await reroute("mcp-disjoint", CODEX);
        expect(job).toMatchObject({ status: "completed", harness: "codex", mode: "write" });
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
        expect((await stateOf("mcp-disjoint")).mcp_tightening).toEqual({ inherit_mcp: false });

        const auto = await autoReroutedUnderAllowlist("mcp-disjoint-auto", ["alpha"]);
        expect(auto.status).toBe("completed");
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
        expect((await stateOf("mcp-disjoint-auto")).mcp_tightening).toEqual({ inherit_mcp: false });
      });

      it("switches MCP off on a destination that has MCP disabled or cannot load servers one by one", async () => {
        const config = mcpConfig(["alpha", "beta"], ["beta", "gamma"]);
        await restart(config);
        await failUnderAllowlist("mcp-disabled", ["alpha", "beta"]);
        await failUnderAllowlist("mcp-unselective", ["alpha", "beta"]);

        await restart(mcpConfig(["alpha", "beta"], ["beta", "gamma"], "\n[harnesses.codex]\ninherit_mcp = false"));
        expect((await reroute("mcp-disabled", CODEX)).status).toBe("completed");
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
        expect((await stateOf("mcp-disabled")).mcp_tightening).toEqual({ inherit_mcp: false });

        // The restarted server's CLI no longer declares a selective allowlist: the shared server cannot be singled out.
        selectiveMcp = false;
        await restart(config);
        expect((await reroute("mcp-unselective", CODEX)).status).toBe("completed");
        expect(invocations.at(-1)).toEqual({ mode: "write", inheritMcp: false });
        expect((await stateOf("mcp-unselective")).mcp_tightening).toEqual({ inherit_mcp: false });
      });
    });

    it("rolls back a reservation whose owner died before its job was queued, and never one that is still owned", async () => {
      const failed = await failedNode("ghost");
      await persisted("ghost");
      const ledger = new PlanLedger(join(root, "runs", "plans"));
      const dead = { pid: exitedPid(), host_id: currentHostId() };
      const reserve = (jobId: string, owner?: { pid: number; host_id: string }) => ledger.reserveNodeReroute("ghost", "scan", {
        jobId, maxReroutes: 4, expectedLatestJobId: failed.job_id, clientRequestId: `request-${jobId}`, requestFingerprint: "payload",
        failedRoute: { harness: failed.harness, model: failed.model, scope: "job" },
        route: { harness: "codex", model: "gpt-6.2-sol", effort: "medium" }, ...(owner ? { owner } : {}),
      });
      const busy = { code: "CONCURRENCY_LIMIT", retryable: true };

      // A live owner (another runner of this host that is still admitting) keeps its reservation.
      const live = await reserve("live-reservation");
      expect(live.ok).toBe(true);
      await expect(reroute("ghost")).rejects.toMatchObject(busy);
      expect(await stateOf("ghost")).toMatchObject({ status: "queued", latest_job_id: "live-reservation", reroutes: 1 });
      if (live.ok) await ledger.releaseNodeReroute("ghost", "scan", "live-reservation", live.snapshot);

      // A dead owner whose job did write its record is left to startup recovery, which settles that job.
      await mkdir(join(root, "runs", "recorded-reservation"));
      await writeFile(join(root, "runs", "recorded-reservation", "meta.json"), "{}");
      const recorded = await reserve("recorded-reservation", dead);
      expect(recorded.ok).toBe(true);
      await expect(reroute("ghost")).rejects.toMatchObject(busy);
      expect(await stateOf("ghost")).toMatchObject({ status: "queued", latest_job_id: "recorded-reservation", reroutes: 1 });
      if (recorded.ok) await ledger.releaseNodeReroute("ghost", "scan", "recorded-reservation", recorded.snapshot);
      await rm(join(root, "runs", "recorded-reservation"), { recursive: true });

      // A dead owner and no job record: the node, its slot, its saved route and the phantom client_request_id all come back.
      expect((await reserve("ghost-reservation", dead)).ok).toBe(true);
      expect(await stateOf("ghost")).toMatchObject({ status: "queued", latest_job_id: "ghost-reservation", reroutes: 1 });
      const job = await reroute("ghost");
      expect(job).toMatchObject({ status: "completed", subtask_id: "scan" });
      const state = await stateOf("ghost");
      expect(state).toMatchObject({ status: "completed", latest_job_id: job.job_id, reroutes: 1 });
      expect(state.job_ids).toEqual([failed.job_id, job.job_id]);
      expect(Object.keys(state.reroute_requests ?? {})).not.toContain("request-ghost-reservation");
      expect((await eventsOf("ghost")).filter((event) => event.kind === "admission_denied")).toMatchObject([{
        subtask_id: "scan", job_id: "ghost-reservation", reason: "reservation_owner_dead",
      }]);
    });

    it("runs a retried client_request_id after a dead runner's reservation on a budgeted plan, counting it once", async () => {
      savePlan({ plan_id: "ghost-budget", cwd: repo, budget_policy: { max_jobs: 3, wind_down_ratio: 1 }, items: [readonlyItem("scan")] });
      await persisted("ghost-budget");
      const ledger = new PlanLedger(join(root, "runs", "plans"));
      const dead = { pid: exitedPid(), host_id: currentHostId() };
      // What a runner leaves when it dies between its admission and its job's record: the plan counted the job under the caller's
      // client_request_id, and the node is queued on it.
      expect(await ledger.reservePlanAdmission("ghost-budget", { jobId: "ghost-job", clientRequestId: "retry-me" })).toMatchObject({ allowed: true });
      expect((await ledger.reserveNodeAdmission("ghost-budget", "scan", { jobId: "ghost-job", owner: dead })).ok).toBe(true);
      expect((await persisted("ghost-budget")).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["ghost-job"] });

      const retry = { plan_id: "ghost-budget", subtask_id: "scan", client_request_id: "retry-me" };
      const job = await runner.run(retry);
      expect(job).toMatchObject({ status: "completed", subtask_id: "scan" });
      expect(job.job_id).not.toBe("ghost-job");
      const usage = (await persisted("ghost-budget")).budget_usage;
      expect(usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: [job.job_id] });
      expect(await stateOf("ghost-budget")).toMatchObject({ status: "completed", latest_job_id: job.job_id, job_ids: [job.job_id] });
      // The request ID now belongs to the job that really ran: another retry, also after a restart, answers with it.
      expect((await runner.run(retry)).job_id).toBe(job.job_id);
      await restart();
      expect((await runner.run(retry)).job_id).toBe(job.job_id);
      expect((await persisted("ghost-budget")).budget_usage).toMatchObject({ admitted_jobs: 1 });
    });

    it("keeps two candidates of a tournament on different models across two successive auto_advance reroutes", async () => {
      const OPUS = { harness: "claude", model: "claude-opus-5-5", effort: "medium" } as const;
      /** Overloaded on the first attempt of a node, fine on the next one. */
      const overloadedOnce = (key: string) => {
        const flag = JSON.stringify(join(root, `${key}.attempted`));
        return script(`const fs = require("node:fs"); if (fs.existsSync(${flag})) { ${say("ok")} } ` +
          `else { fs.writeFileSync(${flag}, ""); process.exit(${OVERLOADED_EXIT}); }`);
      };
      /**
       * Two nodes on one harness, both overloaded once. Running the first lets auto_advance reroute it and then launch the second,
       * which is overloaded and rerouted in turn. Resolves to the attempt each node completed on.
       */
      const rerouteBoth = async (planId: string, tournament: Partial<PlanItem>[]): Promise<Record<"first" | "second", JobRecord>> => {
        runner.clearRuntimeDegradations();
        const item = (id: string, route: object, extra: Partial<PlanItem> = {}) =>
          ({ ...route, id, mode: "readonly", isolation: "shared", prompt: overloadedOnce(`${planId}-${id}`), ...extra }) as PlanItem;
        savePlan({ plan_id: planId, cwd: repo, auto_advance: true, items: [item("first", BASE_ITEM, tournament[0]), item("second", OPUS, tournament[1])] });
        expect((await runner.run({ plan_id: planId, subtask_id: "first" })).error).toMatchObject({ code: "PROVIDER_OVERLOADED" });
        const completed = (id: string) => runner.listJobs({ planId }).find((job) => job.subtask_id === id && job.status === "completed");
        return waitFor(() => {
          const [first, second] = [completed("first"), completed("second")];
          return first && second ? { first, second } : undefined;
        }, `both reroutes of ${planId}`);
      };

      // Negative control: outside a tournament both failures take the same next route.
      const plain = await rerouteBoth("plain-pair", []);
      expect(plain.second.model).toBe(plain.first.model);

      const contest = await rerouteBoth("contest-pair", [
        { tournament_group: "contest", candidate_index: 0 }, { tournament_group: "contest", candidate_index: 1 },
      ]);
      // The first candidate took the route the control showed; the plan says so, and the second one is moved elsewhere.
      expect(contest.first.model).toBe(plain.first.model);
      expect(contest.second.model).not.toBe(contest.first.model);
      const nodes = (await persisted("contest-pair")).nodes;
      expect(nodes.first).toMatchObject({ harness: contest.first.harness, model: contest.first.model, selection_source: "reroute" });
      expect(nodes.second).toMatchObject({ harness: contest.second.harness, model: contest.second.model, selection_source: "reroute" });
      expect(runner.listJobs({ planId: "contest-pair" }).filter((job) => job.status === "completed")).toHaveLength(2);
      expect((await eventsOf("contest-pair")).filter((event) => event.kind === "node_rerouted")).toMatchObject([
        { subtask_id: "first", source: "auto_advance" }, { subtask_id: "second", source: "auto_advance" },
      ]);
    });

    it("holds an auto_advance reroute to the node rules of a caller reroute: no peer deliverable, no route that already failed", async () => {
      /** Overloaded on the first attempt of a plan, fine on the next one. */
      const overloadedOnce = (planId: string) => {
        const flag = JSON.stringify(join(root, `${planId}.attempted`));
        return script(`const fs = require("node:fs"); if (fs.existsSync(${flag})) { ${say("ok")} } ` +
          `else { fs.writeFileSync(${flag}, ""); process.exit(${OVERLOADED_EXIT}); }`);
      };
      const routeOf = (job: JobRecord) => `${job.harness}/${job.model}`;
      const failOnce = async (planId: string, extra: Partial<PlanItem> = {}, seed?: () => Promise<unknown>): Promise<JobRecord> => {
        runner.clearRuntimeDegradations();
        savePlan({ plan_id: planId, cwd: repo, auto_advance: true, items: [readonlyItem("scan", { prompt: overloadedOnce(planId), ...extra })] });
        await persisted(planId);
        await seed?.();
        const failed = await runner.run({ plan_id: planId, subtask_id: "scan" });
        expect(failed.error).toMatchObject({ code: "PROVIDER_OVERLOADED", safe_to_reroute: true });
        await advanceSettled(planId);
        return failed;
      };
      const reroutedJob = (planId: string, failed: JobRecord) =>
        waitFor(() => runner.listJobs({ planId }).find((job) => job.job_id !== failed.job_id && isDone(job)), `the reroute of ${planId}`);

      // The control: left alone, auto_advance moves the node to its first alternative.
      const control = await failOnce("auto-control");
      const first = await reroutedJob("auto-control", control);
      expect(first.status).toBe("completed");
      expect(routeOf(first)).not.toBe(routeOf(control));

      // That same alternative already failed on this node: it is not tried again.
      const ledger = new PlanLedger(join(root, "runs", "plans"));
      const seeded = await failOnce("auto-failed", {}, () => ledger.updateNode("auto-failed", "scan", {
        failed_routes: [{ harness: first.harness, model: first.model, scope: "model" }],
      }));
      const second = await reroutedJob("auto-failed", seeded);
      expect(second.status).toBe("completed");
      expect([routeOf(seeded), routeOf(first)]).not.toContain(routeOf(second));
      expect((await stateOf("auto-failed")).reroutes).toBe(1);

      // A peer deliverable never leaves the route its peers share, so nothing is launched and no slot is spent.
      const peer = await failOnce("auto-peers", { peer_group: "stage-review" });
      expect(runner.listJobs({ planId: "auto-peers" }).map((job) => job.job_id)).toEqual([peer.job_id]);
      expect((await stateOf("auto-peers")).reroutes).toBeUndefined();
      expect((await eventsOf("auto-peers")).filter((event) => event.kind === "reroute_triggered" || event.kind === "node_rerouted")).toEqual([]);
    });
  });

  describe("orch_cancel with skip: true", () => {
    it("durably skips an idle optional readonly leaf, idempotently, and surfaces it in progress and the journal", async () => {
      await runner.shutdown();
      runner = await makeRunner("", { ORCH_TEST_API_KEY: SECRET });
      savePlan({ plan_id: "skip", cwd: repo, items: [readonlyItem("main"), readonlyItem("extra", { optional: true })] });
      const skipped = await runner.skipNode("skip", "extra", `  Not needed after all (token ${SECRET}).  `);
      expect(skipped).toMatchObject({ plan_id: "skip", subtask_id: "extra", status: "skipped" });
      expect(skipped.skip_reason).toContain("Not needed after all");
      expect(skipped.skip_reason).not.toContain(SECRET);
      expect(Number.isNaN(Date.parse(skipped.skipped_at))).toBe(false);
      // A repeated skip answers with the first one, whatever reason it carries.
      expect(await runner.skipNode("skip", "extra", "Another reason.")).toEqual(skipped);
      expect(await stateOf("skip", "extra")).toMatchObject({ status: "skipped", skip_reason: skipped.skip_reason, skipped_at: skipped.skipped_at });

      // No launch path starts it again: a direct run, a reroute and a batch launch.
      const nodeSkipped = { code: "NODE_SKIPPED", retryable: false, safe_to_reroute: false, details: { skip_reason: skipped.skip_reason } };
      await expect(runner.run({ plan_id: "skip", subtask_id: "extra" })).rejects.toMatchObject(nodeSkipped);
      await expect(runner.run({ plan_id: "skip", subtask_id: "extra", reroute: true, client_request_id: "skip-reroute" }))
        .rejects.toMatchObject(nodeSkipped);
      const batch = await runner.launchReady("skip");
      expect(batch.launched.map((job) => job.subtask_id)).toEqual(["main"]);
      await waitFor(() => isDone(runner.getJob(batch.launched[0].job_id)), "the launched sibling");

      // Terminal, but never completed.
      await waitFor(async () => (await runner.getPlanProgress("skip"))?.completed_nodes === 1, "the sibling's completion");
      expect(await runner.getPlanProgress("skip")).toMatchObject({
        total_nodes: 2, completed_nodes: 1, pending_nodes: 0, failed_nodes: 0, skipped_nodes: 1, skipped: ["extra"], ready: [],
      });
      const skips = (await eventsOf("skip")).filter((event) => event.kind === "node_skipped");
      expect(skips).toMatchObject([{ subtask_id: "extra", status: "skipped", reason: skipped.skip_reason }]);
      expect(runner.listJobs({ planId: "skip" }).map((job) => job.subtask_id)).toEqual(["main"]);

      await restart();
      await expect(runner.run({ plan_id: "skip", subtask_id: "extra" })).rejects.toMatchObject(nodeSkipped);
      expect(await runner.skipNode("skip", "extra", "Later.")).toEqual(skipped);
      expect(await runner.getPlanProgress("skip")).toMatchObject({ completed_nodes: 1, skipped_nodes: 1, skipped: ["extra"] });
    });

    it("skips only an idle optional readonly leaf", async () => {
      savePlan({
        plan_id: "rules", cwd: repo,
        items: [
          readonlyItem("required"),
          readonlyItem("done", { optional: true }),
          readonlyItem("busy", { optional: true, prompt: SLOW }),
          readonlyItem("source", { optional: true }),
          readonlyItem("reader", { depends_on: ["source"] }),
          { ...BASE_ITEM, id: "writer", mode: "write", isolation: "worktree", optional: true } as PlanItem,
          readonlyItem("extra", { optional: true }),
        ],
      });
      const notAllowed = (reason: string) => ({ code: "SKIP_NOT_ALLOWED", retryable: false, safe_to_reroute: false, details: { reason } });
      await expect(runner.skipNode("rules", "required", "No.")).rejects.toMatchObject(notAllowed("not_optional"));
      await expect(runner.skipNode("rules", "writer", "No.")).rejects.toMatchObject(notAllowed("write_node"));
      // A node another one reads from is never skipped, so a skip never stands in for a dependency.
      await expect(runner.skipNode("rules", "source", "No.")).rejects.toMatchObject(notAllowed("has_dependents"));
      expect((await runner.run({ plan_id: "rules", subtask_id: "done" })).status).toBe("completed");
      await expect(runner.skipNode("rules", "done", "No.")).rejects.toMatchObject(notAllowed("completed"));

      const active = await runner.run({ plan_id: "rules", subtask_id: "busy", async: true });
      await expect(runner.skipNode("rules", "busy", "No.")).rejects.toMatchObject({
        code: "CONCURRENCY_LIMIT", retryable: true, details: { job_id: active.job_id },
      });
      await runner.cancelJob(active.job_id);
      await waitFor(async () => (await stateOf("rules", "busy")).status === "cancelled", "the cancelled job in the ledger");
      expect(await runner.skipNode("rules", "busy", "Cancelled and no longer needed.")).toMatchObject({ status: "skipped" });

      await expect(runner.skipNode("rules", "extra", "   ")).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.skipNode("rules", "extra", "x".repeat(513))).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.skipNode("rules", "nope", "No.")).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(runner.skipNode("no-such-plan", "extra", "No.")).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
      // Exactly 512 UTF-8 bytes still fit.
      const longest = "é".repeat(256);
      expect((await runner.skipNode("rules", "extra", longest)).skip_reason).toBe(longest);

      const progress = await runner.getPlanProgress("rules");
      expect(progress).toMatchObject({ completed_nodes: 1, skipped_nodes: 2 });
      expect([...(progress?.skipped ?? [])].sort()).toEqual(["busy", "extra"]);
    });

    it("refuses a skipped node however the run reaches it: through a continuation, or as the only node of a strict plan", async () => {
      const nodeSkipped = { code: "NODE_SKIPPED", retryable: false, safe_to_reroute: false, details: { skip_reason: "Not needed." } };
      const failOnce = async (planId: string, contextId?: string): Promise<JobRecord> => {
        savePlan({ plan_id: planId, cwd: repo, ...(contextId ? { context_id: contextId } : {}), items: [readonlyItem("extra", { optional: true })] });
        return runner.run({ plan_id: planId, subtask_id: "extra", prompt: FAIL });
      };
      const failed = await failOnce("solo-skip");
      expect(await runner.skipNode("solo-skip", "extra", "Not needed.")).toMatchObject({ status: "skipped" });
      // A continuation names neither the plan nor the node, yet it is an attempt of the node its parent ran.
      await expect(runner.run({ continue_from_job_id: failed.job_id, prompt: OK })).rejects.toMatchObject(nodeSkipped);
      // Negative control: the same continuation of a node that was not skipped runs, as an attempt of that node.
      const open = await failOnce("solo-open");
      const continued = await runner.run({ continue_from_job_id: open.job_id, prompt: OK });
      expect(continued).toMatchObject({ status: "completed", plan_id: "solo-open", subtask_id: "extra" });
      expect(await stateOf("solo-open", "extra")).toMatchObject({ status: "completed", latest_job_id: continued.job_id });

      // A plan inside a task (context_id) is continued through that context, with or without naming it: still the same node.
      const inTask = await failOnce("task-skip", "task-a");
      expect(await runner.skipNode("task-skip", "extra", "Not needed.")).toMatchObject({ status: "skipped" });
      for (const context of [{}, { context_id: "task-a" }]) {
        await expect(runner.run({ continue_from_job_id: inTask.job_id, prompt: OK, ...context })).rejects.toMatchObject(nodeSkipped);
      }
      const openInTask = await failOnce("task-open", "task-b");
      const continuedInTask = await runner.run({ continue_from_job_id: openInTask.job_id, context_id: "task-b", prompt: OK });
      expect(continuedInTask).toMatchObject({ status: "completed", plan_id: "task-open", subtask_id: "extra", context_id: "task-b" });
      expect(await stateOf("task-open", "extra")).toMatchObject({ status: "completed", latest_job_id: continuedInTask.job_id });
      expect(runner.listJobs({ planId: "task-skip" }).map((job) => job.job_id)).toEqual([inTask.job_id]);

      // A strict server runs the only node of a plan without its subtask_id; the skip is checked for that node all the same.
      await restart("require_plan_id = true");
      const unnamed = (planId: string) => ({ plan_id: planId, ...BASE_ITEM, mode: "readonly" as const, prompt: OK });
      for (const planId of ["strict-skip", "strict-open"]) {
        savePlan({ plan_id: planId, cwd: repo, items: [readonlyItem("extra", { optional: true })] });
      }
      expect(await runner.skipNode("strict-skip", "extra", "Not needed.")).toMatchObject({ status: "skipped" });
      await expect(runner.run(unnamed("strict-skip"))).rejects.toMatchObject(nodeSkipped);
      expect(runner.listJobs({ planId: "strict-skip" })).toEqual([]);
      expect(await runner.run(unnamed("strict-open"))).toMatchObject({ status: "completed", plan_id: "strict-open", subtask_id: "extra" });
      // The plan saved before the restart is still refused for its skip, by plan alone and through a continuation that names it.
      await expect(runner.run(unnamed("solo-skip"))).rejects.toMatchObject(nodeSkipped);
      await expect(runner.run({ ...unnamed("solo-skip"), continue_from_job_id: failed.job_id })).rejects.toMatchObject(nodeSkipped);
      expect(runner.listJobs({ planId: "solo-skip" }).filter((job) => job.job_id !== failed.job_id)).toEqual([]);
      expect(await stateOf("solo-skip", "extra")).toMatchObject({ status: "skipped", latest_job_id: failed.job_id });
    });

    it("makes a second run and a skip wait while an attempt of the node is queued and has not started", async () => {
      await restart("max_concurrency = 1");
      savePlan({ plan_id: "held", cwd: repo, items: [readonlyItem("main", { prompt: SLOW }), readonlyItem("extra", { optional: true })] });
      await persisted("held");
      const other = await makeRunner("max_concurrency = 1");
      // The only slot is taken, so the attempt of `extra` is admitted and queued: its reservation still holds the node.
      const running = await runner.run({ plan_id: "held", subtask_id: "main", async: true });
      const queued = await runner.run({ plan_id: "held", subtask_id: "extra", async: true });
      expect(queued.status).toBe("queued");
      const theirs = { status: "queued", latest_job_id: queued.job_id, job_ids: [queued.job_id], reservation: { job_id: queued.job_id, kind: "admission" } };
      await waitFor(async () => (await stateOf("held", "extra")).reservation?.job_id === queued.job_id, "the queued attempt in the ledger");

      const waitForIt = { code: "CONCURRENCY_LIMIT", retryable: true, details: { plan_id: "held", subtask_id: "extra", job_id: queued.job_id } };
      await expect(runner.run({ plan_id: "held", subtask_id: "extra", async: true })).rejects.toMatchObject(waitForIt);
      await expect(other.run({ plan_id: "held", subtask_id: "extra", async: true })).rejects.toMatchObject(waitForIt);
      // Neither refusal started a job or touched the reservation, so a skip from the other server still sees the attempt.
      expect(runner.listJobs({ planId: "held" }).map((job) => job.job_id).sort()).toEqual([running.job_id, queued.job_id].sort());
      expect(await stateOf("held", "extra")).toMatchObject(theirs);
      await expect(other.skipNode("held", "extra", "Not needed.")).rejects.toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
      expect(await stateOf("held", "extra")).toMatchObject(theirs);

      // The slot frees up and the queued attempt runs: it is the node's only attempt.
      await runner.cancelJob(running.job_id);
      await waitFor(() => isDone(runner.getJob(queued.job_id)), "the queued attempt");
      await waitFor(async () => (await stateOf("held", "extra")).status === "completed", "the ledger");
      expect(await stateOf("held", "extra")).toMatchObject({ status: "completed", latest_job_id: queued.job_id, job_ids: [queued.job_id] });
    });

    it("lets a skip and an admission of one node never both win, also across two servers and a dead one's reservation", async () => {
      const ids = Array.from({ length: 6 }, (_unused, index) => `extra-${index}`);
      savePlan({
        plan_id: "contest", cwd: repo,
        items: [readonlyItem("main"), ...ids.map((id) => readonlyItem(id, { optional: true, prompt: SLOW })), readonlyItem("ghost", { optional: true })],
      });
      await persisted("contest");
      const other = await makeRunner();
      const outcomes = await Promise.all(ids.map(async (id, index) => {
        const run = () => runner.run({ plan_id: "contest", subtask_id: id, async: true })
          .then((job) => ({ job }), (refusal: unknown) => ({ refusal }));
        const skip = () => other.skipNode("contest", id, "Raced.").then(() => true, () => false);
        const [ran, skipped] = index % 2 === 0 ? await Promise.all([run(), skip()]) : (await Promise.all([skip(), run()])).reverse() as
          [Awaited<ReturnType<typeof run>>, boolean];
        return { id, ran, skipped };
      }));
      for (const { id, ran, skipped } of outcomes) {
        expect(Number("job" in ran) + Number(skipped), id).toBe(1);
        if ("job" in ran) await runner.cancelJob(ran.job.job_id);
        else expect(ran.refusal, id).toMatchObject({ code: "NODE_SKIPPED" });
      }
      await waitFor(() => runner.listJobs({ planId: "contest" }).every(isDone), "the cancelled jobs");
      for (const { id, skipped } of outcomes) {
        const state = await stateOf("contest", id);
        expect(state.status === "skipped", id).toBe(skipped);
        if (skipped) expect(state.latest_job_id, id).toBeUndefined();
      }

      // A reservation left by a server that died before its job existed is no attempt: it neither blocks the skip nor survives it.
      const ledger = new PlanLedger(join(root, "runs", "plans"));
      const live = await ledger.reserveNodeAdmission("contest", "ghost", { jobId: "live-admission" });
      await expect(runner.skipNode("contest", "ghost", "Not needed.")).rejects.toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
      if (live.ok) await ledger.releaseNodeAdmission("contest", "ghost", "live-admission", live.snapshot);
      await ledger.reserveNodeAdmission("contest", "ghost", { jobId: "ghost-admission", owner: { pid: exitedPid(), host_id: currentHostId() } });
      expect((await stateOf("contest", "ghost")).status).toBe("queued");
      expect(await runner.skipNode("contest", "ghost", "Not needed.")).toMatchObject({ status: "skipped", skip_reason: "Not needed." });
      const ghost = await stateOf("contest", "ghost");
      expect(ghost.latest_job_id).toBeUndefined();
      expect(ghost.reservation).toBeUndefined();
    });
  });

  describe("the MCP tools", () => {
    it("wire reroute on orch_run and skip on orch_cancel, and show the skipped node in orch_status", async () => {
      savePlan({ plan_id: "mcp", cwd: repo, items: [readonlyItem("scan"), readonlyItem("extra", { optional: true })] });
      expect((await runner.run({ plan_id: "mcp", subtask_id: "scan", prompt: FAIL })).status).toBe("failed");
      const call = await connectMcp(runner);
      const invalid = { isError: true, data: { error: { code: "INVALID_INPUT" } } };

      expect(await call("orch_run", { plan_id: "mcp", launch: "ready", reroute: true })).toMatchObject(invalid);
      expect(await call("orch_run", { plan_id: "mcp", subtask_id: "scan", reroute: true, prompt: OK })).toMatchObject(invalid);
      expect(runner.listJobs({ planId: "mcp" })).toHaveLength(1);

      const request = { plan_id: "mcp", subtask_id: "scan", reroute: true, client_request_id: "mcp-reroute", prompt: OK };
      const rerouted = await call("orch_run", request);
      expect(rerouted).toMatchObject({ isError: false, data: { status: "completed", subtask_id: "scan" } });
      expect((await call("orch_run", request)).data.job_id).toBe(rerouted.data.job_id);
      expect(await call("orch_run", { ...request, prompt: script(say("other")) }))
        .toMatchObject({ isError: true, data: { error: { code: "IDEMPOTENCY_CONFLICT" } } });
      expect(await call("orch_run", { ...request, client_request_id: "mcp-again" }))
        .toMatchObject({ isError: true, data: { error: { code: "REROUTE_NOT_ALLOWED", retryable: false, safe_to_reroute: false } } });
      expect((await stateOf("mcp")).reroutes).toBe(1);

      expect(await call("orch_cancel", { plan_id: "mcp", subtask_id: "extra", skip: true })).toMatchObject(invalid);
      expect(await call("orch_cancel", { plan_id: "mcp", subtask_id: "extra", reason: "Not needed." })).toMatchObject(invalid);
      expect(await call("orch_cancel", { job_id: rerouted.data.job_id, plan_id: "mcp", subtask_id: "extra", skip: true, reason: "x" }))
        .toMatchObject(invalid);
      expect(await call("orch_cancel", { plan_id: "mcp", subtask_id: "scan", skip: true, reason: "Not needed." }))
        .toMatchObject({ isError: true, data: { error: { code: "SKIP_NOT_ALLOWED", retryable: false } } });
      const skipped = await call("orch_cancel", { plan_id: "mcp", subtask_id: "extra", skip: true, reason: "Not needed." });
      expect(skipped).toMatchObject({
        isError: false, data: { plan_id: "mcp", subtask_id: "extra", status: "skipped", skip_reason: "Not needed.", skipped_at: expect.any(String) },
      });
      expect((await call("orch_cancel", { plan_id: "mcp", subtask_id: "extra", skip: true, reason: "Again." })).data)
        .toMatchObject({ skip_reason: "Not needed.", skipped_at: skipped.data.skipped_at });
      // The skip cancelled nothing and did not pause the plan.
      expect((await persisted("mcp")).auto_advance_paused).not.toBe(true);

      expect(await call("orch_run", { plan_id: "mcp", subtask_id: "extra" }))
        .toMatchObject({ isError: true, data: { error: { code: "NODE_SKIPPED", retryable: false, safe_to_reroute: false } } });
      const status = await call("orch_status", { plan_id: "mcp", wait_ms: 0 });
      expect(status.isError).toBe(false);
      expect(status.data.plan_progress).toMatchObject({ total_nodes: 2, completed_nodes: 1, skipped_nodes: 1, skipped: ["extra"] });
    });
  });
});
