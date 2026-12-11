import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getRunsDir } from "../config/paths.js";
import type { JobRecord, JobResult, JobStatus, ProgressCheckpoint, ReviewExhaustedDetails, StructuredError } from "../types.js";
import { utf8PrefixLength } from "./output.js";
import { parsePsEnvironmentListing } from "./process-tree.js";

const MAX_READ_BYTES = 24_000;
const SAFE_JOB_DIR_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const DAY_MS = 86_400_000;
const LIVE_JOB_GRACE_MS = DAY_MS;
/** Only these statuses prove a run is finished; anything else (missing, unknown, queued, running) may still be live. */
const TERMINAL_STATUSES: ReadonlySet<unknown> = new Set<JobStatus>(["completed", "failed", "timed_out", "cancelled"]);
const MAX_META_BYTES = 262_144;
/** Persisted `worktree.changed_files` is capped so `meta.json` stays far below `MAX_META_BYTES`. */
const MAX_PERSISTED_FILES_BYTES = 128 * 1024;
const WORKTREE_REF_FILE = "worktree-ref.json";
const MAX_WORKTREE_REF_BYTES = 16_384;
const MAX_UTF8_CHAR_BYTES = 4;
/** `O_NOFOLLOW` and `O_NONBLOCK` do not exist on every platform; the regular-file check still applies there. */
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_SCAN_DEPTH = 4;
/** Directory inside `runs/` that holds plan ledger files; it is never a job directory. */
const PLANS_DIR_NAME = "plans";
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 1_000;
/** Most job directories (newest by mtime) whose metadata `listStoredJobs` reads before ordering by `created_at`. */
const MAX_LIST_SCAN = 2_000;
/** Full structured contract output of a job, kept beside `meta.json` when it is too large to inline there. */
const STRUCTURED_FILE = "structured.json";
/** Complete REVIEW_EXHAUSTED packet of a job whose `meta.json` carries a bounded copy. */
const REVIEW_EXHAUSTED_FILE = "review-exhausted.json";
const MAX_STRUCTURED_BYTES = 512 * 1024;
/** Structured output larger than this (serialized) moves to `structured.json`; `meta.json` keeps a small summary. */
const MAX_INLINE_STRUCTURED_BYTES = 16 * 1024;
/** Short decision fields copied into the inline summary of offloaded structured output. */
const STRUCTURED_SUMMARY_KEYS = ["decision", "verdict", "winner"] as const;
const MAX_SUMMARY_FIELD_CHARS = 128;
/** M34: `meta.json` is fitted under this many bytes, well below the `MAX_META_BYTES` read bound, after every offload or trim step. */
const META_SAFE_CEILING_BYTES = 240_000;
/** Extra bytes cut beyond the measured excess when the summary and the diff excerpt are trimmed (the notice, rounding). */
const TRIM_MARGIN_BYTES = 1_024;
const TRIMMED_NOTICE = "\n[... trimmed to fit meta.json; the full output is in the job's log files ...]";
const MAX_TRIMMED_WARNINGS = 32;
/** Bound of each string field the last-resort skeleton keeps. */
const MAX_SKELETON_FIELD_BYTES = 4_096;
const MAX_POINTER_FIELD_CHARS = 256;
/** M34: a pointer path (`full_packet_path`, `ledger_file`) is kept whole up to this length (any real path), else left out. */
const MAX_POINTER_PATH_CHARS = 4_096;
/** M34: most scope entries the skeleton keeps; each is cut to `MAX_POINTER_FIELD_CHARS`. */
const MAX_SKELETON_SCOPE_ENTRIES = 64;
/** M19: bytes of `result.touched_paths` the skeleton keeps; a longer list is cut and marked `touched_paths_incomplete`. */
const MAX_SKELETON_TOUCHED_BYTES = 16 * 1024;
/** M34: bound of each free-text field of the minimal tier, the hard guard after the skeleton. */
const MAX_MINIMAL_FIELD_BYTES = 256;
const LOG_FILES = {
  summary: "result.md",
  stdout: "stdout.log",
  stderr: "stderr.log",
  diff: "diff.patch",
  checkpoint: "checkpoint.json",
} as const;

export type LogPart = keyof typeof LOG_FILES | "files";

/**
 * Tiny, guaranteed-bounded record of the two facts that keep a live worktree's run directory alive: the job status and
 * the worktree path. It survives a `meta.json` that is unreadable or over the size cap.
 */
export interface WorktreeRef {
  status: JobStatus;
  worktree_path: string;
}

export interface LogChunk {
  job_id: string;
  part: LogPart;
  text: string;
  offset_bytes: number;
  next_offset_bytes: number;
  total_bytes: number;
  eof: boolean;
}

export interface PruneRunsOptions {
  /** Delete finished runs older than this many days; 0 disables age-based pruning. */
  retentionDays: number;
  /** Keep the total size of finished runs under this many bytes (oldest first); 0 disables size-based pruning. */
  maxTotalBytes: number;
  /** Jobs owned by this process that must never be pruned. */
  activeJobIds?: ReadonlySet<string>;
  now?: number;
  /** Stops scanning and removing as soon as it is aborted; already removed runs stay removed. */
  signal?: AbortSignal;
}

/** A job directory found on disk, with the metadata it holds. */
export interface StoredJob {
  job_id: string;
  meta: Partial<JobRecord>;
  dir: string;
  /** Last modification time of the job directory; it changes every time `meta.json` is rewritten. */
  mtimeMs: number;
}

export interface PruneRunsResult {
  removed: number;
  freedBytes: number;
}

interface PruneCandidate {
  dir: string;
  bytes: number;
  timestamp: number;
}

interface DirectoryUsage {
  /** Sum of regular file sizes below the directory; symbolic links are neither followed nor counted. */
  bytes: number;
  /** Newest mtime of the directory and the files and directories below it. */
  latestMtimeMs: number;
}

/** Statuses of a job that may still be owned by a live orchestrator process. */
const ACTIVE_STATUSES: ReadonlySet<unknown> = new Set<JobStatus>(["queued", "running"]);
/** Per-job lock taken while a persisted active job is proven orphaned and rewritten. */
const RECONCILE_LOCK_FILE = "reconcile.lock";
/** Present while a reconciled job's follow-up (its plan node update) has not succeeded yet; see `reconcileOrphanedJobs`. */
const RECONCILE_PENDING_FILE = "plan-reconcile.pending";
/**
 * A reconcile lock whose owner cannot be read (left empty by a crash between its creation and its first write) is stale after
 * this long. A lock that names its owner is never judged by age: only a proven-dead owner on this host makes it stale.
 */
const UNREADABLE_LOCK_STALE_MS = 60_000;
/** Largest reconcile lock file that is read; anything larger is not ours and is never taken over. */
const MAX_LOCK_BYTES = 4_096;
/** One store is reconciled at most this often from telemetry reads; an explicit `force` bypasses it. */
const RECONCILE_THROTTLE_MS = 30_000;
/** Most stores whose last reconciliation time is remembered. */
const MAX_RECONCILE_THROTTLE_ENTRIES = 64;
const HOST_ID_CHARS = 16;
/** A process table with more entries than this is not scanned at all: the answer is "unknown", never a partial "none". */
const MAX_SCANNED_PROCESSES = 65_536;
const PS_PATH = "/bin/ps";
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const JOB_ID_ENV = "ORCH_JOB_ID";
const JOB_CHAIN_ENV = "ORCH_JOB_CHAIN";
const lastReconciledAt = new Map<string, number>();

/** A non-reversible id of this host, so a persisted owner can be matched without storing the host name. */
export function currentHostId(): string {
  return createHash("sha256").update(hostname()).digest("hex").slice(0, HOST_ID_CHARS);
}

/** What the orphan check needs from the operating system; injectable for offline tests. */
export interface OrphanProbe {
  hostId(): string;
  /** True unless the process is proven gone (an unknown answer counts as alive). */
  isProcessAlive(pid: number): boolean;
  /**
   * For each job id, the processes still carrying its job marker, from ONE listing of the process table (batched, never blocking
   * the event loop). Undefined when that listing is unsupported, failed or incomplete: nothing is proven then; a job missing from
   * the map is not proven either. `cliPids` names each job's recorded CLI process (its session leader), so a process whose
   * environment the OS hides can still be attributed by its session; `createdAtMs` (each job's creation, epoch ms) rules out a
   * hidden process that started before the job. Any other hidden process leaves the job unknown.
   */
  markedPids(
    jobIds: readonly string[], cliPids?: ReadonlyMap<string, number>, createdAtMs?: ReadonlyMap<string, number>,
  ): Promise<ReadonlyMap<string, readonly number[]> | undefined>;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** True when a `/proc` read failed only because the process exited meanwhile. */
function processGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

/** Whether a NUL-separated environment block carries the job's marker (`ORCH_JOB_ID=<id>` or the id in `ORCH_JOB_CHAIN`). */
function environCarriesJob(environ: Buffer, jobId: string): boolean {
  if (!environ.includes(jobId)) return false;
  for (const entry of environ.toString("utf8").split("\0")) {
    if (entry === `${JOB_ID_ENV}=${jobId}`) return true;
    if (entry.startsWith(`${JOB_CHAIN_ENV}=`) && entry.slice(JOB_CHAIN_ENV.length + 1).split(",").includes(jobId)) return true;
  }
  return false;
}

/** True when a `/proc` read was refused: the process is non-dumpable (setuid, capabilities, `ssh`), so its environment is hidden. */
function accessDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

/** Kernel clock ticks per second of `/proc/<pid>/stat` start times (USER_HZ, 100 on every mainstream Linux build). */
const PROC_CLOCK_TICKS_PER_SEC = 100;
/** Margin for clock granularity and skew when a hidden process is judged older than a job (and so not its descendant). */
const PROCESS_START_SLACK_MS = 2_000;

/** One process of this user whose environment the OS hides: its session and, when known, when it started (epoch ms). */
export interface HiddenProcess {
  pid: number;
  session: number;
  startedAtMs?: number;
}

/** The boot time from `/proc/stat` (epoch ms), or undefined when it cannot be read. */
async function linuxBootTimeMs(): Promise<number | undefined> {
  try {
    const match = /^btime\s+(\d+)\s*$/m.exec(await readFile("/proc/stat", "utf8"));
    const seconds = match ? Number(match[1]) : Number.NaN;
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1_000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session id and start time of a process from `/proc/<pid>/stat` (readable even for a non-dumpable process); "gone" when it
 * exited, undefined when the entry cannot be read or parsed.
 */
async function hiddenProcessOf(pid: number, bootTimeMs: number | undefined): Promise<HiddenProcess | "gone" | undefined> {
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    return processGone(error) ? "gone" : undefined;
  }
  // `pid (comm) state ppid pgrp session ... starttime(22)`: comm may hold spaces and parentheses, so fields are counted after
  // the last ")" (index 0 is field 3).
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const procState = fields[0];
  // A zombie (`Z`) or dead (`X`/`x`) process has already exited (Linux tears down its mm so `/proc/<pid>/environ` returns EACCES).
  if (procState === "Z" || procState === "X" || procState === "x") return "gone";
  const session = Number(fields[3]);
  if (!Number.isSafeInteger(session) || session < 0) return undefined;
  const ticks = Number(fields[19]);
  const startedAtMs = bootTimeMs !== undefined && Number.isSafeInteger(ticks) && ticks >= 0
    ? bootTimeMs + (ticks * 1_000) / PROC_CLOCK_TICKS_PER_SEC : undefined;
  return { pid, session, ...(startedAtMs !== undefined ? { startedAtMs } : {}) };
}

/**
 * Attributes this user's processes whose environment is hidden (non-dumpable: `ssh`, setuid helpers), so their job marker cannot
 * be read. The CLI is spawned as a session leader and its descendants share its session id even after it exited, so a hidden
 * process in the session of a job's recorded CLI PID counts as marked for that job. Any other hidden process is unknown for every
 * job, since it may be a descendant that left the session (`setsid`), unless it provably started before that job was created
 * (`createdAtMs`, with `PROCESS_START_SLACK_MS` of margin): only then is it not the job's descendant. A job left unknown is removed
 * from `marked`, so it is never proven orphaned on the strength of an unreadable environment.
 */
export function attributeHiddenProcesses(
  marked: Map<string, number[]>, hidden: readonly HiddenProcess[], cliPids: ReadonlyMap<string, number> | undefined,
  createdAtMs: ReadonlyMap<string, number> | undefined,
): void {
  for (const entry of hidden) {
    const sessionOwner = [...(cliPids ?? [])].find(([, cliPid]) => cliPid === entry.session)?.[0];
    if (sessionOwner !== undefined) {
      marked.get(sessionOwner)?.push(entry.pid);
      continue;
    }
    for (const jobId of [...marked.keys()]) {
      // Positive proof of a live marked descendant already keeps the job protected; never drop it to unknown.
      if ((marked.get(jobId)?.length ?? 0) > 0) continue;
      const created = createdAtMs?.get(jobId);
      const olderThanJob = created !== undefined && entry.startedAtMs !== undefined && entry.startedAtMs < created - PROCESS_START_SLACK_MS;
      if (!olderThanJob) marked.delete(jobId);
    }
  }
}

/**
 * Linux: one asynchronous pass over `/proc`. A process of another user is skipped (it cannot have inherited this user's job
 * marker environment, and a non-dumpable process is reported as root's). A process of this user whose environment is hidden is
 * attributed by its session (see `attributeHiddenProcesses`). Any other unreadable entry, an unreadable `/proc` or an oversized
 * table makes the whole answer unknown, so a hidden descendant is never taken for "none".
 */
async function scanLinuxMarkers(
  jobIds: readonly string[], cliPids?: ReadonlyMap<string, number>, createdAtMs?: ReadonlyMap<string, number>,
): Promise<Map<string, number[]> | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return undefined;
  }
  const bootTimeMs = await linuxBootTimeMs();
  const marked = new Map(jobIds.map((jobId): [string, number[]] => [jobId, []]));
  const hidden: HiddenProcess[] = [];
  let scanned = 0;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    if (++scanned > MAX_SCANNED_PROCESSES) return undefined;
    try {
      if ((await stat(`/proc/${name}`)).uid !== uid) continue;
      const environ = await readFile(`/proc/${name}/environ`);
      for (const jobId of jobIds) if (environCarriesJob(environ, jobId)) marked.get(jobId)!.push(pid);
    } catch (error) {
      if (processGone(error)) continue;
      if (!accessDenied(error)) return undefined;
      const entry = await hiddenProcessOf(pid, bootTimeMs);
      if (entry === "gone") continue;
      if (entry === undefined) return undefined;
      hidden.push(entry);
    }
  }
  attributeHiddenProcesses(marked, hidden, cliPids, createdAtMs);
  return marked;
}

/** The listing `ps` gives for this user's processes, with their environment; undefined when it fails or lists nothing usable. */
function listProcessesWithEnvironment(): Promise<string | undefined> {
  const env = { ...process.env };
  delete env[JOB_ID_ENV];
  delete env[JOB_CHAIN_ENV];
  return new Promise((resolveList) => {
    execFile(PS_PATH, ["-axEww", "-o", "pid=,command="], {
      encoding: "utf8", timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER_BYTES, windowsHide: true, env,
    }, (error, stdout) => resolveList(error ? undefined : stdout));
  });
}

/** macOS: one asynchronous `ps` listing; complete only when it lists this very process. */
async function scanDarwinMarkers(jobIds: readonly string[]): Promise<Map<string, number[]> | undefined> {
  const listing = await listProcessesWithEnvironment();
  if (listing === undefined || !new RegExp(`^\\s*${process.pid}\\s`, "m").test(listing)) return undefined;
  return new Map(jobIds.map((jobId): [string, number[]] => [jobId, parsePsEnvironmentListing(listing, jobId)]));
}

export const DEFAULT_ORPHAN_PROBE: OrphanProbe = {
  hostId: currentHostId,
  isProcessAlive: defaultIsProcessAlive,
  // Windows and other platforms have no job-marker listing, so an orphan is never proven there.
  markedPids: async (jobIds, cliPids, createdAtMs) => process.platform === "linux" ? scanLinuxMarkers(jobIds, cliPids, createdAtMs)
    : process.platform === "darwin" ? scanDarwinMarkers(jobIds) : undefined,
};

const validPid = (pid: unknown): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;

/**
 * The cheap half of the orphan proof, from the record alone: the job is queued/running, it names its owner orchestrator, that
 * owner ran on THIS host (so its PID means something here), is not this process and is gone, and the job's own CLI PID (if any)
 * is gone too. A record without owner data (written before owners were recorded) is never a candidate: on a store shared between
 * hosts its PIDs prove nothing. Every unknown answer means "not proven", so a live job is never touched.
 */
function orphanCandidate(meta: Partial<JobRecord>, probe: OrphanProbe): boolean {
  if (!ACTIVE_STATUSES.has(meta.status)) return false;
  const owner = meta.owner;
  if (owner === undefined || owner === null || typeof owner !== "object") return false;
  if (!validPid(owner.pid) || owner.host_id !== probe.hostId() || owner.pid === process.pid) return false;
  if (probe.isProcessAlive(owner.pid)) return false;
  return meta.pid === undefined || (validPid(meta.pid) && !probe.isProcessAlive(meta.pid));
}

/** The recorded CLI PID of each candidate that has one (the session leader its descendants share). */
function cliPidsOf(candidates: ReadonlyArray<{ jobId: string; meta: Partial<JobRecord> }>): Map<string, number> {
  const pids = new Map<string, number>();
  for (const { jobId, meta } of candidates) if (validPid(meta.pid)) pids.set(jobId, meta.pid);
  return pids;
}

/** The recorded creation time (epoch ms) of each candidate that has a valid one. */
function createdAtOf(candidates: ReadonlyArray<{ jobId: string; meta: Partial<JobRecord> }>): Map<string, number> {
  const created = new Map<string, number>();
  for (const { jobId, meta } of candidates) {
    const at = typeof meta.created_at === "string" ? Date.parse(meta.created_at) : Number.NaN;
    if (Number.isFinite(at)) created.set(jobId, at);
  }
  return created;
}

/** The second half of the proof: a complete process listing shows no process carrying the job's marker. */
function noMarkedProcess(marked: ReadonlyMap<string, readonly number[]> | undefined, jobId: string): boolean {
  const pids = marked?.get(jobId);
  return pids !== undefined && pids.length === 0;
}

/** A record this store's reconciliation marked failed (see `interruptedError`). */
function interruptedByReconciliation(meta: Partial<JobRecord>): boolean {
  const details = meta.status === "failed" ? meta.error?.details : undefined;
  return typeof details === "object" && details !== null && (details as Record<string, unknown>).interrupted === true;
}

function interruptedError(): StructuredError {
  return {
    code: "INTERNAL_ERROR",
    message: "The job was interrupted: the orchestrator process that ran it ended before the job finished. Its logs and " +
      "worktree were kept; start it again or continue from it.",
    retryable: true, failure_scope: "job", safe_to_reroute: false,
    details: { interrupted: true, reason: "owner_process_gone" },
  };
}

/**
 * The identity of a reconcile lock that is proven stale, or undefined. The lock is read only as a bounded regular file (no link,
 * no FIFO, opened without following links and re-checked against the path). A lock naming its owner is stale only when that owner
 * ran on this host, is not this process, and is gone; its age is never consulted. Only a lock whose owner cannot be read at all
 * (left empty by a crash between creation and write) falls back to its age.
 */
async function staleLockIdentity(path: string, canonicalDir: string, probe: OrphanProbe): Promise<{ dev: number; ino: number } | undefined> {
  let opened: { handle: FileHandle; size: number };
  try {
    opened = await openRegularFile(path, canonicalDir);
  } catch {
    return undefined;
  }
  try {
    const info = await opened.handle.stat();
    if (opened.size > MAX_LOCK_BYTES) return undefined;
    const bytes = Buffer.alloc(opened.size);
    const { bytesRead } = await opened.handle.read(bytes, 0, bytes.length, 0);
    let owner: { pid?: unknown; host_id?: unknown } | undefined;
    try {
      const parsed = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as unknown;
      owner = typeof parsed === "object" && parsed !== null ? parsed as { pid?: unknown; host_id?: unknown } : undefined;
    } catch {
      owner = undefined;
    }
    const identity = { dev: info.dev, ino: info.ino };
    if (owner === undefined || !validPid(owner.pid) || typeof owner.host_id !== "string") {
      return Date.now() - info.mtimeMs > UNREADABLE_LOCK_STALE_MS ? identity : undefined;
    }
    const dead = owner.host_id === probe.hostId() && owner.pid !== process.pid && !probe.isProcessAlive(owner.pid);
    return dead ? identity : undefined;
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/** The single owner record inside a directory lock is named `owner-<token>.json`. */
const LOCK_OWNER_RECORD = /^owner-[0-9a-f-]{36}\.json$/;
/** Attempts to take a lock that is in the way (stale, or being released) before giving up as held. */
const MAX_LOCK_ACQUIRE_ATTEMPTS = 3;

/** What is at a lock path right now, as far as a contender may act on it. */
type LockState =
  | { kind: "absent" }
  | { kind: "held" }
  /** A directory lock without an owner record: being created never looks like this, so it is nobody's. */
  | { kind: "empty" }
  /** A directory lock whose only owner record `owner` names a dead owner. */
  | { kind: "stale_dir"; owner: string }
  /** A legacy regular-file lock whose owner is dead, with the file's identity. */
  | { kind: "stale_file"; dev: number; ino: number };

/** Reads the lock at `path` without changing it. Anything unexpected (a link, several records, an unreadable entry) is held. */
async function inspectLock(path: string, canonicalDir: string, probe: OrphanProbe): Promise<LockState> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    return isMissingPath(error) ? { kind: "absent" } : { kind: "held" };
  }
  if (info.isFile()) {
    const stale = await staleLockIdentity(path, canonicalDir, probe);
    return stale ? { kind: "stale_file", ...stale } : { kind: "held" };
  }
  if (!info.isDirectory()) return { kind: "held" };
  let names: string[];
  try {
    names = await readdir(path);
  } catch (error) {
    return isMissingPath(error) ? { kind: "absent" } : { kind: "held" };
  }
  if (names.length === 0) return { kind: "empty" };
  if (names.length !== 1 || !LOCK_OWNER_RECORD.test(names[0])) return { kind: "held" };
  const stale = await staleLockIdentity(join(path, names[0]), join(canonicalDir, basename(path)), probe);
  return stale ? { kind: "stale_dir", owner: names[0] } : { kind: "held" };
}

/**
 * Clears a lock judged stale, never a live one. A directory lock loses only the dead owner's own record (a live lock has another
 * record name, so it is never touched), and then the directory if it is empty (rmdir fails on a fresh lock moved in meanwhile).
 * A legacy file lock is unlinked only while it is still the file judged stale; unlink can never remove a directory lock.
 */
async function clearStaleLock(path: string, state: LockState): Promise<void> {
  if (state.kind === "stale_dir") {
    try {
      await unlink(join(path, state.owner));
    } catch {
      return; // Another contender cleared it first.
    }
    await rmdir(path).catch(() => undefined);
  } else if (state.kind === "empty") {
    await rmdir(path).catch(() => undefined);
  } else if (state.kind === "stale_file") {
    const current = await lstat(path).catch(() => undefined);
    if (current?.isFile() && current.dev === state.dev && current.ino === state.ino) await unlink(path).catch(() => undefined);
  }
}

/**
 * Takes the directory lock `path`: a private staging directory holding this owner's record is renamed onto `path`, so the lock
 * appears atomically and never without its owner. Returns the owner record's path, or undefined while a live holder has it.
 */
async function acquireDirectoryLock(path: string, canonicalDir: string, probe: OrphanProbe, token: string): Promise<string | undefined> {
  const record = `owner-${token}.json`;
  const staging = `${path}.${token}.tmp`;
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, record), JSON.stringify({ pid: process.pid, host_id: probe.hostId(), token, created_at: Date.now() }), {
      flag: "wx", mode: 0o600,
    });
    for (let attempt = 0; attempt < MAX_LOCK_ACQUIRE_ATTEMPTS; attempt++) {
      try {
        // Fails on a held directory lock (not empty) and on a legacy file lock (not a directory).
        await rename(staging, path);
        return join(path, record);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOTDIR" && code !== "EISDIR" && code !== "EPERM") return undefined;
      }
      const state = await inspectLock(path, canonicalDir, probe);
      if (state.kind === "held") return undefined;
      await clearStaleLock(path, state);
    }
    return undefined;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Runs `work` while holding the lock `path` in the canonical directory `canonicalDir`: a directory holding one owner record (this
 * process, its host and a random token); undefined (work not run) when another live holder has it. A held lock is only taken over
 * when it is proven stale (see `staleLockIdentity`: liveness of a named owner decides, never its age), and the takeover is
 * ownership-safe for any number of contenders: only the dead owner's own record is deleted, so a fresh lock that replaced the stale
 * one meanwhile is never removed (see `clearStaleLock`). A legacy regular-file lock is honoured the same way. The lock is released
 * only while this call's own record is still in it.
 */
export async function withOwnedLockFile<T>(
  path: string, canonicalDir: string, probe: OrphanProbe, work: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const owner = await acquireDirectoryLock(path, canonicalDir, probe, randomUUID()).catch(() => undefined);
  if (owner === undefined) return undefined;
  try {
    return await work();
  } finally {
    // Replaced or removed by someone else: nothing of ours is left to delete.
    if (await unlink(owner).then(() => true, () => false)) await rmdir(path).catch(() => undefined);
  }
}

/** Transient Windows rename errors when another handle (prune scan, antivirus) briefly holds the target file open. */
const WINDOWS_RENAME_RETRY_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_MAX_ATTEMPTS = 10;

export async function renameReplacing(from: string, to: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || code === undefined || !WINDOWS_RENAME_RETRY_CODES.has(code) || attempt >= WINDOWS_RENAME_MAX_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(10 * 2 ** attempt, 200)));
    }
  }
}

/** A name a job directory may have: a safe path segment that is not the reserved `plans` directory. */
function isJobDirName(name: string): boolean {
  return SAFE_JOB_DIR_NAME.test(name) && name !== PLANS_DIR_NAME;
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingPath(error)) return false;
    return true; // Unknown state: treat as present so nothing is deleted by mistake.
  }
}

export interface OpenRegularFileOptions {
  /**
   * Open flags; by default read-only plus `O_NOFOLLOW` and `O_NONBLOCK` where the platform has them. Tests pass flags
   * without `O_NOFOLLOW` to exercise the checks that keep links out on platforms (Windows) that lack it.
   */
  flags?: number;
}

function unsafeFile(message: string, code: "ELOOP" | "ENOTREG"): Error {
  return Object.assign(new Error(message), { code });
}

/** On POSIX the opened descriptor must be the very file `lstat` saw; Windows reports no stable inode, only the kind. */
function sameFileIdentity(a: Stats, b: Stats): boolean {
  return a.isFile() && b.isFile() && (process.platform === "win32" || (a.dev === b.dev && a.ino === b.ino));
}

/**
 * Opens a persisted artifact without following a symbolic link and without blocking on a FIFO. `O_NOFOLLOW` alone does
 * not exist everywhere, so the path itself must be a regular file (not a link), its directory must resolve to
 * `expectedParent` (a canonical path), and the opened descriptor must still be the file the path names. A link fails
 * with `ELOOP`, any other kind of entry with `ENOTREG`. The caller closes the handle.
 */
export async function openRegularFile(
  path: string, expectedParent: string, options: OpenRegularFileOptions = {},
): Promise<{ handle: FileHandle; size: number }> {
  const before = await lstat(path);
  if (before.isSymbolicLink()) throw unsafeFile(`Refusing a symbolic link: ${path}`, "ELOOP");
  if (!before.isFile()) throw unsafeFile(`Not a regular file: ${path}`, "ENOTREG");
  if (await realpath(dirname(path)) !== expectedParent) {
    throw unsafeFile(`Refusing a file whose directory resolves outside ${expectedParent}: ${path}`, "ELOOP");
  }
  const handle = await open(path, options.flags ?? SAFE_READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw unsafeFile(`Not a regular file: ${path}`, "ENOTREG");
    const after = await lstat(path);
    if (after.isSymbolicLink() || !sameFileIdentity(before, info) || !sameFileIdentity(after, info)) {
      throw unsafeFile(`File was replaced while it was opened: ${path}`, "ELOOP");
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Reads a whole regular file of at most `maxBytes`; a larger file, a link, a FIFO or any other kind of entry is refused. */
async function readBoundedFile(path: string, maxBytes: number, expectedParent: string): Promise<Buffer> {
  const { handle, size } = await openRegularFile(path, expectedParent);
  try {
    if (size > maxBytes) throw Object.assign(new Error(`File exceeds ${maxBytes} bytes: ${path}`), { code: "EFBIG" });
    const bytes = Buffer.allocUnsafe(size);
    let length = 0;
    while (length < size) {
      const { bytesRead } = await handle.read(bytes, length, size - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function readBoundedJson(path: string, maxBytes: number, expectedParent: string): Promise<unknown> {
  return JSON.parse((await readBoundedFile(path, maxBytes, expectedParent)).toString("utf8"));
}

/**
 * Reads `meta.json` only when it is a small regular file inside the job directory `dir`, whose canonical path is
 * `canonicalDir`; anything else counts as unreadable metadata.
 */
async function readMeta(dir: string, canonicalDir: string): Promise<Partial<JobRecord> | undefined> {
  try {
    const parsed = await readBoundedJson(join(dir, "meta.json"), MAX_META_BYTES, canonicalDir);
    return typeof parsed === "object" && parsed !== null ? (parsed as Partial<JobRecord>) : undefined;
  } catch {
    return undefined;
  }
}

async function readWorktreeRef(dir: string, canonicalDir: string): Promise<WorktreeRef | undefined> {
  try {
    const parsed = await readBoundedJson(join(dir, WORKTREE_REF_FILE), MAX_WORKTREE_REF_BYTES, canonicalDir) as Partial<WorktreeRef> | null;
    return parsed && typeof parsed.worktree_path === "string" && parsed.worktree_path
      ? { status: parsed.status as JobStatus, worktree_path: parsed.worktree_path } : undefined;
  } catch {
    return undefined;
  }
}

/** `changed_files` fitted to a byte budget; a final entry says how many paths were left out. */
function capChangedFiles(files: readonly string[]): string[] {
  let used = 0;
  const kept: string[] = [];
  for (const file of files) {
    const cost = Buffer.byteLength(file) + 4;
    if (used + cost > MAX_PERSISTED_FILES_BYTES) break;
    used += cost;
    kept.push(file);
  }
  return kept.length === files.length ? kept : [...kept, `[... ${files.length - kept.length} more file(s) omitted ...]`];
}

/**
 * What `meta.json` keeps of structured output that moved out of it: the short decision fields, and either
 * `structured_on_disk: true` (the full value is in `structured.json`) or `structured_omitted: true` (it was too large
 * to store at all).
 */
function structuredSummary(structured: unknown, onDisk: boolean): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  if (typeof structured === "object" && structured !== null && !Array.isArray(structured)) {
    for (const key of STRUCTURED_SUMMARY_KEYS) {
      const value = (structured as Record<string, unknown>)[key];
      if (typeof value === "string" && value.length <= MAX_SUMMARY_FIELD_CHARS) summary[key] = value;
    }
  }
  return onDisk ? { ...summary, structured_on_disk: true } : { ...summary, structured_omitted: true };
}

/**
 * M34: what `meta.json` keeps of a REVIEW_EXHAUSTED packet that did not fit it: the identity, the reason, the next step and where the
 * complete packet lives (`full_packet_path`, else the lineage store). Readers retrieve the rest from that file.
 */
function exhaustedPointer(packet: ReviewExhaustedDetails, fullPacketPath: string | undefined): ReviewExhaustedDetails {
  const openTotal = packet.open_blockers_total ?? (Array.isArray(packet.open_blockers) ? packet.open_blockers.length : 0);
  // A packet that already is a pointer keeps the store it names. Paths are whole or absent, never clipped.
  const ledgerFile = wholePath(packet.ledger_path) ?? wholePath((packet as { ledger_file?: unknown }).ledger_file);
  const fullPath = wholePath(fullPacketPath);
  return {
    code: "REVIEW_EXHAUSTED",
    lineage_id: typeof packet.lineage_id === "string" ? packet.lineage_id.slice(0, MAX_POINTER_FIELD_CHARS) : packet.lineage_id,
    reason: typeof packet.reason === "string" ? packet.reason.slice(0, MAX_POINTER_FIELD_CHARS) as typeof packet.reason : packet.reason,
    next_step: "ask_user",
    rounds_used: packet.rounds_used,
    base_rounds: packet.base_rounds,
    ceiling: packet.ceiling,
    last_fingerprint: typeof packet.last_fingerprint === "string" ? packet.last_fingerprint.slice(0, MAX_POINTER_FIELD_CHARS) : "unavailable",
    earned_round: { status: packet.earned_round?.status ?? "not_evaluated", ineligible_because: [] },
    blockers_per_round: [],
    closed_per_round: [],
    reviewers: [],
    ...(fullPath !== undefined ? { full_packet_path: fullPath } : {}),
    ledger_file: ledgerFile ?? REVIEW_EXHAUSTED_FILE,
    retrieval: fullPath !== undefined
      ? "The complete packet is in full_packet_path (review-exhausted.json in the job directory)."
      : "The complete packet is in the repository's review lineage store (orch_status of the lineage).",
    details_truncated: true,
    open_blockers: [],
    open_blockers_total: openTotal,
  } as ReviewExhaustedDetails;
}

/** A pointer path kept whole (any real path fits), or undefined: a clipped path points nowhere. */
function wholePath(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_POINTER_PATH_CHARS ? value : undefined;
}

/** Result fields the runner adds (see `LineageJobResult` in the runner) that every compaction tier must keep. */
interface DeltaMarkers { fingerprint_surface?: unknown; diff_unavailable?: unknown; touched_paths_incomplete?: unknown }

/**
 * M19 + M21: the incomplete-delta markers of a result, bounded and never dropped: `fingerprint_surface` (a recorded fingerprint
 * surface, so a missing sidecar reads as `whole_tree` after a restart), `diff_unavailable` and `touched_paths_incomplete`. An
 * over-long or unrecognized `fingerprint_surface` becomes `whole_tree`, an unreadable `diff_unavailable` becomes `unknown`.
 */
function deltaMarkers(result: JobResult): DeltaMarkers {
  const { fingerprint_surface: surface, diff_unavailable: diff, touched_paths_incomplete: incomplete } = result as JobResult & DeltaMarkers;
  return {
    ...(surface !== undefined ? { fingerprint_surface: boundedSurface(surface) } : {}),
    ...(diff !== undefined ? { diff_unavailable: typeof diff === "string" ? cutUtf8(diff, MAX_POINTER_FIELD_CHARS).text : "unknown" } : {}),
    ...(incomplete === true ? { touched_paths_incomplete: true } : {}),
  };
}

function boundedSurface(surface: unknown): unknown {
  if (typeof surface === "string") return surface.length <= MAX_POINTER_FIELD_CHARS ? surface : "whole_tree";
  if (typeof surface === "object" && surface !== null && typeof (surface as { scheme?: unknown }).scheme === "string") {
    const { scheme, reason } = surface as { scheme: string; reason?: unknown };
    return {
      scheme: scheme.length <= MAX_POINTER_FIELD_CHARS ? scheme : "whole_tree",
      ...(typeof reason === "string" ? { reason: cutUtf8(reason, MAX_POINTER_FIELD_CHARS).text } : {}),
    };
  }
  return "whole_tree";
}

/** The inline part of structured output a compacted `meta.json` keeps: an offload summary as is, else its decision summary. */
function compactStructured(structured: unknown): unknown {
  if (typeof structured === "object" && structured !== null && !Array.isArray(structured) &&
    ((structured as { structured_on_disk?: unknown }).structured_on_disk === true ||
      (structured as { structured_omitted?: unknown }).structured_omitted === true)) {
    return structuredSummary(structured, (structured as { structured_on_disk?: unknown }).structured_on_disk === true);
  }
  return Buffer.byteLength(JSON.stringify(structured) ?? "") <= MAX_INLINE_STRUCTURED_BYTES ? structured : structuredSummary(structured, false);
}

/**
 * An error with every field bounded: strings cut to `maxBytes`, nested values kept only when they serialize within it, and `details`
 * dropped except a REVIEW_EXHAUSTED packet, which becomes its pointer (M34: `raw_error` is never copied unbounded).
 */
function boundedError(error: StructuredError, maxBytes: number): StructuredError {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    if (key === "details" || value === undefined) continue;
    if (typeof value === "string") kept[key] = cutUtf8(value, maxBytes).text;
    else if (typeof value !== "object" || value === null) kept[key] = value;
    else if (Buffer.byteLength(JSON.stringify(value) ?? "") <= maxBytes) kept[key] = value;
  }
  const details = error.details as ReviewExhaustedDetails | undefined;
  if (error.code === "REVIEW_EXHAUSTED" && typeof details === "object" && details !== null) {
    kept.details = exhaustedPointer(details, details.full_packet_path);
  }
  return kept as unknown as StructuredError;
}

/** `paths` cut to `maxBytes` in all; `cut` says whether any entry was left out. */
function boundedPaths(paths: readonly string[], maxBytes: number): { paths: string[]; cut: boolean } {
  let used = 0;
  const kept: string[] = [];
  for (const path of paths) {
    const cost = Buffer.byteLength(JSON.stringify(path)) + 1;
    if (used + cost > maxBytes) return { paths: kept, cut: true };
    used += cost;
    kept.push(path);
  }
  return { paths: kept, cut: false };
}

/** The first `maxBytes` bytes of `text` (UTF-8 safe), and whether anything was cut. */
function cutUtf8(text: string, maxBytes: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return { text, cut: false };
  return { text: bytes.subarray(0, utf8PrefixLength(bytes, maxBytes)).toString("utf8"), cut: true };
}

/**
 * M34 step 3: the record with `result.summary` and `result.diff_excerpt` cut by (at least) `excessBytes` plus a margin for JSON
 * escaping, `truncated` set, and the verbose, recoverable fields dropped (contract errors, repair call, access denials, remediation).
 */
function trimmedMetaRecord(record: JobRecord, excessBytes: number): JobRecord {
  const result = record.result;
  if (!result) return record;
  const {
    contract_errors: _errors, contract_repair: _repair, access_denials: _denials, remediation: _remediation, ...kept
  } = result;
  // Each raw byte cut shrinks the serialized string by at least one byte (escaping only ever adds), so cutting the excess plus a
  // margin (the notice, the dropped indentation's absence) is enough in one pass. The diff excerpt goes first.
  let budget = Math.max(0, excessBytes) + TRIM_MARGIN_BYTES;
  const diff = cutUtf8(kept.diff_excerpt ?? "", Math.max(0, Buffer.byteLength(kept.diff_excerpt ?? "") - budget));
  budget = Math.max(0, budget - (Buffer.byteLength(kept.diff_excerpt ?? "") - Buffer.byteLength(diff.text)));
  const summary = cutUtf8(kept.summary ?? "", Math.max(0, Buffer.byteLength(kept.summary ?? "") - budget));
  const trimmed: JobResult = {
    ...kept,
    summary: summary.cut ? `${summary.text}${TRIMMED_NOTICE}` : summary.text,
    ...(kept.diff_excerpt !== undefined ? { diff_excerpt: diff.cut ? `${diff.text}${TRIMMED_NOTICE}` : diff.text } : {}),
    truncated: kept.truncated || summary.cut || diff.cut,
  };
  return { ...record, warnings: (record.warnings ?? []).slice(0, MAX_TRIMMED_WARNINGS).map((warning) => cutUtf8(warning, MAX_SKELETON_FIELD_BYTES).text),
    result: trimmed,
  };
}

/**
 * M34 step 4: the identity, status, route and decision of a job only, every string field bounded, for a record whose other fields
 * alone outgrow the ceiling. The full output stays in the job's log and summary files.
 */
function skeletonMetaRecord(record: JobRecord): Partial<JobRecord> {
  return compactMetaRecord(record, MAX_SKELETON_FIELD_BYTES, true);
}

/**
 * The skeleton (`detailed`, fields cut to `fieldBytes`) or the minimal tier: identity, status, route and decision, every
 * variable-length field bounded. Both keep what decides a later run: the structured decision stub, the exact REVIEW_EXHAUSTED
 * pointer and the incomplete-delta markers (M19, M21, M34). The skeleton also keeps a bounded scope, label and touched paths.
 */
function compactMetaRecord(record: JobRecord, fieldBytes: number, detailed: boolean): Partial<JobRecord> {
  const short = (value: string | undefined): string | undefined => value === undefined ? undefined : cutUtf8(value, fieldBytes).text;
  const result = record.result;
  const vendor = (record as JobRecord & { resolved_vendor?: unknown }).resolved_vendor;
  const touched = detailed && result?.touched_paths !== undefined ? boundedPaths(result.touched_paths, MAX_SKELETON_TOUCHED_BYTES) : undefined;
  // Touched paths the minimal tier (or the skeleton's bound) leaves out make the recorded list incomplete.
  const touchedCut = result?.touched_paths !== undefined && result.touched_paths.length > 0 && (touched === undefined || touched.cut);
  return {
    job_id: record.job_id, version: record.version, status: record.status, harness: short(record.harness)!, driver: record.driver,
    model: short(record.model)!, cli_model: short(record.cli_model)!, effort: short(record.effort)!, mode: record.mode,
    isolation: record.isolation, security_guarantee: record.security_guarantee, cwd: short(record.cwd)!,
    effective_cwd: short(record.effective_cwd)!, created_at: record.created_at, log_path: short(record.log_path)!,
    warnings: ["meta.json was reduced to its identity and decision to stay under its size bound; see the job's log files."],
    ...(record.role !== undefined ? { role: short(record.role) } : {}),
    ...(record.plan_id !== undefined ? { plan_id: short(record.plan_id) } : {}),
    ...(typeof record.plan_governed === "boolean" ? { plan_governed: record.plan_governed } : {}),
    ...(record.subtask_id !== undefined ? { subtask_id: short(record.subtask_id) } : {}),
    ...(record.context_id !== undefined ? { context_id: short(record.context_id) } : {}),
    ...(detailed && record.label !== undefined ? { label: cutUtf8(record.label, MAX_POINTER_FIELD_CHARS).text } : {}),
    ...(detailed && record.scope !== undefined ? {
      scope: record.scope.slice(0, MAX_SKELETON_SCOPE_ENTRIES).map((entry) => cutUtf8(entry, MAX_POINTER_FIELD_CHARS).text),
    } : {}),
    ...(typeof vendor === "string" ? { resolved_vendor: cutUtf8(vendor, MAX_POINTER_FIELD_CHARS).text } : {}),
    ...(record.started_at !== undefined ? { started_at: record.started_at } : {}),
    ...(record.finished_at !== undefined ? { finished_at: record.finished_at } : {}),
    ...(record.contract_kind !== undefined ? { contract_kind: record.contract_kind } : {}),
    ...(record.lineage_id !== undefined ? { lineage_id: short(record.lineage_id) } : {}),
    ...(record.lineage_generation !== undefined ? { lineage_generation: record.lineage_generation } : {}),
    ...(record.lineage_settlement !== undefined ? { lineage_settlement: record.lineage_settlement } : {}),
    ...(record.error ? { error: boundedError(record.error, fieldBytes) } : {}),
    ...(result ? {
      result: {
        summary: detailed ? cutUtf8(result.summary ?? "", fieldBytes).text : "", truncated: true,
        total_output_bytes: result.total_output_bytes, exit_code: result.exit_code, duration_ms: result.duration_ms,
        ...(result.structured !== undefined ? { structured: detailed ? compactStructured(result.structured) : structuredSummary(
          result.structured, (result.structured as { structured_on_disk?: unknown } | null)?.structured_on_disk === true,
        ) } : {}),
        ...(result.contract !== undefined ? { contract: result.contract } : {}),
        ...(result.review_exhausted !== undefined ? { review_exhausted: exhaustedPointer(result.review_exhausted, result.review_exhausted.full_packet_path) } : {}),
        ...(touched !== undefined ? { touched_paths: touched.paths } : {}),
        ...deltaMarkers(result),
        ...(touchedCut ? { touched_paths_incomplete: true } : {}),
      } as JobResult,
    } : {}),
  };
}

/**
 * M34 hard guard: the serialized `meta.json` of `record` (the skeleton), always under `META_SAFE_CEILING_BYTES` and so always
 * readable (`MAX_META_BYTES`). When escaping grew the skeleton past it, the minimal tier (every free-text field cut to
 * `MAX_MINIMAL_FIELD_BYTES`, no summary, scope or touched paths) is used, and past that only the protected core: the identity, the
 * structured decision stub, the REVIEW_EXHAUSTED pointer and the delta markers, each bounded by construction.
 */
function fittedMetaContent(record: JobRecord): string {
  for (const candidate of [skeletonMetaRecord(record), compactMetaRecord(record, MAX_MINIMAL_FIELD_BYTES, false)]) {
    const content = JSON.stringify(candidate) + "\n";
    if (Buffer.byteLength(content) <= META_SAFE_CEILING_BYTES) return content;
  }
  return JSON.stringify(protectedMetaCore(record)) + "\n";
}

/** The last tier: nothing but what a later run decides on, each field bounded so the whole is far below the ceiling. */
function protectedMetaCore(record: JobRecord): Partial<JobRecord> {
  const minimal = compactMetaRecord(record, MAX_MINIMAL_FIELD_BYTES, false);
  const result = minimal.result;
  return {
    job_id: cutUtf8(record.job_id, MAX_MINIMAL_FIELD_BYTES).text, version: record.version, status: record.status,
    warnings: minimal.warnings,
    ...(record.error ? { error: { code: record.error.code, message: "", retryable: record.error.retryable } } : {}),
    ...(result ? {
      result: {
        summary: "", truncated: true, total_output_bytes: result.total_output_bytes, exit_code: result.exit_code, duration_ms: result.duration_ms,
        ...(result.structured !== undefined ? { structured: result.structured } : {}),
        ...(result.contract !== undefined ? { contract: result.contract } : {}),
        ...(result.review_exhausted !== undefined ? { review_exhausted: result.review_exhausted } : {}),
        ...deltaMarkers(result),
        ...((result as JobResult & DeltaMarkers).touched_paths_incomplete === true ? { touched_paths_incomplete: true } : {}),
      } as JobResult,
    } : {}),
  };
}

function isOffloadedSummary(structured: unknown): boolean {
  return typeof structured === "object" && structured !== null &&
    (structured as { structured_on_disk?: unknown }).structured_on_disk === true;
}

/** When a stored job started: its `created_at`, else the directory mtime. */
function storedJobTime(job: StoredJob): number {
  const created = Date.parse(typeof job.meta.created_at === "string" ? job.meta.created_at : "");
  return Number.isFinite(created) ? created : job.mtimeMs;
}

/** Newest first by start time, then by modification time, then by ID, so equal inputs always list the same way. */
function compareStoredJobs(left: StoredJob, right: StoredJob): number {
  return storedJobTime(right) - storedJobTime(left) || right.mtimeMs - left.mtimeMs ||
    (left.job_id < right.job_id ? -1 : left.job_id > right.job_id ? 1 : 0);
}

/** Inserts `job` into the sorted `jobs`, keeping at most `max` entries. */
function insertNewest(jobs: StoredJob[], job: StoredJob, max: number): void {
  let low = 0;
  let high = jobs.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareStoredJobs(jobs[middle], job) <= 0) low = middle + 1;
    else high = middle;
  }
  if (low >= max) return;
  jobs.splice(low, 0, job);
  if (jobs.length > max) jobs.pop();
}

/** Measures a run directory without following symbolic links, to a bounded depth. */
async function measureDirectory(dir: string, initialMtimeMs: number, signal?: AbortSignal): Promise<DirectoryUsage> {
  const usage: DirectoryUsage = { bytes: 0, latestMtimeMs: initialMtimeMs };
  async function visit(path: string, depth: number): Promise<void> {
    let names: string[];
    try {
      names = await readdir(path);
    } catch {
      return; // The directory vanished or is unreadable; it does not count.
    }
    for (const name of names) {
      if (signal?.aborted) return;
      try {
        const info = await lstat(join(path, name));
        if (info.isFile()) {
          usage.bytes += info.size;
          usage.latestMtimeMs = Math.max(usage.latestMtimeMs, info.mtimeMs);
        } else if (info.isDirectory() && depth < MAX_SCAN_DEPTH) {
          usage.latestMtimeMs = Math.max(usage.latestMtimeMs, info.mtimeMs);
          await visit(join(path, name), depth + 1);
        }
      } catch {
        // The entry vanished or is unreadable; it does not count.
      }
    }
  }
  await visit(dir, 1);
  return usage;
}

/** Total log caps at or above this reserve the full `MAX_STDERR_RESERVE_BYTES` for stderr. */
const FULL_STDERR_RESERVE_CAP_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_RESERVE_BYTES = 1024 * 1024;
/** Below this total cap nothing is reserved: the cap is too small to split usefully (tiny test caps keep their old behaviour). */
const MIN_STDERR_RESERVE_CAP_BYTES = 4 * 1024;

/** Bytes of a job's total log cap that only stderr (the terminal diagnostics) may use: 1 MiB from a 2 MiB cap, half below it. */
export function stderrReserveBytes(maxBytes: number): number {
  if (maxBytes < MIN_STDERR_RESERVE_CAP_BYTES) return 0;
  return maxBytes >= FULL_STDERR_RESERVE_CAP_BYTES ? MAX_STDERR_RESERVE_BYTES : Math.floor(maxBytes / 2);
}

export type LogStream = "stdout" | "stderr";

/**
 * The byte cap one job's stdout and stderr logs share. A dedicated slice (`stderrReserve`) is kept for stderr, so a verbose
 * stdout can never use up the space the CLI's diagnostics need; stderr may also use whatever stdout left unused.
 */
export class LogBudget {
  readonly maxBytes: number;
  readonly stderrReserve: number;
  remainingBytes: number;
  private stdoutUsed = 0;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    this.stderrReserve = stderrReserveBytes(this.maxBytes);
    this.remainingBytes = this.maxBytes;
  }

  /** Bytes `stream` may still write. */
  available(stream: LogStream): number {
    if (stream === "stderr") return this.remainingBytes;
    return Math.max(0, Math.min(this.remainingBytes, this.maxBytes - this.stderrReserve - this.stdoutUsed));
  }

  /** Records `bytes` written by `stream`. */
  consume(stream: LogStream, bytes: number): void {
    this.remainingBytes -= bytes;
    if (stream === "stdout") this.stdoutUsed += bytes;
  }
}

export class BoundedLogWriter {
  truncated = false;

  constructor(private readonly file: FileHandle, private readonly budget: LogBudget, private readonly stream: LogStream = "stdout") {}

  async append(chunk: Buffer): Promise<void> {
    if (this.truncated || chunk.length === 0) return;
    const keep = utf8PrefixLength(chunk, this.budget.available(this.stream));
    this.budget.consume(this.stream, keep);
    if (keep > 0) await this.file.writeFile(chunk.subarray(0, keep));
    if (keep < chunk.length) await this.markTruncated();
  }

  async markTruncated(): Promise<void> {
    if (this.truncated) return;
    this.truncated = true;
    await this.file.writeFile(`\n[... log truncated at ${this.budget.maxBytes} bytes ...]\n`);
  }

  async close(): Promise<void> {
    await this.file.close();
  }
}

function cappedInteger(value: number, max: number): number {
  return Number.isNaN(value) ? 0 : Math.min(max, Math.max(0, Math.floor(value)));
}

/** Bytes of the UTF-8 sequence that starts `bytes[0]`, never more than `bytes.length`. */
function firstCharLength(bytes: Buffer): number {
  let length = 1;
  while (length < bytes.length && length < MAX_UTF8_CHAR_BYTES && (bytes[length] & 0xc0) === 0x80) length++;
  return length;
}

/**
 * One page of a log. Both ends of the page sit on character boundaries, so a multi-byte character is never split
 * between two cursors: a start offset inside a character moves forward to the next boundary, and a limit smaller than
 * the next character returns that whole character (the cursor still advances).
 */
function logChunk(
  jobId: string, part: LogPart, bytes: Buffer, offset: number, limit: number, total: number,
): LogChunk {
  let skipped = 0;
  if (offset > 0) {
    while (skipped < bytes.length && skipped < MAX_UTF8_CHAR_BYTES - 1 && (bytes[skipped] & 0xc0) === 0x80) skipped++;
  }
  const page = bytes.subarray(skipped);
  const start = offset + skipped;
  const end = utf8PrefixLength(page, limit) || (page.length > 0 && limit > 0 ? firstCharLength(page) : 0);
  const next = start + end;
  return {
    job_id: jobId,
    part,
    text: page.subarray(0, end).toString("utf8"),
    offset_bytes: start,
    next_offset_bytes: next,
    total_bytes: total,
    eof: next >= total,
  };
}

export class JobStore {
  private readonly runsDir: string;

  constructor(runsDir = getRunsDir()) {
    this.runsDir = resolve(runsDir);
  }

  getJobDir(jobId: string): string {
    if (!isJobDirName(jobId)) throw new Error("Invalid job ID.");
    return join(this.runsDir, jobId);
  }

  /** Where plan ledger files live: inside `runs/`, but never treated as a job directory (see `pruneOldRuns`). */
  getPlansDir(): string {
    return join(this.runsDir, PLANS_DIR_NAME);
  }

  async initialize(jobId: string): Promise<void> {
    await mkdir(this.runsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.getJobDir(jobId), { mode: 0o700 });
  }

  async openLog(jobId: string, part: "stdout" | "stderr", budget: LogBudget): Promise<BoundedLogWriter> {
    return new BoundedLogWriter(await open(join(this.getJobDir(jobId), LOG_FILES[part]), "wx", 0o600), budget, part);
  }

  /** Canonical path of `runs/`; throws (ENOENT) while it does not exist. */
  private async canonicalRunsDir(): Promise<string> {
    return realpath(this.runsDir);
  }

  /** Canonical path a job directory must resolve to: a job directory that is a link elsewhere is refused. */
  private async canonicalJobDir(jobId: string): Promise<string> {
    return join(await this.canonicalRunsDir(), jobId);
  }

  /**
   * Writes `meta.json` (with `changed_files` capped) and, once the job has a worktree, the tiny `worktree-ref.json`
   * first, so even a `meta.json` that later grows unreadable can never make the run of a live worktree prunable.
   * Structured output over `MAX_INLINE_STRUCTURED_BYTES`, or any structured output in a `meta.json` that would exceed
   * `MAX_META_BYTES`, is written to `structured.json` first and only summarized in `meta.json`; for a job whose lineage
   * settlement is `incomplete` it is only summarized (`structured.json` is never written). `job` is not modified.
   */
  async persistJobMeta(job: JobRecord): Promise<void> {
    const files = job.worktree?.changed_files;
    let persisted: JobRecord = job.worktree && files
      ? { ...job, worktree: { ...job.worktree, changed_files: capChangedFiles(files) } } : job;
    if (job.worktree?.path) {
      const ref: WorktreeRef = { status: job.status, worktree_path: job.worktree.path };
      await this.atomicWrite(job.job_id, WORKTREE_REF_FILE, JSON.stringify(ref) + "\n");
    }
    let content = JSON.stringify(persisted, null, 2) + "\n";
    const result = job.result;
    const structured = result?.structured;
    // M34: every step is measured against the FINAL serialized size, under a ceiling below the read bound `MAX_META_BYTES`.
    // 1. Structured output moves to `structured.json`. Codex F9: never for an unsettled lineage, whose verdict may still be vetoed;
    // `meta.json` then keeps only the summary (`structured_omitted`), so no stale verdict is ever left on disk.
    if (result && structured !== undefined && (Buffer.byteLength(content) > META_SAFE_CEILING_BYTES ||
      Buffer.byteLength(JSON.stringify(structured) ?? "") > MAX_INLINE_STRUCTURED_BYTES)) {
      const onDisk = job.lineage_settlement === "incomplete" ? false : await this.offloadStructured(job.job_id, structured);
      persisted = { ...persisted, result: { ...persisted.result!, structured: structuredSummary(structured, onDisk) } };
      content = JSON.stringify(persisted, null, 2) + "\n";
    }
    // 2. The REVIEW_EXHAUSTED packet is saved whole beside `meta.json`, which keeps a pointer to it. A packet that already names its
    // saved full copy (a cut packet) is never written over that copy: the pointer keeps the existing path.
    const exhausted = persisted.result?.review_exhausted;
    if (Buffer.byteLength(content) > META_SAFE_CEILING_BYTES && exhausted !== undefined) {
      const fullPacketPath = exhausted.full_packet_path ??
        await this.saveReviewExhaustedPacket(job.job_id, exhausted).catch(() => undefined);
      persisted = { ...persisted, result: { ...persisted.result!, review_exhausted: exhaustedPointer(exhausted, fullPacketPath) } };
      content = JSON.stringify(persisted, null, 2) + "\n";
    }
    // 3. The summary and the diff excerpt are cut (`truncated` is set), verbose fields dropped, and the JSON written compact.
    if (Buffer.byteLength(content) > META_SAFE_CEILING_BYTES) {
      persisted = trimmedMetaRecord(persisted, Buffer.byteLength(JSON.stringify(persisted)) - META_SAFE_CEILING_BYTES);
      content = JSON.stringify(persisted) + "\n";
    }
    // 4. Last resort: only the identity, status and decision survive (every field bounded, re-measured after serialization, with
    // smaller tiers behind it), so the file stays readable whatever grew.
    if (Buffer.byteLength(content) > META_SAFE_CEILING_BYTES) content = fittedMetaContent(persisted);
    await this.atomicWrite(job.job_id, "meta.json", content);
  }

  /** Writes `structured.json`; false when the value is over `MAX_STRUCTURED_BYTES` and cannot be stored at all. */
  private async offloadStructured(jobId: string, structured: unknown): Promise<boolean> {
    try {
      await this.saveStructured(jobId, structured);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EFBIG") return false;
      throw error;
    }
  }

  /**
   * Stores a job's full structured contract output in `structured.json` (mode 0600). Throws `EFBIG` when it serializes to
   * more than `MAX_STRUCTURED_BYTES`.
   */
  async saveStructured(jobId: string, structured: unknown): Promise<void> {
    const serialized = JSON.stringify(structured);
    if (serialized === undefined) throw new TypeError(`Structured output of job ${jobId} is not JSON-serializable.`);
    const content = serialized + "\n";
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_STRUCTURED_BYTES) {
      throw Object.assign(
        new Error(`Structured output of job ${jobId} is ${bytes} bytes, over the ${MAX_STRUCTURED_BYTES}-byte limit.`),
        { code: "EFBIG" },
      );
    }
    await this.atomicWrite(jobId, STRUCTURED_FILE, content);
  }

  /** Reads `structured.json`; an invalid ID, a missing, oversized, linked or malformed file yields undefined. */
  async readStructured(jobId: string): Promise<unknown | undefined> {
    if (!isJobDirName(jobId)) return undefined;
    try {
      return await readBoundedJson(join(this.getJobDir(jobId), STRUCTURED_FILE), MAX_STRUCTURED_BYTES, await this.canonicalJobDir(jobId));
    } catch {
      return undefined;
    }
  }

  /**
   * Reads a stored job's `meta.json`; an invalid ID, a missing job, or unreadable or oversized metadata yields undefined.
   * Structured output that `persistJobMeta` moved to `structured.json` is put back; if that file is unreadable, the
   * inline summary (decision fields plus `structured_on_disk: true`) stays in its place.
   */
  async readStoredJobMeta(jobId: string): Promise<Partial<JobRecord> | undefined> {
    if (!isJobDirName(jobId)) return undefined;
    let canonicalDir: string;
    try {
      canonicalDir = await this.canonicalJobDir(jobId);
    } catch {
      return undefined;
    }
    const meta = await readMeta(join(this.runsDir, jobId), canonicalDir);
    if (meta?.result && isOffloadedSummary(meta.result.structured)) {
      const structured = await this.readStructured(jobId);
      if (structured !== undefined) meta.result = { ...meta.result, structured };
    }
    return meta;
  }

  /**
   * The newest stored jobs by `created_at` (directory mtime when it is missing), newest first. Metadata is read for at
   * most `MAX_LIST_SCAN` directories, the most recently modified ones, and ordered before the limit applies, so a
   * smaller limit always returns a prefix of a larger one. Only real job directories with readable metadata are
   * returned; the reserved `plans` directory, links and other entries are skipped. `limit` is clamped to 1..1000
   * (default 50). Offloaded structured output stays summarized here (see `readStoredJobMeta`).
   */
  async listStoredJobs(limit = DEFAULT_LIST_LIMIT): Promise<StoredJob[]> {
    return (await this.listStoredJobsWithMeta({ limit })).jobs;
  }

  /**
   * `listStoredJobs`, plus whether the directory scan hit its cap: `scan_truncated` is true when more than `MAX_LIST_SCAN` job
   * directories exist, so older ones were never read. It is decided before metadata is filtered and before `limit` applies, so a
   * caller that got fewer than `limit` readable records can still tell that the history is incomplete.
   */
  async listStoredJobsWithMeta(options: { limit?: number } = {}): Promise<{ jobs: StoredJob[]; scan_truncated: boolean }> {
    const max = Math.max(1, cappedInteger(options.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT));
    let entries: Dirent[];
    let canonicalRuns: string;
    try {
      entries = await readdir(this.runsDir, { withFileTypes: true });
      canonicalRuns = await this.canonicalRunsDir();
    } catch (error) {
      if (isMissingPath(error)) return { jobs: [], scan_truncated: false };
      throw error;
    }
    const dated: Array<{ job_id: string; dir: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isJobDirName(entry.name)) continue;
      const dir = join(this.runsDir, entry.name);
      try {
        dated.push({ job_id: entry.name, dir, mtimeMs: (await lstat(dir)).mtimeMs });
      } catch {
        // The directory vanished or is unreadable; it is not listed.
      }
    }
    dated.sort((left, right) => right.mtimeMs - left.mtimeMs || (left.job_id < right.job_id ? -1 : 1));
    const jobs: StoredJob[] = [];
    for (const candidate of dated.slice(0, MAX_LIST_SCAN)) {
      const meta = await readMeta(candidate.dir, join(canonicalRuns, candidate.job_id));
      if (meta) insertNewest(jobs, { ...candidate, meta }, max);
    }
    return { jobs, scan_truncated: dated.length > MAX_LIST_SCAN };
  }

  async saveResult(jobId: string, text: string): Promise<void> {
    await this.atomicWrite(jobId, LOG_FILES.summary, text);
  }

  async saveDiff(jobId: string, diff: string): Promise<void> {
    await this.atomicWrite(jobId, LOG_FILES.diff, diff);
  }

  /**
   * Saves the complete REVIEW_EXHAUSTED packet of a job next to its `meta.json` (whose own copy is bounded), and returns the file's
   * path. Refuses an invalid job ID.
   */
  async saveReviewExhaustedPacket(jobId: string, packet: unknown): Promise<string> {
    if (!isJobDirName(jobId)) throw new Error("Invalid job ID.");
    await this.atomicWrite(jobId, REVIEW_EXHAUSTED_FILE, JSON.stringify(packet) + "\n");
    return join(this.getJobDir(jobId), REVIEW_EXHAUSTED_FILE);
  }

  async saveCheckpoint(jobId: string, data: ProgressCheckpoint): Promise<void> {
    await this.atomicWrite(jobId, LOG_FILES.checkpoint, JSON.stringify(data, null, 2) + "\n");
  }

  /** Reads the saved checkpoint; a missing, oversized, or malformed file yields undefined. */
  async readCheckpoint(jobId: string): Promise<ProgressCheckpoint | undefined> {
    try {
      const parsed = await readBoundedJson(
        join(this.getJobDir(jobId), LOG_FILES.checkpoint), MAX_META_BYTES, await this.canonicalJobDir(jobId),
      );
      if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as ProgressCheckpoint).tool_trail)) return undefined;
      return parsed as ProgressCheckpoint;
    } catch {
      return undefined;
    }
  }

  async readLogChunk(jobId: string, part: LogPart, offsetBytes = 0, limitBytes = MAX_READ_BYTES): Promise<LogChunk> {
    const dir = this.getJobDir(jobId);
    const offset = cappedInteger(offsetBytes, Number.MAX_SAFE_INTEGER);
    const limit = cappedInteger(limitBytes, MAX_READ_BYTES);
    try {
      const canonicalDir = await this.canonicalJobDir(jobId);
      if (part === "files") {
        const job = await readBoundedJson(join(dir, "meta.json"), MAX_META_BYTES, canonicalDir) as Partial<JobRecord>;
        const bytes = Buffer.from((job.worktree?.changed_files ?? []).join("\n"));
        const start = Math.min(offset, bytes.length);
        return logChunk(jobId, part, bytes.subarray(start, start + limit + MAX_UTF8_CHAR_BYTES), start, limit, bytes.length);
      }

      const { handle: file, size } = await openRegularFile(join(dir, LOG_FILES[part]), canonicalDir);
      try {
        const start = Math.min(offset, size);
        const bytes = Buffer.allocUnsafe(Math.min(size - start, limit + MAX_UTF8_CHAR_BYTES));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
        return logChunk(jobId, part, bytes.subarray(0, bytesRead), start, limit, size);
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return logChunk(jobId, part, Buffer.alloc(0), 0, limit, 0);
    }
  }

  /**
   * Removes old finished job directories from runs/. Skips jobs owned by this process, every run whose record says `queued` or
   * `running` however old it is (only orphan reconciliation may prove such a run over, by rewriting it as failed first), runs
   * with an unknown or missing status whose files changed recently (possibly owned by another process), directories with
   * unreadable metadata that changed recently, and any job whose worktree still exists on disk. Skipped directories still count
   * toward the size cap.
   * Never throws for one bad entry.
   */
  async pruneOldRuns(options: PruneRunsOptions): Promise<PruneRunsResult> {
    const { retentionDays, maxTotalBytes, activeJobIds, signal } = options;
    const none: PruneRunsResult = { removed: 0, freedBytes: 0 };
    if (retentionDays <= 0 && maxTotalBytes <= 0) return none;
    const now = options.now ?? Date.now();

    let entries: Dirent[];
    let canonicalRuns: string;
    try {
      entries = await readdir(this.runsDir, { withFileTypes: true });
      canonicalRuns = await this.canonicalRunsDir();
    } catch (error) {
      if (isMissingPath(error)) return none;
      throw error;
    }

    const candidates: PruneCandidate[] = [];
    let protectedBytes = 0;
    for (const entry of entries) {
      if (signal?.aborted) return none;
      if (!entry.isDirectory() || !isJobDirName(entry.name)) continue;
      const dir = join(this.runsDir, entry.name);
      try {
        const dirInfo = await lstat(dir);
        const usage = await measureDirectory(dir, dirInfo.mtimeMs, signal);
        if (signal?.aborted) return none;
        if (activeJobIds?.has(entry.name)) {
          protectedBytes += usage.bytes;
          continue;
        }
        const canonicalDir = join(canonicalRuns, entry.name);
        const [meta, ref] = await Promise.all([readMeta(dir, canonicalDir), readWorktreeRef(dir, canonicalDir)]);
        // Only an explicit terminal status proves the run is over; missing metadata or an unknown status may belong to
        // a live job in another process. The sidecar still answers when `meta.json` is oversized or unreadable.
        const status = meta?.status ?? ref?.status;
        const worktreePath = meta?.worktree?.path ?? ref?.worktree_path;
        const maybeLive = !TERMINAL_STATUSES.has(status);
        const keep = ACTIVE_STATUSES.has(status) || (maybeLive && now - usage.latestMtimeMs < LIVE_JOB_GRACE_MS) ||
          (worktreePath !== undefined && await pathExists(worktreePath)) ||
          // Keep failed jobs whose plan-ledger reconciliation follow-up has not yet converged (M18).
          await pathExists(join(dir, RECONCILE_PENDING_FILE)) ||
          // A worktree reference with unreadable metadata is never pruned on a guess: the run may still be live.
          (meta === undefined && ref !== undefined && !TERMINAL_STATUSES.has(ref.status));
        if (keep) {
          protectedBytes += usage.bytes;
          continue;
        }
        const timestamp = Date.parse(meta?.finished_at ?? meta?.created_at ?? "") || usage.latestMtimeMs;
        candidates.push({ dir, bytes: usage.bytes, timestamp });
      } catch {
        // An unreadable entry is left alone.
      }
    }

    let removed = 0;
    let freedBytes = 0;
    const remove = async (candidate: PruneCandidate): Promise<boolean> => {
      if (signal?.aborted) return false;
      try {
        await rm(candidate.dir, { recursive: true, force: true });
        removed++;
        freedBytes += candidate.bytes;
        return true;
      } catch {
        return false; // One failed removal must not abort pruning.
      }
    };

    let remaining = candidates;
    if (retentionDays > 0) {
      const cutoffMs = retentionDays * DAY_MS;
      const kept: PruneCandidate[] = [];
      for (const candidate of remaining) {
        if (now - candidate.timestamp > cutoffMs && await remove(candidate)) continue;
        kept.push(candidate);
      }
      remaining = kept;
    }
    if (maxTotalBytes > 0) {
      let total = protectedBytes + remaining.reduce((sum, candidate) => sum + candidate.bytes, 0);
      for (const candidate of [...remaining].sort((left, right) => left.timestamp - right.timestamp)) {
        if (total <= maxTotalBytes || signal?.aborted) break;
        if (await remove(candidate)) total -= candidate.bytes;
      }
    }
    return { removed, freedBytes };
  }

  /**
   * Marks persisted `queued`/`running` jobs failed when they are proven orphaned: the record names an owner orchestrator on this
   * host that is gone, the job's CLI is gone (see `orphanCandidate`), and one complete, asynchronous listing of the process table
   * shows no process carrying the job's marker. Jobs in `skipJobIds` (owned by the caller) and anything not proven dead are left
   * alone. Each rewrite runs under a per-job cross-process lock and only when the record is still the version that was judged
   * (compare-and-set, with the whole proof repeated under the lock); logs, checkpoints and worktrees are kept. `onReconciled` runs
   * for each record marked failed (the caller reconciles its plan node); its failure never undoes the rewrite, and a pending marker
   * written before the rewrite makes every later pass retry it until it succeeds (it must be idempotent). Every job directory
   * is examined; unless `force`, the pass is throttled per runs directory. Returns the IDs it marked failed. Never throws for one
   * bad entry.
   */
  async reconcileOrphanedJobs(opts: {
    skipJobIds?: ReadonlySet<string>; probe?: OrphanProbe; now?: number; force?: boolean;
    onReconciled?: (record: JobRecord) => Promise<unknown>;
  } = {}): Promise<string[]> {
    const now = opts.now ?? Date.now();
    const throttleKey = this.runsDir;
    if (!opts.force && now - (lastReconciledAt.get(throttleKey) ?? -Infinity) < RECONCILE_THROTTLE_MS) return [];
    lastReconciledAt.delete(throttleKey);
    lastReconciledAt.set(throttleKey, now);
    if (lastReconciledAt.size > MAX_RECONCILE_THROTTLE_ENTRIES) lastReconciledAt.delete(lastReconciledAt.keys().next().value!);
    const probe = opts.probe ?? DEFAULT_ORPHAN_PROBE;
    let entries: Dirent[];
    let canonicalRuns: string;
    try {
      entries = await readdir(this.runsDir, { withFileTypes: true });
      canonicalRuns = await this.canonicalRunsDir();
    } catch {
      return [];
    }
    const candidates: Array<{ jobId: string; meta: Partial<JobRecord> }> = [];
    const pendingFollowUps: JobRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isJobDirName(entry.name) || opts.skipJobIds?.has(entry.name)) continue;
      const meta = await readMeta(join(this.runsDir, entry.name), join(canonicalRuns, entry.name));
      if (!meta || meta.job_id !== entry.name) continue;
      if (orphanCandidate(meta, probe)) candidates.push({ jobId: entry.name, meta });
      else if (opts.onReconciled && interruptedByReconciliation(meta) && await pathExists(this.reconcilePendingPath(entry.name))) {
        pendingFollowUps.push(meta as JobRecord);
      }
    }
    // A job marked failed by an earlier pass whose follow-up (its plan node) did not complete is retried until it converges.
    for (const record of pendingFollowUps) await this.runReconcileFollowUp(record, opts.onReconciled!);
    if (candidates.length === 0) return [];
    // One listing of the process table answers for every candidate.
    const marked = await probe.markedPids(candidates.map(({ jobId }) => jobId), cliPidsOf(candidates), createdAtOf(candidates))
      .catch(() => undefined);
    const reconciled: string[] = [];
    for (const { jobId, meta } of candidates) {
      if (!noMarkedProcess(marked, jobId)) continue;
      try {
        const failed = await this.withReconcileLock(jobId, probe,
          () => this.markOrphanFailed(jobId, join(canonicalRuns, jobId), meta, now, probe, opts.onReconciled !== undefined));
        if (!failed) continue;
        reconciled.push(jobId);
        if (opts.onReconciled) await this.runReconcileFollowUp(failed, opts.onReconciled);
      } catch {
        // One unreadable or contended job never stops the others.
      }
    }
    return reconciled;
  }

  /** The marker of a reconciled job whose follow-up (`onReconciled`) has not completed yet. */
  private reconcilePendingPath(jobId: string): string {
    return join(this.getJobDir(jobId), RECONCILE_PENDING_FILE);
  }

  /** Runs the follow-up of a reconciled job; only its success clears the pending marker, so a failure is retried next pass. */
  private async runReconcileFollowUp(record: JobRecord, onReconciled: (record: JobRecord) => Promise<unknown>): Promise<void> {
    try {
      await onReconciled(record);
    } catch {
      return; // The marker stays: the next pass retries.
    }
    await unlink(this.reconcilePendingPath(record.job_id)).catch(() => undefined);
  }

  /** Re-checks the record under the lock and rewrites it as failed only if it is still the judged version and still orphaned. */
  private async markOrphanFailed(
    jobId: string, canonicalDir: string, judged: Partial<JobRecord>, now: number, probe: OrphanProbe, followUp: boolean,
  ): Promise<JobRecord | undefined> {
    const current = await readMeta(join(this.runsDir, jobId), canonicalDir);
    if (!current || current.version !== judged.version || current.status !== judged.status || !orphanCandidate(current, probe)) return undefined;
    const subject = [{ jobId, meta: current }];
    if (!noMarkedProcess(await probe.markedPids([jobId], cliPidsOf(subject), createdAtOf(subject)).catch(() => undefined), jobId)) return undefined;
    // Written BEFORE the failed record, so a crash or a failed follow-up between the two can never lose the follow-up.
    if (followUp) await this.atomicWrite(jobId, RECONCILE_PENDING_FILE, JSON.stringify({ created_at: new Date(now).toISOString() }));
    const worktree = current.worktree && current.mode === "write" && current.worktree.artifact_status !== "complete"
      ? { ...current.worktree, artifact_status: "failed" as const } : current.worktree;
    const failed = {
      ...current,
      job_id: jobId,
      status: "failed",
      version: (typeof current.version === "number" ? current.version : 0) + 1,
      finished_at: new Date(now).toISOString(),
      error: interruptedError(),
      warnings: [...(Array.isArray(current.warnings) ? current.warnings : []),
        "Marked failed on reconciliation: the orchestrator process that owned this job and its CLI process were gone."],
      ...(worktree ? { worktree } : {}),
    } as JobRecord;
    await this.persistJobMeta(failed);
    return failed;
  }

  /** Runs `work` while holding the job's reconcile lock (see `withOwnedLockFile`); undefined when another reconciler holds it. */
  private async withReconcileLock<T>(jobId: string, probe: OrphanProbe, work: () => Promise<T | undefined>): Promise<T | undefined> {
    return withOwnedLockFile(join(this.getJobDir(jobId), RECONCILE_LOCK_FILE), await this.canonicalJobDir(jobId), probe, work);
  }

  /**
   * Every task (`context_id`) that still has a queued or running job, or one created or finished within `windowMs` of `now`, from a
   * streamed pass over ALL job directories (no newest-N cap). `complete` is false when the runs directory or any job's metadata
   * could not be read, or the pass was aborted: the caller must then not prune anything on the strength of this answer.
   */
  async collectActiveContexts(
    opts: { now: number; windowMs: number; skipJobIds?: ReadonlySet<string>; signal?: AbortSignal },
  ): Promise<{ contextIds: Set<string>; complete: boolean }> {
    const contextIds = new Set<string>();
    let directory;
    let canonicalRuns: string;
    try {
      canonicalRuns = await this.canonicalRunsDir();
      directory = await opendir(this.runsDir);
    } catch (error) {
      return { contextIds, complete: isMissingPath(error) };
    }
    let complete = true;
    try {
      for await (const entry of directory) {
        if (opts.signal?.aborted) return { contextIds, complete: false };
        if (!entry.isDirectory() || !isJobDirName(entry.name)) continue;
        if (opts.skipJobIds?.has(entry.name)) continue;
        const meta = await readMeta(join(this.runsDir, entry.name), join(canonicalRuns, entry.name));
        if (!meta) {
          complete = false;
          continue;
        }
        if (typeof meta.context_id !== "string") continue;
        const lastAt = Date.parse(meta.finished_at ?? meta.created_at ?? "");
        if (ACTIVE_STATUSES.has(meta.status) || !Number.isFinite(lastAt) || opts.now - lastAt < opts.windowMs) contextIds.add(meta.context_id);
      }
    } catch {
      complete = false;
    }
    return { contextIds, complete };
  }

  private async atomicWrite(jobId: string, name: string, content: string): Promise<void> {
    const path = join(this.getJobDir(jobId), name);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, content, { flag: "wx", mode: 0o600 });
      await renameReplacing(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}
