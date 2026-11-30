import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { getRunsDir } from "../config/paths.js";
import { ConfigManager } from "../config/resolver.js";
import { inferVendorFamily, isKnownVendor } from "../roles/registry.js";
import type { ErrorCode, JobRecord, JobStatus, RunMode } from "../types.js";
import { CLI_NAME } from "./name.js";

const DEFAULT_TIMEOUT_SEC = 1800;
const MAX_TIMEOUT_SEC = 7200;
const DEFAULT_SETTLE_MS = 1500;
const MAX_SETTLE_MS = 10_000;
const DEFAULT_MIN_COMPLETED = 2;
const DEFAULT_STRAGGLER_GRACE_SEC = 180;
const MAX_MIN_COMPLETED = 1000;
const DEBOUNCE_MS = 20;
const SAFETY_CHECK_MS = 5000;
const READ_BATCH_SIZE = 16;
const JOB_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const TERMINAL_STATUSES = new Set<JobStatus>(["completed", "failed", "timed_out", "cancelled"]);
const META_FILE = "meta.json";

const USAGE = `Usage: ${CLI_NAME} wait --job <id> [--job <id> ...] [--until any|all|quorum]
                 [--timeout <sec>] [--settle-ms <ms>] [--state-dir <path>]
                 [--min-completed <n>] [--straggler-grace-sec <sec>] [--vendor <family>[,...]] [--host-vendor <family>]

Accepts positional job IDs and comma-separated --job values.
Defaults: --until any, --timeout ${DEFAULT_TIMEOUT_SEC}, --settle-ms ${DEFAULT_SETTLE_MS}.
--until quorum (readonly jobs only; a write job is refused): wake once --min-completed jobs (default ${DEFAULT_MIN_COMPLETED}) completed AND they
cover every --vendor family (the --host-vendor family is ignored) or, without --vendor, two distinct known vendor families; the
still-running jobs then get --straggler-grace-sec (default ${DEFAULT_STRAGGLER_GRACE_SEC}) to finish. They are flagged straggler:true and
never cancelled. Failed, cancelled or timed-out jobs never count toward the quorum.
Use --help or -h to show this message.

Exit codes:
  0    a job finished (wake_reason "terminal", "quorum" or "all_terminal")
  2    --timeout elapsed first (wake_reason "timeout"); jobs are still pending
  130  interrupted by SIGINT or SIGTERM (wake_reason "cancelled")
  1    invalid arguments or an unexpected error
The JSON result is printed in every case, so \`${CLI_NAME} wait --job X && next\` only continues after a finished job.`;

type WaitUntil = "any" | "all" | "quorum";
type WakeReason = "terminal" | "all_terminal" | "quorum" | "timeout" | "cancelled";

/** Vendor family of a model id (on the harness the job used, when known), or undefined when it cannot be told. */
export type VendorResolver = (modelId: string, harnessId?: string) => string | undefined;

export interface WaitCliOptions {
  jobIds: readonly string[];
  until?: WaitUntil;
  timeoutSec?: number;
  settleMs?: number;
  stateDir?: string;
  signal?: AbortSignal;
  /** `until: "quorum"`: completed jobs needed (default 2). */
  minCompleted?: number;
  /** `until: "quorum"`: seconds the stragglers get after the quorum is met (default 180). */
  stragglerGraceSec?: number;
  /** `until: "quorum"`: vendor families the completed jobs must cover. */
  requiredVendors?: readonly string[];
  /** `until: "quorum"`: the host's own vendor family, which never counts as independent coverage. */
  hostVendor?: string;
  /** `until: "quorum"`: model -> vendor family; defaults to the configured catalog. */
  vendorOf?: VendorResolver;
}

interface WaitJob {
  job_id: string;
  status: JobStatus | "pending";
  harness?: string;
  model?: string;
  subtask_id?: string;
  plan_id?: string;
  exit_code?: number;
  error_code?: ErrorCode;
  mode?: RunMode;
  finished_at?: string;
  /** `until: "quorum"`: still running after the quorum was met. Flagged only, never cancelled. */
  straggler?: boolean;
}

export interface WaitQuorumStatus {
  min_completed: number;
  completed_count: number;
  vendors: string[];
  required_vendors: string[];
  satisfied: boolean;
  straggler_grace_sec: number;
  stragglers: string[];
}

export interface WaitCliResult {
  wake_reason: WakeReason;
  until: WaitUntil;
  held_ms: number;
  pending_count: number;
  jobs: WaitJob[];
  quorum?: WaitQuorumStatus;
}

interface WatchedDirectory {
  watcher: FSWatcher;
  jobs: Set<WatchedJob>;
}

interface WatchedJob {
  dir: string;
  snapshot: WaitJob;
  watch?: WatchedDirectory;
  /** Identity of the meta.json version behind `snapshot`; an unchanged file is not read again. */
  metaSignature?: string;
}

function checkInteger(value: number, min: number, max: number, flag: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}.`);
  }
}

/**
 * Cheap identity of the current meta.json (inode, size, change times). Metadata is replaced atomically, so every
 * real update changes it; replayed or coalesced watcher events (macOS FSEvents) leave it equal. Undefined if absent.
 */
async function statMetaSignature(dir: string): Promise<string | undefined> {
  try {
    const { ino, size, mtimeNs, ctimeNs } = await stat(join(dir, META_FILE), { bigint: true });
    return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  } catch {
    return undefined;
  }
}

async function readJob(jobId: string, dir: string, signal: AbortSignal): Promise<WaitJob> {
  try {
    const job = JSON.parse(await readFile(join(dir, "meta.json"), { encoding: "utf8", signal })) as Partial<JobRecord> | null;
    const status = job?.status;
    if (job && status && (status === "queued" || status === "running" || TERMINAL_STATUSES.has(status))) {
      return {
        job_id: jobId,
        status,
        harness: job.harness,
        model: job.model,
        subtask_id: job.subtask_id,
        plan_id: job.plan_id,
        exit_code: job.result?.exit_code,
        error_code: job.error?.code,
        ...(job.mode === undefined ? {} : { mode: job.mode }),
        ...(job.finished_at === undefined ? {} : { finished_at: job.finished_at }),
      };
    }
  } catch {
    // Missing, unreadable, and partially written metadata can be retried on the next event.
  }
  return { job_id: jobId, status: "pending" };
}

function isTerminalSnapshot(job: WaitJob): boolean {
  return job.status !== "pending" && TERMINAL_STATUSES.has(job.status);
}

function countPending(jobs: readonly WatchedJob[]): number {
  let pending = 0;
  for (const { snapshot: { status } } of jobs) {
    if (status === "pending" || !TERMINAL_STATUSES.has(status)) pending++;
  }
  return pending;
}

/** The configured catalog's model -> vendor family map; a model the catalog does not know has no (known) vendor. */
function catalogVendorResolver(): VendorResolver {
  const config = new ConfigManager().reloadIfChanged();
  return (modelId, harnessId) => {
    const model = Object.hasOwn(config.models, modelId) ? config.models[modelId] : undefined;
    // The route the job actually used wins (the same rule the MCP quorum applies); the model's own harness is the fallback.
    const usedId = harnessId !== undefined && Object.hasOwn(config.harnesses, harnessId) ? harnessId : model?.harness;
    const harness = usedId !== undefined && Object.hasOwn(config.harnesses, usedId) ? config.harnesses[usedId] : undefined;
    return model && harness ? inferVendorFamily(model, harness.driver, harness.default_upstream_provider) : undefined;
  };
}

interface QuorumSettings {
  minCompleted: number;
  graceMs: number;
  requiredVendors: string[];
  hostVendor?: string;
  vendorOf: VendorResolver;
}

/**
 * The soft quorum: enough jobs completed AND the completed jobs cover the required independent vendor families (or two
 * distinct known ones). `reachedAt` is the completion time of the job that completed it (the straggler grace counts from there).
 */
function evaluateQuorum(
  jobs: readonly WaitJob[], settings: QuorumSettings, graceSec: number, completionTimeOf: (job: WaitJob) => number,
): { status: WaitQuorumStatus; reachedAt?: number } {
  // Only completed READONLY jobs of a known vendor other than the host's count (the same rule as the MCP quorum). A job whose
  // metadata is not read yet, or has no mode, is outside the quorum: it can never count as an independent completion.
  const independentVendor = (job: WaitJob): string | undefined => {
    if (job.status !== "completed" || job.mode !== "readonly" || job.model === undefined) return undefined;
    const vendor = settings.vendorOf(job.model, job.harness)?.trim().toLowerCase();
    return isKnownVendor(vendor) && vendor !== settings.hostVendor ? vendor : undefined;
  };
  const completed = jobs.filter((job) => independentVendor(job) !== undefined)
    .sort((a, b) => completionTimeOf(a) - completionTimeOf(b));
  const covered = new Set<string>();
  const covers = (): boolean => settings.requiredVendors.length > 0
    ? settings.requiredVendors.every((vendor) => covered.has(vendor)) : covered.size >= 2;
  let reachedAt: number | undefined;
  completed.forEach((job, index) => {
    covered.add(independentVendor(job)!);
    if (reachedAt === undefined && index + 1 >= settings.minCompleted && covers()) {
      reachedAt = completionTimeOf(job);
    }
  });
  const satisfied = reachedAt !== undefined;
  return {
    ...(reachedAt === undefined ? {} : { reachedAt }),
    status: {
      min_completed: settings.minCompleted, completed_count: completed.length, vendors: [...covered].sort(),
      required_vendors: [...settings.requiredVendors], satisfied, straggler_grace_sec: graceSec,
      stragglers: satisfied ? jobs.filter((job) => !isTerminalSnapshot(job)).map((job) => job.job_id) : [],
    },
  };
}

export async function waitForJobsOnDisk(options: WaitCliOptions): Promise<WaitCliResult> {
  const {
    until = "any", timeoutSec = DEFAULT_TIMEOUT_SEC, settleMs = DEFAULT_SETTLE_MS, stateDir, signal,
  } = options;
  const jobIds = [...new Set(options.jobIds)];
  if (jobIds.length === 0) throw new Error("Specify at least one job ID.");
  for (const id of jobIds) {
    if (typeof id !== "string" || !JOB_ID.test(id)) throw new Error(`Invalid job ID: ${JSON.stringify(id)}.`);
  }
  if (until !== "any" && until !== "all" && until !== "quorum") throw new Error("--until must be any, all or quorum.");
  checkInteger(timeoutSec, 1, MAX_TIMEOUT_SEC, "--timeout");
  checkInteger(settleMs, 0, MAX_SETTLE_MS, "--settle-ms");
  if (stateDir === "") throw new Error("--state-dir must be a non-empty path.");
  const minCompleted = options.minCompleted ?? DEFAULT_MIN_COMPLETED;
  const stragglerGraceSec = options.stragglerGraceSec ?? DEFAULT_STRAGGLER_GRACE_SEC;
  checkInteger(minCompleted, 1, MAX_MIN_COMPLETED, "--min-completed");
  checkInteger(stragglerGraceSec, 0, MAX_TIMEOUT_SEC, "--straggler-grace-sec");
  const hostVendor = options.hostVendor?.trim().toLowerCase() || undefined;
  const quorum: QuorumSettings | undefined = until !== "quorum" ? undefined : {
    minCompleted, graceMs: stragglerGraceSec * 1000, ...(hostVendor ? { hostVendor } : {}),
    requiredVendors: [...new Set((options.requiredVendors ?? []).map((vendor) => vendor.trim().toLowerCase()).filter(Boolean))]
      .filter((vendor) => isKnownVendor(vendor) && vendor !== hostVendor),
    vendorOf: options.vendorOf ?? catalogVendorResolver(),
  };

  const start = performance.now();
  const deadline = start + timeoutSec * 1000;
  const runsDir = resolve(stateDir === undefined ? getRunsDir() : join(stateDir, "runs"));
  let savedHostVendorRead = quorum === undefined || quorum.hostVendor !== undefined;
  const jobs: WatchedJob[] = jobIds.map((id) => ({
    dir: join(runsDir, id),
    snapshot: { job_id: id, status: "pending" },
  }));
  /** When each completed job without a `finished_at` was first seen completed: fixed once, so the straggler grace can really elapse. */
  const firstSeenCompletedAt = new Map<string, number>();
  const completionTimeOf = (job: WaitJob): number => {
    const finishedAt = Date.parse(job.finished_at ?? "");
    if (Number.isFinite(finishedAt)) return finishedAt;
    const seen = firstSeenCompletedAt.get(job.job_id) ?? Date.now();
    firstSeenCompletedAt.set(job.job_id, seen);
    return seen;
  };
  const watches = new Map<string, WatchedDirectory>();
  const dirty = new Set<WatchedJob>();
  const reads = new AbortController();
  let debounce: NodeJS.Timeout | undefined;
  let safety: NodeJS.Timeout | undefined;
  let settle: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  let settleExpired = false;
  let confirming = false;
  let deadlineReached = false;
  let reading = true;
  let stopped = false;
  let complete!: (reason: WakeReason) => void;
  let rejectWake!: (error: unknown) => void;
  const wake = new Promise<WakeReason>((done, reject) => {
    complete = done;
    rejectWake = reject;
  });

  function finish(reason: WakeReason): void {
    if (stopped) return;
    stopped = true;
    complete(reason);
  }

  function fail(error: unknown): void {
    if (stopped) return;
    stopped = true;
    rejectWake(error);
  }

  function unwatch(dir: string, entry: WatchedDirectory): void {
    watches.delete(dir);
    entry.watcher.close();
  }

  function watchDirectory(dir: string): WatchedDirectory | undefined {
    const existing = watches.get(dir);
    if (existing) return existing;
    try {
      const watchedJobs = new Set<WatchedJob>();
      const watcher = watch(dir, (event, filename) => {
        if (watches.get(dir) !== entry) return;
        if (event === "rename" && (filename === null || filename === basename(dir))) {
          // Reattach if the watched directory itself was removed or replaced.
          unwatch(dir, entry);
          schedule(watchedJobs);
          return;
        }
        schedule([...watchedJobs].filter((job) => {
          const suffix = relative(dir, job.dir);
          // Inside the job folder only the metadata file (or its atomic-write temp `meta.json.<id>.tmp`) matters.
          if (!suffix) return !filename || filename === META_FILE || filename.startsWith(`${META_FILE}.`);
          return !filename || filename === suffix.split(sep, 1)[0];
        }));
      });
      const entry: WatchedDirectory = { watcher, jobs: watchedJobs };
      watches.set(dir, entry);
      watcher.on("error", () => {
        if (watches.get(dir) !== entry) return;
        unwatch(dir, entry);
        schedule(watchedJobs);
      });
      return entry;
    } catch {
      // A missing directory or unsupported watcher still has the safety check.
      return undefined;
    }
  }

  function watchNearestDirectory(dir: string): WatchedDirectory | undefined {
    const direct = watchDirectory(dir);
    const parent = dirname(dir);
    if (direct || parent === dir) return direct;
    const ancestor = watchNearestDirectory(parent);
    // With the ancestor armed, retry the child to catch a concurrent mkdir.
    return watchDirectory(dir) ?? ancestor;
  }

  function attachWatchers(affected: readonly WatchedJob[]): void {
    // Move each affected job to its closest available directory.
    for (const job of affected) {
      job.watch?.jobs.delete(job);
      job.watch = watchNearestDirectory(job.dir);
      job.watch?.jobs.add(job);
    }
    for (const [dir, entry] of watches) {
      if (entry.jobs.size === 0) unwatch(dir, entry);
    }
  }

  /** The host vendor saved with the watched jobs' plan, used when the caller passed none (read once, after the first metadata read). */
  async function adoptSavedHostVendor(): Promise<void> {
    if (savedHostVendorRead || quorum === undefined) return;
    const planId = jobs.find((job) => job.snapshot.plan_id !== undefined)?.snapshot.plan_id;
    if (planId === undefined) return;
    savedHostVendorRead = true;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(planId)) return;
    try {
      const plan = JSON.parse(await readFile(join(runsDir, "plans", `${planId}.json`), { encoding: "utf8", signal: reads.signal })) as { host_vendor?: unknown };
      const saved = typeof plan.host_vendor === "string" ? plan.host_vendor.trim().toLowerCase() : "";
      if (saved && isKnownVendor(saved)) {
        quorum.hostVendor = saved;
        quorum.requiredVendors = quorum.requiredVendors.filter((vendor) => vendor !== saved);
      }
    } catch {
      // No readable plan record: the host family stays unknown, exactly as when the caller passes none.
    }
  }

  async function readJobs(affected: readonly WatchedJob[]): Promise<void> {
    for (let offset = 0; offset < affected.length && !stopped; offset += READ_BATCH_SIZE) {
      await Promise.all(affected.slice(offset, offset + READ_BATCH_SIZE).map(async (job) => {
        // Stat before reading: a write landing in between only costs one redundant read later, never a missed update.
        const signature = await statMetaSignature(job.dir);
        if (signature !== undefined && signature === job.metaSignature && job.snapshot.status !== "pending") return;
        const snapshot = await readJob(job.snapshot.job_id, job.dir, reads.signal);
        // A transient read failure must not turn an already-seen terminal result back into "pending" (quorum exits re-verify privately).
        if (!stopped && !(snapshot.status === "pending" && isTerminalSnapshot(job.snapshot))) {
          job.snapshot = snapshot;
          job.metaSignature = snapshot.status === "pending" ? undefined : signature;
          if (snapshot.status === "completed") completionTimeOf(snapshot);
        }
      }));
    }
    await adoptSavedHostVendor();
  }

  /**
   * Quorum waits are for readonly jobs: a write job left running as a straggler could keep editing a checkout. Runs before
   * EVERY terminal or quorum exit, so an already-terminal write job is refused too instead of ending as all_terminal.
   * Returns true when the wait was failed.
   */
  function rejectQuorumWriter(): boolean {
    const writer = quorum ? jobs.find((job) => job.snapshot.mode === "write") : undefined;
    if (!writer) return false;
    fail(new Error(`--until quorum is for readonly jobs: job ${writer.snapshot.job_id} is a write job. Use --until all (or any) for it.`));
    return true;
  }

  /**
   * A job whose metadata is not read yet, or whose metadata carries no (or a non-readonly) mode, is not VERIFIED readonly: it might
   * be a write job, so no quorum is declared around it, whether it is a straggler or already finished (see `quorumHolds`).
   */
  const hasUnverifiedMembership = (): boolean => jobs.some((job) => job.snapshot.status === "pending" || job.snapshot.mode !== "readonly");

  /** Milliseconds of straggler grace still left once the quorum was reached (0 when it has elapsed or nothing is still running). */
  const graceRemainingMs = (settings: QuorumSettings, reachedAt: number | undefined): number =>
    Math.max(0, settings.graceMs - (Date.now() - (reachedAt ?? Date.now())));

  /**
   * The ONE gate every quorum exit (immediate, grace timer, timeout) goes through. It re-reads the current state: every watched job
   * must still be a verified readonly job, the quorum criteria must still hold, and the straggler grace must have ACTUALLY elapsed
   * (measured from the moment the quorum was reached, not from the wait timeout).
   */
  function quorumConfirmed(settings: QuorumSettings): boolean {
    return quorumHolds(jobs.map((job) => job.snapshot), settings);
  }

  /** The quorum rules applied to one explicit list of snapshots (the shared cache or a private verification read). */
  function quorumHolds(snapshots: readonly WaitJob[], settings: QuorumSettings): boolean {
    if (snapshots.some((job) => job.status === "pending" || job.mode !== "readonly")) return false;
    const { status, reachedAt } = evaluateQuorum(snapshots, settings, stragglerGraceSec, completionTimeOf);
    return status.satisfied && graceRemainingMs(settings, reachedAt) === 0;
  }

  /**
   * Reads EVERY watched job's metadata from disk into a private list: no signature shortcut (a concurrent poll that has just cached
   * a job can never make the verification skip it) and no write to the shared cache (a concurrent poll can never overwrite what the
   * verification saw). A missing or unparsable file comes back as "pending".
   */
  async function readVerificationSnapshots(): Promise<WaitJob[]> {
    const fresh: WaitJob[] = [];
    for (let offset = 0; offset < jobs.length && !stopped; offset += READ_BATCH_SIZE) {
      fresh.push(...await Promise.all(jobs.slice(offset, offset + READ_BATCH_SIZE).map((job) => readJob(job.snapshot.job_id, job.dir, reads.signal))));
    }
    return fresh;
  }

  /**
   * The last step before EVERY quorum exit: all watched jobs' metadata is read afresh into a private snapshot (a stale snapshot
   * never decides), then the readonly membership, the quorum criteria and the grace are verified again on THAT snapshot alone, so a
   * concurrent poll can neither hide a job from the verification nor overwrite what it saw. An exit that no longer holds simply does
   * not happen; the wait goes on (or ends at its deadline).
   */
  async function confirmQuorumExit(settings: QuorumSettings): Promise<void> {
    if (confirming || stopped) return;
    confirming = true;
    let verified: WaitJob[];
    try {
      verified = await readVerificationSnapshots();
    } finally {
      confirming = false;
    }
    if (stopped) return;
    const confirmed = quorumHolds(verified, settings);
    // The verification read is the newest truth: it replaces the shared state in one synchronous step, so no poll can interleave.
    for (const [index, job] of jobs.entries()) {
      job.snapshot = verified[index];
      job.metaSignature = undefined;
      if (job.snapshot.status === "completed") completionTimeOf(job.snapshot);
    }
    if (rejectQuorumWriter()) return;
    if (deadlineReached) finishAtDeadline(confirmed);
    else if (confirmed) finish("quorum");
    else checkQuorum(settings);
  }

  function onGraceTimer(settings: QuorumSettings): void {
    grace = undefined;
    if (stopped || rejectQuorumWriter()) return;
    // A grace timer that fired early, or after the quorum stopped holding (a job lost its mode, a vendor dropped out), decides nothing:
    // checkQuorum re-arms it for the time that is really left, or leaves the wait to the timeout.
    if (quorumConfirmed(settings)) void confirmQuorumExit(settings).catch(fail);
    else checkQuorum(settings);
  }

  function checkQuorum(settings: QuorumSettings): void {
    if (hasUnverifiedMembership()) return;
    const { status, reachedAt } = evaluateQuorum(jobs.map((job) => job.snapshot), settings, stragglerGraceSec, completionTimeOf);
    if (!status.satisfied || grace !== undefined) return;
    const remaining = graceRemainingMs(settings, reachedAt);
    if (remaining === 0) void confirmQuorumExit(settings).catch(fail);
    // Never shortened to the wait deadline: when the timeout comes first it reports "timeout", not a quorum whose grace has not elapsed.
    else grace = setTimeout(() => onGraceTimer(settings), remaining);
  }

  function checkCondition(initial = false, finalSettleRead = false): void {
    if (rejectQuorumWriter()) return;
    const pending = countPending(jobs);
    if (pending === 0) finish("all_terminal");
    else if (quorum) checkQuorum(quorum);
    else if (until === "any" && pending < jobs.length) {
      const remaining = deadline - performance.now();
      if (initial || finalSettleRead || settleMs === 0 || remaining <= 0) {
        finish("terminal");
      } else if (settle === undefined) {
        settle = setTimeout(() => {
          // Include changes that arrived just before the settle window closed.
          settleExpired = true;
          scheduleFullRead();
        }, Math.min(settleMs, remaining));
      }
    }
    if (finalSettleRead) {
      settle = undefined;
      settleExpired = false;
    }
  }

  async function refresh(): Promise<void> {
    reading = true;
    const finalSettleRead = settleExpired;
    const affected = [...dirty];
    dirty.clear();
    attachWatchers(affected);
    await readJobs(affected);
    reading = false;
    if (stopped) return;
    checkCondition(false, finalSettleRead);
    schedule([]);
  }

  function schedule(affected: Iterable<WatchedJob>): void {
    if (stopped) return;
    for (const job of affected) dirty.add(job);
    if (reading || dirty.size === 0) return;
    if (settleExpired) {
      clearTimeout(debounce);
      debounce = undefined;
      void refresh().catch(fail);
    } else if (debounce === undefined) {
      debounce = setTimeout(() => {
        debounce = undefined;
        void refresh().catch(fail);
      }, DEBOUNCE_MS);
    }
  }

  /** Safety nets re-read every job even when its meta.json looks unchanged, in case a watcher event was lost. */
  function scheduleFullRead(): void {
    forgetSignatures();
    schedule(jobs);
  }

  function forgetSignatures(): void {
    for (const job of jobs) job.metaSignature = undefined;
  }

  async function startWatching(): Promise<void> {
    await readJobs(jobs);
    if (stopped) return;
    checkCondition(true);
    if (stopped) return;
    attachWatchers(jobs);
    // Close the gap between the first read and the watchers: always read once more, whatever the signatures say.
    forgetSignatures();
    await readJobs(jobs);
    if (stopped) return;
    checkCondition();
    if (stopped) return;
    reading = false;
    schedule([]);
    safety = setInterval(scheduleFullRead, SAFETY_CHECK_MS);
  }

  const cancel = () => finish("cancelled");
  /** The wake at the wait deadline: all done, a confirmed quorum, a finished job (any), or a timeout. */
  function finishAtDeadline(quorumVerified?: boolean): void {
    if (rejectQuorumWriter()) return;
    const pending = countPending(jobs);
    if (pending === 0) finish("all_terminal");
    else if (quorum) finish((quorumVerified ?? quorumConfirmed(quorum)) ? "quorum" : "timeout");
    else finish(until === "any" && pending < jobs.length ? "terminal" : "timeout");
  }
  const timeout = setTimeout(() => {
    deadlineReached = true;
    // A quorum that would end the wait is confirmed against a fresh read first; a confirmation already in flight decides instead.
    if (confirming) return;
    if (quorum && !stopped && countPending(jobs) > 0 && quorumConfirmed(quorum)) void confirmQuorumExit(quorum).catch(fail);
    else finishAtDeadline();
  }, deadline - performance.now());
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    else void startWatching().catch(fail);
    const wakeReason = await wake;
    let snapshots = jobs.map((job) => job.snapshot);
    const quorumStatus = quorum && wakeReason !== "cancelled" ? evaluateQuorum(snapshots, quorum, stragglerGraceSec, completionTimeOf).status : undefined;
    if (quorumStatus?.satisfied) {
      const stragglers = new Set(quorumStatus.stragglers);
      snapshots = snapshots.map((job) => stragglers.has(job.job_id) ? { ...job, straggler: true } : job);
    }
    return {
      wake_reason: wakeReason,
      until,
      held_ms: Math.round(performance.now() - start),
      pending_count: countPending(jobs),
      jobs: snapshots,
      ...(quorumStatus ? { quorum: quorumStatus } : {}),
    };
  } finally {
    reads.abort();
    clearTimeout(timeout);
    clearTimeout(debounce);
    clearTimeout(settle);
    clearTimeout(grace);
    clearInterval(safety);
    signal?.removeEventListener("abort", cancel);
    for (const [dir, entry] of watches) unwatch(dir, entry);
  }
}

function parseInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

export const WAIT_EXIT_CODES: Readonly<Record<WakeReason, number>> = { terminal: 0, all_terminal: 0, quorum: 0, timeout: 2, cancelled: 130 };

/** Prints the JSON result and returns the process exit code (see the exit codes in the usage text). */
export async function runWaitCommand(args: string[]): Promise<number> {
  const { values, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      job: { type: "string", multiple: true },
      until: { type: "string" },
      timeout: { type: "string" },
      "settle-ms": { type: "string" },
      "state-dir": { type: "string" },
      "min-completed": { type: "string" },
      "straggler-grace-sec": { type: "string" },
      vendor: { type: "string", multiple: true },
      "host-vendor": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const until = values.until ?? "any";
  if (until !== "any" && until !== "all" && until !== "quorum") throw new Error("--until must be any, all or quorum.");
  const jobIds = tokens.flatMap((token) => {
    if (token.kind === "positional") return [token.value];
    if (token.kind === "option" && token.name === "job") return token.value?.split(",") ?? [];
    return [];
  });

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const result = await waitForJobsOnDisk({
      jobIds,
      until,
      timeoutSec: parseInteger(values.timeout),
      settleMs: parseInteger(values["settle-ms"]),
      stateDir: values["state-dir"],
      signal: controller.signal,
      minCompleted: parseInteger(values["min-completed"]),
      stragglerGraceSec: parseInteger(values["straggler-grace-sec"]),
      requiredVendors: values.vendor?.flatMap((entry) => entry.split(",")),
      hostVendor: values["host-vendor"],
    });
    console.log(JSON.stringify(result, null, 2));
    return WAIT_EXIT_CODES[result.wake_reason];
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
