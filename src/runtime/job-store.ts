import { randomUUID } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getRunsDir } from "../config/paths.js";
import type { JobRecord, JobStatus, ProgressCheckpoint } from "../types.js";
import { utf8PrefixLength } from "./output.js";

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
const MAX_STRUCTURED_BYTES = 512 * 1024;
/** Structured output larger than this (serialized) moves to `structured.json`; `meta.json` keeps a small summary. */
const MAX_INLINE_STRUCTURED_BYTES = 16 * 1024;
/** Short decision fields copied into the inline summary of offloaded structured output. */
const STRUCTURED_SUMMARY_KEYS = ["decision", "verdict", "winner"] as const;
const MAX_SUMMARY_FIELD_CHARS = 128;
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

export class LogBudget {
  readonly maxBytes: number;
  remainingBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    this.remainingBytes = this.maxBytes;
  }
}

export class BoundedLogWriter {
  truncated = false;

  constructor(private readonly file: FileHandle, private readonly budget: LogBudget) {}

  async append(chunk: Buffer): Promise<void> {
    if (this.truncated || chunk.length === 0) return;
    const keep = utf8PrefixLength(chunk, this.budget.remainingBytes);
    this.budget.remainingBytes -= keep;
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
    return new BoundedLogWriter(await open(join(this.getJobDir(jobId), LOG_FILES[part]), "wx", 0o600), budget);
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
   * `MAX_META_BYTES`, is written to `structured.json` first and only summarized in `meta.json`. `job` is not modified.
   */
  async persistJobMeta(job: JobRecord): Promise<void> {
    const files = job.worktree?.changed_files;
    let persisted = job.worktree && files
      ? { ...job, worktree: { ...job.worktree, changed_files: capChangedFiles(files) } } : job;
    if (job.worktree?.path) {
      const ref: WorktreeRef = { status: job.status, worktree_path: job.worktree.path };
      await this.atomicWrite(job.job_id, WORKTREE_REF_FILE, JSON.stringify(ref) + "\n");
    }
    let content = JSON.stringify(persisted, null, 2) + "\n";
    const result = job.result;
    const structured = result?.structured;
    if (result && structured !== undefined && (Buffer.byteLength(content) > MAX_META_BYTES ||
      Buffer.byteLength(JSON.stringify(structured) ?? "") > MAX_INLINE_STRUCTURED_BYTES)) {
      const onDisk = await this.offloadStructured(job.job_id, structured);
      persisted = { ...persisted, result: { ...result, structured: structuredSummary(structured, onDisk) } };
      content = JSON.stringify(persisted, null, 2) + "\n";
    }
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
    const max = Math.max(1, cappedInteger(limit, MAX_LIST_LIMIT));
    let entries: Dirent[];
    let canonicalRuns: string;
    try {
      entries = await readdir(this.runsDir, { withFileTypes: true });
      canonicalRuns = await this.canonicalRunsDir();
    } catch (error) {
      if (isMissingPath(error)) return [];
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
    return jobs;
  }

  async saveResult(jobId: string, text: string): Promise<void> {
    await this.atomicWrite(jobId, LOG_FILES.summary, text);
  }

  async saveDiff(jobId: string, diff: string): Promise<void> {
    await this.atomicWrite(jobId, LOG_FILES.diff, diff);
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
   * Removes old finished job directories from runs/. Skips jobs owned by this process, runs whose status is not an explicit
   * terminal one (queued, running, unknown or missing) and whose files changed recently (possibly owned by another
   * process), directories with unreadable metadata that changed recently, and any job whose worktree still exists on
   * disk. Skipped directories still count toward the size cap.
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
        const keep = (maybeLive && now - usage.latestMtimeMs < LIVE_JOB_GRACE_MS) ||
          (worktreePath !== undefined && await pathExists(worktreePath)) ||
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

  private async atomicWrite(jobId: string, name: string, content: string): Promise<void> {
    const path = join(this.getJobDir(jobId), name);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, content, { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}
