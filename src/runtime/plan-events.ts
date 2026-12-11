import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { log, redactSecrets } from "../logging.js";
import { JobStore } from "./job-store.js";
import { truncateUtf8 } from "./output.js";
import { PlanLedger, withPlanEventsLock, type PersistedPlanRecord } from "./plan-ledger.js";
import { collectRunsWithMeta } from "./telemetry.js";

/** Directory inside the plans directory that holds one append-only `<plan_id>.jsonl` decision journal per plan. */
export const EVENTS_DIR_NAME = "events";
/** Default size cap of one plan's journal; once reached, one `log_truncated` sentinel is written and later events are dropped. */
export const MAX_PLAN_EVENT_LOG_BYTES = 1024 * 1024;

const EVENT_FILE_SUFFIX = ".jsonl";
const SAFE_PLAN_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const MAX_FIELD_BYTES = 256;
/** A journal may exceed its cap by at most the one sentinel line; reading tolerates that much and no more. */
const READ_SLACK_BYTES = 64 * 1024;
const RECONSTRUCT_RUN_LIMIT = 1_000;
const TRUNCATION_DETAIL = "Event log reached byte limit; further events omitted.";
const NEWLINE = 0x0a;
/** Most journals whose last known state is cached per process; the oldest entry is evicted first. */
const MAX_CACHED_JOURNALS = 256;
/** How long an append, delete or prune waits for another process's lock on the same journal. */
const DEFAULT_EVENT_LOCK_WAIT_MS = 10_000;
/** Group/world write bits: a journal carrying either is never appended to (it would let another account forge decisions). */
const UNSAFE_MODE_BITS = 0o022;

const APPEND_FLAGS = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export type PlanEventKind =
  | "plan_created" | "job_admitted" | "job_finished" | "admission_denied" | "reroute_triggered" | "budget_wind_down"
  | "plan_halted" | "verification_recorded" | "integration_staged" | "integration_applied" | "integration_denied"
  | "integration_discarded" | "node_rerouted" | "node_skipped" | "log_truncated";

export type CostCoverage = "complete" | "partial" | "none";

const EVENT_KINDS: ReadonlySet<string> = new Set<PlanEventKind>([
  "plan_created", "job_admitted", "job_finished", "admission_denied", "reroute_triggered", "budget_wind_down",
  "plan_halted", "verification_recorded", "integration_staged", "integration_applied", "integration_denied",
  "integration_discarded", "node_rerouted", "node_skipped", "log_truncated",
]);

/** One decision of a plan. Only short metadata is ever stored: never prompts, diffs or raw logs. */
export interface PlanEvent {
  ts: string;
  seq: number;
  kind: PlanEventKind;
  plan_id: string;
  subtask_id?: string;
  job_id?: string;
  integration_id?: string;
  harness?: string;
  model?: string;
  effort?: string;
  /** `job_admitted` / `job_finished` / `node_rerouted`: the effort the CLI really runs at, only when it differs from `effort`. */
  native_effort?: string;
  mode?: string;
  status?: string;
  error_code?: string;
  reason?: string;
  check_id?: string;
  source?: string;
  candidate_sha?: string;
  exit_code?: number;
  duration_ms?: number;
  cost_usd?: number;
  output_tokens?: number;
  ratio?: number;
  detail?: string;
  /** `node_rerouted`: the route the node failed on and the one it moved to, each as `<harness>/<model>`. */
  from_route?: string;
  to_route?: string;
  /** `node_rerouted`: reroutes the node has spent so far, this one included (manual and auto_advance ones share the count). */
  reroutes_used?: number;
}

export interface PlanTimelineResult {
  plan_id: string;
  source: "event_log" | "reconstructed";
  events: PlanEvent[];
  truncated: boolean;
  total_cost_usd: number;
  cost_coverage: CostCoverage;
  jobs_with_cost: number;
  jobs_without_cost: number;
}

export type PlanEventInput = Omit<PlanEvent, "ts" | "seq" | "plan_id"> & { ts?: string };

export interface PlanEventLogOptions {
  /** Byte cap of one journal (default `MAX_PLAN_EVENT_LOG_BYTES`). */
  maxBytes?: number;
  /** Values redacted from every stored string on top of the built-in secret patterns. */
  extraSecrets?: string[];
  /** How long a write waits for another process's lock on the same journal (default 10 seconds). */
  lockWaitMs?: number;
}

const STRING_FIELDS = [
  "ts", "subtask_id", "job_id", "integration_id", "harness", "model", "effort", "native_effort", "mode", "status", "error_code", "reason",
  "check_id", "source", "candidate_sha", "detail", "from_route", "to_route",
] as const;
const NUMBER_FIELDS = ["exit_code", "duration_ms", "cost_usd", "output_tokens", "ratio", "reroutes_used"] as const;

function assertPlanId(planId: unknown): asserts planId is string {
  if (typeof planId !== "string" || !SAFE_PLAN_ID.test(planId)) throw new Error("Invalid plan ID.");
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Redacts first and cuts second, so a cut can never leave the readable prefix of a secret behind. */
function sanitizeString(value: string, secrets: readonly string[]): string {
  return truncateUtf8(redactSecrets(value, [...secrets]), MAX_FIELD_BYTES).text;
}

/** Copies only the known fields of `raw`, with strings redacted and bounded and numbers finite. */
function pickEventFields(raw: Record<string, unknown>, secrets: readonly string[]): Omit<PlanEvent, "seq" | "kind" | "plan_id" | "ts"> & { ts?: string } {
  const picked: Record<string, string | number> = {};
  for (const key of STRING_FIELDS) {
    const value = raw[key];
    if (typeof value === "string") picked[key] = sanitizeString(value, secrets);
  }
  for (const key of NUMBER_FIELDS) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) picked[key] = value;
  }
  return picked;
}

function validTimestamp(value: string | undefined): string | undefined {
  return value !== undefined && Number.isFinite(Date.parse(value)) ? value : undefined;
}

interface JournalState {
  size: number;
  seq: number;
  truncated: boolean;
  endsWithNewline: boolean;
}

/**
 * Parses journal bytes into events, skipping blank, corrupted or foreign lines (a partial trailing line included). The file is
 * untrusted at read time: the sequence number must be a positive safe integer and every string field, `ts` included, is
 * redacted and bounded again, so a forged or tampered journal can never smuggle a secret or an oversized value into a report.
 */
function parseJournal(bytes: Buffer, planId: string, secrets: readonly string[] = []): PlanEvent[] {
  const events: PlanEvent[] = [];
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.kind !== "string" || !EVENT_KINDS.has(record.kind) || record.plan_id !== planId) continue;
    if (typeof record.seq !== "number" || !Number.isSafeInteger(record.seq) || record.seq < 1 || typeof record.ts !== "string") continue;
    const fields = pickEventFields(record, secrets);
    // `ts` stays the sanitized value; a timestamp that does not parse is replaced by the epoch rather than shown raw.
    const ts = validTimestamp(fields.ts) ?? new Date(0).toISOString();
    events.push({ ...fields, ts, seq: record.seq, kind: record.kind as PlanEventKind, plan_id: planId } as PlanEvent);
  }
  return events;
}

/** The newest `limit` events, still ascending; no limit (or an invalid one) keeps them all. */
function limitEvents(events: PlanEvent[], limit: number | undefined): PlanEvent[] {
  return limit !== undefined && Number.isFinite(limit) && limit >= 0 ? events.slice(Math.max(0, events.length - Math.floor(limit))) : events;
}

type CostSummary = Pick<PlanTimelineResult, "total_cost_usd" | "cost_coverage" | "jobs_with_cost" | "jobs_without_cost">;

function summarizeCost(events: readonly PlanEvent[]): CostSummary {
  let total = 0;
  let withCost = 0;
  let withoutCost = 0;
  for (const event of events) {
    if (event.kind !== "job_finished") continue;
    if (typeof event.cost_usd === "number" && Number.isFinite(event.cost_usd)) {
      withCost += 1;
      total += event.cost_usd;
    } else {
      withoutCost += 1;
    }
  }
  const coverage: CostCoverage = withoutCost === 0 ? "complete" : withCost === 0 ? "none" : "partial";
  return { total_cost_usd: total, cost_coverage: coverage, jobs_with_cost: withCost, jobs_without_cost: withoutCost };
}

/** Per-journal append queues, shared by every instance addressing the same file in this process. */
const journalQueues = new Map<string, Promise<void>>();
/** A journal's parsed state and the file identity it was read at; valid only while the file still has exactly that identity. */
interface CachedJournal {
  state: JournalState;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** Last known state of each journal, keyed by path and byte cap, bounded to `MAX_CACHED_JOURNALS` entries (oldest evicted first). */
const journalStates = new Map<string, CachedJournal>();

function cacheKey(path: string, maxBytes: number): string {
  return `${path}\0${maxBytes}`;
}

function rememberJournal(key: string, entry: CachedJournal): void {
  journalStates.delete(key);
  journalStates.set(key, entry);
  while (journalStates.size > MAX_CACHED_JOURNALS) {
    const oldest = journalStates.keys().next();
    if (oldest.done) break;
    journalStates.delete(oldest.value);
  }
}

/** Forgets every cached state of the journal at `path`, whatever byte cap it was cached under. */
function forgetJournal(path: string): void {
  const prefix = `${path}\0`;
  for (const key of [...journalStates.keys()]) if (key.startsWith(prefix)) journalStates.delete(key);
}

function sameIdentity(cached: CachedJournal, info: Stats): boolean {
  return cached.dev === info.dev && cached.ino === info.ino && cached.size === info.size && cached.mtimeMs === info.mtimeMs;
}

async function requireRealDirectory(path: string, label: string, create: boolean): Promise<boolean> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    if (!create) return false;
    await mkdir(path, { recursive: true, mode: 0o700 });
    info = await lstat(path);
  }
  if (!info.isDirectory()) throw new Error(`${label} must be a real directory, not a ${info.isSymbolicLink() ? "symlink" : "file"}.`);
  return true;
}

export class PlanEventLog {
  private readonly plansDir: string;
  private readonly maxBytes: number;
  private readonly secrets: readonly string[];
  private readonly lockWaitMs: number;

  constructor(plansDir: string = new JobStore().getPlansDir(), options: PlanEventLogOptions = {}) {
    this.plansDir = resolve(plansDir);
    const wait = options.lockWaitMs;
    this.lockWaitMs = wait !== undefined && Number.isFinite(wait) && wait >= 0 ? wait : DEFAULT_EVENT_LOCK_WAIT_MS;
    const cap = options.maxBytes;
    this.maxBytes = cap !== undefined && Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : MAX_PLAN_EVENT_LOG_BYTES;
    this.secrets = (options.extraSecrets ?? []).filter((secret) => secret.length > 0);
  }

  private get eventsDir(): string {
    return join(this.plansDir, EVENTS_DIR_NAME);
  }

  private filePath(planId: string): string {
    assertPlanId(planId);
    return join(this.eventsDir, planId + EVENT_FILE_SUFFIX);
  }

  /**
   * Checks (with `lstat`) that the plans directory and its events directory are real, non-symlink directories; throws when one is
   * not. Called again inside the journal lock, because either may have been swapped while waiting for it. Returns false only
   * when a directory is absent and `create` is false (with `create`, a missing directory is made).
   */
  private async requireRealDirectories(create: boolean): Promise<boolean> {
    return await requireRealDirectory(this.plansDir, "Plan ledger directory", create) &&
      await requireRealDirectory(this.eventsDir, "Plan event directory", create);
  }

  /**
   * Appends one event to the plan's journal. Resolves false when the event was not stored because the journal reached its
   * byte cap. Throws on an invalid plan ID, an invalid kind, a symlinked directory or file, or an I/O failure.
   */
  async append(planId: string, event: PlanEventInput, extraSecrets: string[] = []): Promise<boolean> {
    const path = this.filePath(planId);
    if (!EVENT_KINDS.has(event.kind) || event.kind === "log_truncated") throw new Error("Invalid plan event kind.");
    const secrets = [...this.secrets, ...extraSecrets.filter((secret) => secret.length > 0)];
    const fields = pickEventFields(event as unknown as Record<string, unknown>, secrets);
    const key = path.toLowerCase();
    const next = (journalQueues.get(key) ?? Promise.resolve()).then(() => this.appendSerialized(planId, path, event.kind, fields));
    const done = next.then(() => undefined, () => undefined);
    journalQueues.set(key, done);
    try {
      return await next;
    } finally {
      if (journalQueues.get(key) === done) journalQueues.delete(key);
    }
  }

  /** Like `append`, but an I/O failure is logged as a warning and reported as false, so a runtime hook never breaks a job. */
  async appendSafe(planId: string, event: PlanEventInput, extraSecrets: string[] = []): Promise<boolean> {
    assertPlanId(planId);
    try {
      return await this.append(planId, event, extraSecrets);
    } catch (error) {
      log("warn", "Plan event log append failed", { plan_id: planId, kind: event.kind, error: redactSecrets(errorText(error)) });
      return false;
    }
  }

  private async appendSerialized(
    planId: string, path: string, kind: PlanEventKind, fields: Omit<PlanEvent, "seq" | "kind" | "plan_id" | "ts"> & { ts?: string },
  ): Promise<boolean> {
    // The interprocess lock covers the whole read-modify-append: two server processes can never take the same sequence
    // number, overshoot the byte cap or write the truncation sentinel twice.
    return withPlanEventsLock(this.plansDir, planId, this.lockWaitMs, async () => {
      await this.requireRealDirectories(true);
      const state = await this.currentState(path, planId);
      // The one sentinel was already written: every later event is dropped silently.
      if (state.truncated) return false;

      const ts = validTimestamp(fields.ts) ?? new Date().toISOString();
      const event: PlanEvent = { ...fields, ts, seq: state.seq + 1, kind, plan_id: planId };
      const prefix = state.endsWithNewline ? "" : "\n";
      const line = `${prefix}${JSON.stringify(event)}\n`;
      if (state.size + Buffer.byteLength(line) <= this.maxBytes) {
        await this.writeLine(path, planId, line, { ...state, size: state.size + Buffer.byteLength(line), seq: event.seq, endsWithNewline: true });
        return true;
      }
      // The event does not fit, whether the journal is already at its cap (an exact fit by the previous event) or this one
      // would cross it: the first omitted event leaves the single sentinel, so a reader always learns that events are missing.
      const sentinel: PlanEvent = { ts, seq: state.seq + 1, kind: "log_truncated", plan_id: planId, detail: TRUNCATION_DETAIL };
      const sentinelLine = `${prefix}${JSON.stringify(sentinel)}\n`;
      await this.writeLine(path, planId, sentinelLine, {
        size: state.size + Buffer.byteLength(sentinelLine), seq: sentinel.seq, truncated: true, endsWithNewline: true,
      });
      return false;
    });
  }

  /**
   * Appends `line` through a descriptor that was verified by `fstat` (a regular, single-link, owner-only file; a FIFO, device or a
   * file another account can write is refused), then caches the state under the file's new identity.
   */
  private async writeLine(path: string, planId: string, line: string, after: JournalState): Promise<void> {
    // Revalidated right before the open: the directories may have been swapped since the state was read (still under the lock).
    await this.requireRealDirectories(true);
    const handle = await open(path, APPEND_FLAGS, 0o600);
    try {
      const before = await handle.stat();
      if (!before.isFile()) throw new Error(`Plan event log ${planId} is not a regular file; refusing to append to it.`);
      if (before.nlink > 1) throw new Error(`Plan event log ${planId} has several hard links; refusing to append to it.`);
      if (process.platform !== "win32") {
        if (typeof process.getuid === "function" && before.uid !== process.getuid()) {
          throw new Error(`Plan event log ${planId} belongs to another account; refusing to append to it.`);
        }
        if ((before.mode & UNSAFE_MODE_BITS) !== 0) await handle.chmod(0o600);
      }
      await handle.writeFile(line, "utf8");
      const final = await handle.stat();
      const key = cacheKey(path, this.maxBytes);
      // Cached only when the file is exactly what this process just wrote; anything else is re-read next time.
      if (final.size === after.size && final.isFile()) {
        rememberJournal(key, { state: after, dev: final.dev, ino: final.ino, size: final.size, mtimeMs: final.mtimeMs });
      } else {
        journalStates.delete(key);
      }
    } finally {
      await handle.close();
    }
  }

  /** The journal's size, last sequence number and truncation mark; the file is re-read only when it changed under us. */
  private async currentState(path: string, planId: string): Promise<JournalState> {
    const key = cacheKey(path, this.maxBytes);
    let info: Stats;
    try {
      info = await lstat(path);
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        journalStates.delete(key);
        return { size: 0, seq: 0, truncated: false, endsWithNewline: true };
      }
      throw error;
    }
    if (!info.isFile()) throw new Error(`Plan event log ${planId} is not a regular file; refusing to append to it.`);
    // Valid only for the exact file it was recorded at: another process appending (or replacing the file) changes the identity.
    const cached = journalStates.get(key);
    if (cached && sameIdentity(cached, info)) return cached.state;
    if (info.size > this.maxBytes + READ_SLACK_BYTES) return { size: info.size, seq: 0, truncated: true, endsWithNewline: true };
    const bytes = await this.readBytes(path, planId);
    const events = bytes ? parseJournal(bytes, planId) : [];
    const state: JournalState = {
      size: bytes?.length ?? 0,
      seq: events.reduce((highest, event) => Math.max(highest, event.seq), events.length),
      truncated: events.some((event) => event.kind === "log_truncated"),
      endsWithNewline: bytes === undefined || bytes.length === 0 || bytes[bytes.length - 1] === NEWLINE,
    };
    // Cached only when the file did not change while it was being read.
    if (bytes !== undefined && bytes.length === info.size) {
      rememberJournal(key, { state, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
    } else {
      journalStates.delete(key);
    }
    return state;
  }

  /** The journal's bytes, or undefined when it does not exist; refuses a symlink, a non-file and an oversized file. */
  private async readBytes(path: string, planId: string): Promise<Buffer | undefined> {
    if (!(await this.requireRealDirectories(false))) return undefined;
    let handle;
    try {
      handle = await open(path, READ_FLAGS);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      if (hasCode(error, "ELOOP")) throw new Error(`Plan event log ${planId} is a symlink; refusing to read it.`);
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error(`Plan event log ${planId} is not a regular file; refusing to read it.`);
      if (info.size > this.maxBytes + READ_SLACK_BYTES) throw new Error(`Plan event log ${planId} exceeds its size limit.`);
      const bytes = Buffer.allocUnsafe(info.size);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return bytes.subarray(0, length);
    } finally {
      await handle.close();
    }
  }

  /**
   * The plan's journal, or undefined when it has none. Cost totals cover the whole journal; `limit` only trims the returned
   * events to the newest `limit`, still in ascending order.
   */
  async read(planId: string, options: { limit?: number } = {}): Promise<PlanTimelineResult | undefined> {
    const path = this.filePath(planId);
    if (!(await requireRealDirectory(this.plansDir, "Plan ledger directory", false))) return undefined;
    if (!(await requireRealDirectory(this.eventsDir, "Plan event directory", false))) return undefined;
    let entry: Stats;
    try {
      entry = await lstat(path);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    }
    if (!entry.isFile()) throw new Error(`Plan event log ${planId} is not a regular file; refusing to read it.`);
    const bytes = await this.readBytes(path, planId);
    if (bytes === undefined) return undefined;
    const events = parseJournal(bytes, planId, this.secrets);
    return {
      plan_id: planId, source: "event_log", events: limitEvents(events, options.limit),
      truncated: events.some((event) => event.kind === "log_truncated"), ...summarizeCost(events),
    };
  }

  /**
   * Removes one journal under its interprocess lock; only a regular file inside a real (non-symlink) events directory is ever
   * unlinked. Returns whether a file was removed.
   */
  private async removeJournal(planId: string): Promise<boolean> {
    const path = this.filePath(planId);
    if (!(await this.requireRealDirectories(false))) return false;
    return withPlanEventsLock(this.plansDir, planId, this.lockWaitMs, async () => {
      forgetJournal(path);
      // The pre-lock check can be stale after a wait: revalidate inside the lock, before the lstat and the unlink.
      if (!(await this.requireRealDirectories(false))) return false;
      const info = await lstat(path).catch((error: unknown) => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (!info?.isFile()) return false;
      await unlink(path).catch((error: unknown) => {
        if (!hasCode(error, "ENOENT")) throw error;
      });
      return true;
    });
  }

  /** Best-effort removal of one plan's journal; a missing file is not an error. */
  async delete(planId: string): Promise<void> {
    await this.removeJournal(planId);
  }

  /** Deletes the journals of plans not in `keepPlanIds`; returns how many were removed. Foreign file names are never touched. */
  async pruneOrphans(keepPlanIds: ReadonlySet<string>): Promise<number> {
    let names: string[];
    try {
      if (!(await requireRealDirectory(this.plansDir, "Plan ledger directory", false))) return 0;
      if (!(await requireRealDirectory(this.eventsDir, "Plan event directory", false))) return 0;
      names = await readdir(this.eventsDir);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return 0;
      throw error;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(EVENT_FILE_SUFFIX)) continue;
      const planId = name.slice(0, -EVENT_FILE_SUFFIX.length);
      if (!SAFE_PLAN_ID.test(planId) || keepPlanIds.has(planId)) continue;
      if (await this.removeJournal(planId)) removed += 1;
    }
    return removed;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Timeline: the journal when it exists, otherwise a reconstruction from the plan and job records
// ---------------------------------------------------------------------------------------------------------------------

export interface PlanTimelineOptions {
  planId: string;
  plansDir?: string;
  runsDir?: string;
  limit?: number;
  /** Most job records a reconstruction scans (default and ceiling 1000); reaching it marks the timeline `truncated`. */
  runScanLimit?: number;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled"]);
const SECRET_FREE: readonly string[] = [];

type DraftEvent = Omit<PlanEvent, "seq" | "plan_id">;

function draft(kind: PlanEventKind, ts: string, fields: Record<string, unknown>): DraftEvent {
  return { ...pickEventFields({ ...fields, ts }, SECRET_FREE), ts, kind } as DraftEvent;
}

/** What the persisted plan and job records say happened in a plan, as undated-sequence draft events. */
interface PersistedTimeline {
  drafts: DraftEvent[];
  /** The status of every job record of the plan the scan found, by job ID. */
  jobStatuses: Map<string, string>;
  /** A scan cap was hit: older job records were never looked at, so a job missing here is not proven missing. */
  scanTruncated: boolean;
  /** The plan record exists but could not be read, or the job records could not be listed: what they hold is unknown. */
  unreadable: boolean;
  /** Jobs the plan record names that have no readable job record. */
  unrecordedJobIds: string[];
}

/** Every job the plan record says ran on one of its nodes. */
function planJobIds(plan: PersistedPlanRecord): Set<string> {
  const ids = new Set<string>();
  for (const id of plan.node_order) {
    const state = Object.hasOwn(plan.nodes, id) ? plan.nodes[id].state : undefined;
    for (const jobId of state?.job_ids ?? []) ids.add(jobId);
    if (state?.latest_job_id !== undefined) ids.add(state.latest_job_id);
  }
  return ids;
}

/**
 * Whether the plan record shows that an integration really was staged. Only a stage that built a candidate is one: a stage that
 * ended in a conflict is recorded as `conflict` without a candidate commit, and the journal holds an `integration_denied` for it.
 */
function wasStaged(integration: NonNullable<PersistedPlanRecord["integrations"]>[number]): boolean {
  return integration.status !== "conflict" || integration.candidate_sha !== undefined;
}

/**
 * Reads the plan and its job records and derives their events; undefined when neither a plan nor a job record exists. A record
 * that exists but cannot be read is never mistaken for an absent one: it is reported as `unreadable`.
 */
async function loadPersistedTimeline(options: PlanTimelineOptions & { plansDir: string }): Promise<PersistedTimeline | undefined> {
  const requestedScan = options.runScanLimit;
  const scanLimit = requestedScan !== undefined && Number.isInteger(requestedScan) && requestedScan >= 1
    ? Math.min(requestedScan, RECONSTRUCT_RUN_LIMIT) : RECONSTRUCT_RUN_LIMIT;
  const [planRead, runsRead] = await Promise.allSettled([
    new PlanLedger(options.plansDir).loadPlanStrict(options.planId),
    collectRunsWithMeta({ runsDir: options.runsDir, planId: options.planId, limit: scanLimit }),
  ]);
  const plan = planRead.status === "fulfilled" ? planRead.value : undefined;
  const { runs, scan_truncated: scanTruncated } = runsRead.status === "fulfilled" ? runsRead.value : { runs: [], scan_truncated: false };
  const unreadable = planRead.status === "rejected" || runsRead.status === "rejected";
  // Nothing is proven absent by a capped scan: older job records were never looked at, so "no plan, no run" may only mean the
  // plan's records lie beyond the cap. A journal checked against that stays unverified instead of reading as complete.
  if (!plan && runs.length === 0 && !unreadable && !scanTruncated) return undefined;

  const drafts: DraftEvent[] = [];
  if (plan) {
    drafts.push(draft("plan_created", plan.created_at, { detail: plan.workflow_kind ? `workflow ${plan.workflow_kind}` : undefined }));
    if (plan.halt_state) {
      drafts.push(draft("plan_halted", validTimestamp(plan.halt_state.halted_at) ?? plan.updated_at, {
        reason: plan.halt_state.reason, detail: plan.halt_state.message,
      }));
    }
    for (const id of plan.node_order) {
      const state = Object.hasOwn(plan.nodes, id) ? plan.nodes[id].state : undefined;
      if (state?.status !== "skipped") continue;
      drafts.push(draft("node_skipped", validTimestamp(state.skipped_at) ?? plan.updated_at, {
        subtask_id: id, status: "skipped", reason: state.skip_reason,
      }));
    }
  }
  for (const run of runs) {
    const common = {
      subtask_id: run.subtask_id, job_id: run.job_id, harness: run.harness, model: run.model, effort: run.effort,
      native_effort: run.native_effort, mode: run.mode,
    };
    const admittedAt = validTimestamp(run.created_at) ?? validTimestamp(run.started_at);
    if (admittedAt) drafts.push(draft("job_admitted", admittedAt, common));
    if (TERMINAL_STATUSES.has(run.status)) {
      const finishedAt = validTimestamp(run.finished_at) ?? validTimestamp(run.started_at) ?? admittedAt;
      if (finishedAt) {
        drafts.push(draft("job_finished", finishedAt, {
          ...common, status: run.status, error_code: run.error_code, exit_code: run.exit_code, duration_ms: run.duration_ms,
          cost_usd: run.usage?.cost_usd, output_tokens: run.usage?.output_tokens,
        }));
      }
    }
    if (run.verification) {
      drafts.push(draft("verification_recorded", validTimestamp(run.verification.recorded_at) ?? admittedAt ?? new Date(0).toISOString(), {
        job_id: run.job_id, subtask_id: run.subtask_id, status: run.verification.status, source: run.verification.source,
        check_id: run.verification.check_id, candidate_sha: run.verification.candidate_sha, exit_code: run.verification.exit_code,
      }));
    }
  }
  for (const integration of plan?.integrations ?? []) {
    const common = { integration_id: integration.integration_id, candidate_sha: integration.candidate_sha };
    const staged = wasStaged(integration);
    if (staged) drafts.push(draft("integration_staged", integration.created_at, { ...common, detail: `jobs: ${integration.job_ids.join(", ")}` }));
    const evidence = integration.verification;
    if (evidence) {
      drafts.push(draft("verification_recorded", validTimestamp(evidence.recorded_at) ?? integration.created_at, {
        ...common, candidate_sha: evidence.candidate_sha ?? integration.candidate_sha, status: evidence.status, source: evidence.source,
        check_id: evidence.check_id, exit_code: evidence.exit_code,
      }));
    }
    // A conflicting apply is a denial, not a stage: it maps to `integration_denied` like the journal's own event.
    const resolution = { applied: "integration_applied", discarded: "integration_discarded", conflict: "integration_denied" } as const;
    if (integration.status !== "staged") {
      const stagedAt = Date.parse(integration.created_at);
      const updatedAt = Date.parse(plan?.updated_at ?? "");
      const at = Number.isFinite(updatedAt) && updatedAt > stagedAt ? (plan?.updated_at as string) : integration.created_at;
      drafts.push(draft(resolution[integration.status], at, {
        ...common, status: integration.status, ...(staged ? {} : { reason: "stage_conflict" }),
      }));
    }
  }

  const jobStatuses = new Map(runs.map((run) => [run.job_id, run.status]));
  // Hitting a scan cap means older jobs were never looked at. The global telemetry scan runs before the plan filter, so its cap
  // counts even when few of the scanned jobs belong to this plan.
  return {
    drafts, jobStatuses, scanTruncated: scanTruncated || runs.length >= scanLimit, unreadable,
    unrecordedJobIds: plan ? [...planJobIds(plan)].filter((jobId) => !jobStatuses.has(jobId)) : [],
  };
}

/** A cost summary over a history with a known gap: its total is a lower bound, so it never reads `complete`. */
function withCostGap(cost: CostSummary, unknownJobs = 0): CostSummary {
  return {
    ...cost, jobs_without_cost: cost.jobs_without_cost + unknownJobs, cost_coverage: cost.jobs_with_cost > 0 ? "partial" : "none",
  };
}

/** Draft events in time order (ties keep their draft order), numbered from `firstSeq`. */
function orderDrafts(drafts: readonly DraftEvent[], planId: string, firstSeq = 1): PlanEvent[] {
  return drafts
    .map((event, index) => ({ event, index, time: Date.parse(event.ts) }))
    .sort((a, b) => (Number.isFinite(a.time) ? a.time : 0) - (Number.isFinite(b.time) ? b.time : 0) || a.index - b.index)
    .map(({ event }, position): PlanEvent => ({ ...event, seq: firstSeq + position, plan_id: planId }));
}

/** Builds the timeline of a plan that has no journal (created before journals existed, or pruned) from persisted records. */
export async function reconstructPlanTimeline(options: PlanTimelineOptions): Promise<PlanTimelineResult> {
  assertPlanId(options.planId);
  const plansDir = options.plansDir ?? new JobStore(options.runsDir).getPlansDir();
  const persisted = await loadPersistedTimeline({ ...options, plansDir });
  if (!persisted) throw new Error(`No plan or runs found for plan ID "${options.planId}".`);
  if (persisted.unreadable && persisted.drafts.length === 0) {
    throw new Error(`The plan or job records of plan ID "${options.planId}" could not be read.`);
  }
  const ordered = orderDrafts(persisted.drafts, options.planId);
  // A capped scan, an unreadable record or a job the plan names without a job record is said out loud instead of the timeline
  // looking complete, and the cost of a history with such a gap is never reported as complete.
  const incomplete = persisted.scanTruncated || persisted.unreadable || persisted.unrecordedJobIds.length > 0;
  const cost = summarizeCost(ordered);
  return {
    plan_id: options.planId, source: "reconstructed", events: limitEvents(ordered, options.limit),
    truncated: incomplete, ...(incomplete ? withCostGap(cost) : cost),
  };
}

/** Marks an event the journal never recorded and the persisted plan or job records supplied instead. */
export const RECONCILED_EVENT_SOURCE = "reconstructed";

/**
 * The identity of a transition that happens at most once and that persisted state records too, so a journal can be checked for
 * it: the plan's creation, a node's skip, a job's admission and its outcome, an integration's stage, apply or discard. Every
 * other kind has no persisted twin (a denial, a reroute decision) or may repeat (a verification), and is never reconciled. A
 * stage is drafted from the plan record only when the record proves it succeeded (`wasStaged`).
 */
function transitionKey(event: Pick<PlanEvent, "kind" | "subtask_id" | "job_id" | "integration_id">): string | undefined {
  switch (event.kind) {
    case "plan_created": return event.kind;
    case "node_skipped": return event.subtask_id === undefined ? undefined : `${event.kind}\0${event.subtask_id}`;
    case "job_admitted":
    case "job_finished": return event.job_id === undefined ? undefined : `${event.kind}\0${event.job_id}`;
    case "integration_staged":
    case "integration_applied":
    case "integration_discarded": return event.integration_id === undefined ? undefined : `${event.kind}\0${event.integration_id}`;
    default: return undefined;
  }
}

/**
 * Checks a journal against the persisted plan and job records. A journal can miss a transition that did happen: an append that
 * failed (the journal never fails a job), a crash between a state change and its event, or everything after the byte cap. Each
 * missing transition with a persisted twin (`transitionKey`) is appended once, after the journal's own events and marked
 * `source: "reconstructed"`; nothing the journal already holds is repeated. A journal that needed this is reported `truncated`
 * (events without a persisted twin may be gone as well).
 *
 * The check is only as good as the records behind it, so a journal is also reported `truncated`, and its cost never `complete`,
 * when those records could not vouch for it: the job scan hit its cap, the plan or the job records could not be read, or a job
 * has neither its admission and outcome in the journal nor a job record to supply them.
 */
function reconcileJournal(journal: PlanTimelineResult, persisted: PersistedTimeline): PlanTimelineResult {
  const known = new Set(journal.events.flatMap((event) => transitionKey(event) ?? []));
  const missing: DraftEvent[] = [];
  for (const candidate of persisted.drafts) {
    const key = transitionKey(candidate);
    if (key === undefined || known.has(key)) continue;
    known.add(key);
    missing.push({ ...candidate, source: RECONCILED_EVENT_SOURCE });
  }
  const lastSeq = journal.events.reduce((highest, event) => Math.max(highest, event.seq), 0);
  const events = [...journal.events, ...orderDrafts(missing, journal.plan_id, lastSeq + 1)];
  // Jobs whose outcome nobody can supply. A capped or failed scan cannot prove a record is missing, so it names none of them
  // (it marks the whole timeline instead). Admitted in the journal, finished nowhere: still running is fine, no job record at
  // all is a gap. Named by the plan, with no job record: a gap unless the journal itself holds the whole attempt.
  const scanComplete = !persisted.scanTruncated && !persisted.unreadable;
  const unknownJobs = new Set<string>();
  if (scanComplete) {
    for (const event of journal.events) {
      if (event.kind === "job_admitted" && event.job_id !== undefined && !known.has(`job_finished\0${event.job_id}`) &&
        !persisted.jobStatuses.has(event.job_id)) unknownJobs.add(event.job_id);
    }
    for (const jobId of persisted.unrecordedJobIds) {
      if (!known.has(`job_admitted\0${jobId}`) || !known.has(`job_finished\0${jobId}`)) unknownJobs.add(jobId);
    }
  }
  const unverified = !scanComplete || unknownJobs.size > 0;
  const cost = summarizeCost(events);
  return {
    ...journal, events,
    truncated: journal.truncated || missing.length > 0 || unverified,
    ...(unverified ? withCostGap(cost, unknownJobs.size) : cost),
  };
}

/** A journal that could not be checked against persisted records at all: nothing vouches for its history or its cost. */
function unverifiedJournal(journal: PlanTimelineResult): PlanTimelineResult {
  return { ...journal, truncated: true, ...withCostGap(summarizeCost(journal.events)) };
}

/**
 * The plan's journal when it holds events, else a timeline reconstructed from its plan and job records. A journal file that
 * exists but yields no valid event (empty, or corrupted) is no evidence of an empty history, so it falls back too. A journal
 * that holds events is still cross-checked against the persisted plan and job records (`reconcileJournal`), so a transition it
 * missed is neither silently absent nor reported as a complete history.
 */
export async function readPlanTimeline(options: PlanTimelineOptions): Promise<PlanTimelineResult> {
  assertPlanId(options.planId);
  const plansDir = options.plansDir ?? new JobStore(options.runsDir).getPlansDir();
  const journal = await new PlanEventLog(plansDir).read(options.planId);
  if (journal && journal.events.length > 0) {
    // Persisted records that cannot be read leave the journal as the best answer there is, but never as a verified one. With
    // provably nothing persisted (no plan record, no job record) there is nothing to check the journal against.
    let timeline: PlanTimelineResult;
    try {
      const persisted = await loadPersistedTimeline({ ...options, plansDir });
      timeline = persisted ? reconcileJournal(journal, persisted) : journal;
    } catch {
      timeline = unverifiedJournal(journal);
    }
    return { ...timeline, events: limitEvents(timeline.events, options.limit) };
  }
  try {
    return await reconstructPlanTimeline({ ...options, plansDir });
  } catch (error) {
    // Nothing persisted to reconstruct from: an empty journal is still the best answer there is.
    if (journal) return { ...journal, events: limitEvents(journal.events, options.limit) };
    throw error;
  }
}
