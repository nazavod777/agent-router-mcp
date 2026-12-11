import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isInsidePath } from "./guard.js";
import {
  currentReservationOwner, lockOwnerIsDead, syncDirectory, withLedgerFileLock, type NodeReservationOwner,
} from "./plan-ledger.js";

/**
 * Durable checkout quarantine and checkout writer leases.
 *
 * A write job whose process tree could not be confirmed ended may have left processes that still change files in its checkout.
 * The runner remembers that in memory, but memory is lost on a restart and is never shared with another runner process. This
 * store keeps the same fact on disk, in `<stateDir>/quarantine.json`: outside every checkout and outside job retention, so
 * neither a worker, a prune nor a restart can drop it. An entry never expires; only the local operator removes it
 * (`agrmcp worktrees quarantine clear`), and no MCP tool argument can.
 *
 * A quarantine entry is written when a termination fails, so a runner that dies while its writer still runs would leave nothing
 * behind. The same file therefore also holds writer leases: a runner records one BEFORE it spawns a writer into a checkout and
 * removes it only once the writer's process tree is proven stopped. A lease whose owner is proven dead is the trace of exactly
 * that crash, and is turned into a quarantine entry by whoever reads the store next.
 *
 * Leases and entries live in one file and change under one interprocess lock (`quarantine.json.lock`), so taking a lease,
 * releasing it, turning it into a quarantine and a guarded write into a checkout (`withCheckoutGuard`) are serialized.
 *
 * The store fails closed: a file that exists but cannot be read or parsed throws `CheckoutQuarantineStoreError`, and callers treat
 * that as "every checkout may be quarantined" instead of "nothing is".
 */

export const QUARANTINE_FILE_NAME = "quarantine.json";
const QUARANTINE_LOCK_SUFFIX = ".lock";
const QUARANTINE_STORE_VERSION = 1;
/** Largest quarantine file that is read; a larger one is not a store this code wrote and is refused (fail closed). */
const MAX_QUARANTINE_BYTES = 1024 * 1024;
/** Most entries recorded directly. Entries are never evicted, so a full store refuses a new entry instead of forgetting an old one. */
export const MAX_QUARANTINE_ENTRIES = 1024;
/** Most writer leases held at once, over every runner sharing the store; one more writer is refused, never an older lease dropped. */
export const MAX_CHECKOUT_LEASES = 256;
/** Most entries a store may hold: the direct ones plus every lease turned into one (that never fails for lack of room). */
const MAX_STORED_ENTRIES = MAX_QUARANTINE_ENTRIES + MAX_CHECKOUT_LEASES;
const MAX_KEY_CHARS = 4096;
const MAX_JOB_ID_CHARS = 128;
const MAX_HOST_ID_CHARS = 128;
const MAX_REASON_CHARS = 1024;
/**
 * How long a store operation waits for another holder of the store lock. An update holds it for milliseconds; a guarded write
 * (`withCheckoutGuard`: one integration apply) holds it for an undo ref and one `git apply`, each bounded by the Git timeout.
 */
const QUARANTINE_LOCK_WAIT_MS = 60_000;
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** What kind of checkout a lock or quarantine key names: a Git checkout (its top level) or a plain directory. */
export interface CheckoutLockKind {
  git: boolean;
}

export interface CheckoutQuarantineEntry {
  /** The quarantined checkout: its Git top level, or the real working directory outside Git. */
  key: string;
  git: boolean;
  /** The job whose process tree could not be confirmed ended. */
  job_id: string;
  /** Root PID (and, on POSIX, process group) of that job's CLI, when it was spawned. */
  pid?: number;
  quarantined_at: string;
  reason: string;
}

/**
 * A runner's durable claim that it is about to run (or runs) the writer `job_id` in the checkout `key`. The owner fields name the
 * runner process, not the writer: the runner is who proves the writer stopped, so its death is what turns the lease into a quarantine.
 */
export interface CheckoutLease extends NodeReservationOwner {
  /** The leased checkout, keyed like a quarantine entry. */
  key: string;
  git: boolean;
  /** The write job the lease was taken for. */
  job_id: string;
  /** Root PID of the job's CLI, once it was spawned. */
  writer_pid?: number;
  acquired_at: string;
}

/** A checkout named for a lease or a guarded write. */
export type CheckoutRef = CheckoutLockKind & { key: string };

/** The quarantine file exists but cannot be trusted (unreadable, not a regular file, oversized or malformed). */
export class CheckoutQuarantineStoreError extends Error {
  constructor(readonly path: string, detail: string, options?: ErrorOptions) {
    super(`The checkout quarantine store ${path} ${detail}. Shared writes stay refused until it is repaired: confirm that no ` +
      "escaped job process is still running, then fix or remove the file.", options);
    this.name = "CheckoutQuarantineStoreError";
  }
}

/** A lease or a guarded write was refused because a stored quarantine names the checkout. */
export class CheckoutQuarantineConflictError extends Error {
  constructor(readonly entry: CheckoutQuarantineEntry) {
    super(`Checkout ${entry.key} is quarantined: job ${entry.job_id} could not be confirmed stopped.`);
    this.name = "CheckoutQuarantineConflictError";
  }
}

/**
 * A lease or a guarded write was refused because another job holds a live writer lease on an overlapping checkout: a writer runs
 * (or is about to run) there, so a second writer or an apply into it would race with it. Nothing is quarantined; the refusal ends
 * when that lease is released.
 */
export class CheckoutLeaseConflictError extends Error {
  constructor(readonly lease: CheckoutLease) {
    super(`Checkout ${lease.key} is held by the live writer lease of job ${lease.job_id} (runner process ${lease.pid}).`);
    this.name = "CheckoutLeaseConflictError";
  }
}

/**
 * Called under the store lock with the quarantines as they stand (dead leases already turned into entries), before a lease is
 * granted or a guarded write starts. It throws to refuse; a caller uses it for what only it knows (the runner: its in-memory half).
 */
export type QuarantineInspector = (quarantines: readonly CheckoutQuarantineEntry[]) => void;

interface StoreState {
  entries: CheckoutQuarantineEntry[];
  leases: CheckoutLease[];
}

/**
 * Whether a held checkout key conflicts with `key`: the same path, or one plain directory containing the other. Two distinct Git
 * checkouts are independent even when one lies inside the other. This is the single overlap rule of the in-memory shared-write
 * locks and of the durable quarantine.
 */
export function checkoutKeysConflict(heldKey: string, held: CheckoutLockKind, key: string, lock: CheckoutLockKind): boolean {
  if (heldKey === key) return true;
  if (held.git && lock.git) return false;
  return isInsidePath(heldKey, key) || isInsidePath(key, heldKey);
}

export function quarantineFilePath(stateDir: string): string {
  return join(resolve(stateDir), QUARANTINE_FILE_NAME);
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function isBoundedText(value: unknown, maxChars: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars;
}

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseEntry(value: unknown): CheckoutQuarantineEntry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { key, git, job_id: jobId, pid, quarantined_at: quarantinedAt, reason } = value as Record<string, unknown>;
  if (!isBoundedText(key, MAX_KEY_CHARS) || typeof git !== "boolean" || !isBoundedText(jobId, MAX_JOB_ID_CHARS)) return undefined;
  if (pid !== undefined && !isPid(pid)) return undefined;
  if (!isTimestamp(quarantinedAt) || typeof reason !== "string") return undefined;
  return {
    key, git, job_id: jobId, ...(pid !== undefined ? { pid } : {}), quarantined_at: quarantinedAt,
    reason: reason.slice(0, MAX_REASON_CHARS),
  };
}

function parseLease(value: unknown): CheckoutLease | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const {
    key, git, job_id: jobId, pid, host_id: hostId, thread_id: thread, process_origin: origin, writer_pid: writerPid,
    acquired_at: acquiredAt,
  } = value as Record<string, unknown>;
  if (!isBoundedText(key, MAX_KEY_CHARS) || typeof git !== "boolean" || !isBoundedText(jobId, MAX_JOB_ID_CHARS)) return undefined;
  if (!isPid(pid) || !isBoundedText(hostId, MAX_HOST_ID_CHARS) || !isTimestamp(acquiredAt)) return undefined;
  if (thread !== undefined && (typeof thread !== "number" || !Number.isSafeInteger(thread) || thread < 0)) return undefined;
  if (origin !== undefined && (typeof origin !== "number" || !Number.isFinite(origin))) return undefined;
  if (writerPid !== undefined && !isPid(writerPid)) return undefined;
  return {
    key, git, job_id: jobId, pid, host_id: hostId, ...(thread !== undefined ? { thread_id: thread } : {}),
    ...(origin !== undefined ? { process_origin: origin } : {}), ...(writerPid !== undefined ? { writer_pid: writerPid } : {}),
    acquired_at: acquiredAt,
  };
}

function parseList<T>(raw: unknown, maxItems: number, parseItem: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > maxItems) return undefined;
  const parsed: T[] = [];
  for (const item of raw) {
    const value = parseItem(item);
    if (value === undefined) return undefined;
    parsed.push(value);
  }
  return parsed;
}

/**
 * The entries and leases of a parsed store, or undefined when any part of it is not what this code writes (never a partial
 * list). A store without `leases` was written before leases existed and holds none.
 */
function parseStore(raw: unknown): StoreState | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { version, entries: rawEntries, leases: rawLeases } = raw as Record<string, unknown>;
  if (version !== QUARANTINE_STORE_VERSION) return undefined;
  const entries = parseList(rawEntries, MAX_STORED_ENTRIES, parseEntry);
  const leases = rawLeases === undefined ? [] : parseList(rawLeases, MAX_CHECKOUT_LEASES, parseLease);
  return entries && leases ? { entries, leases } : undefined;
}

/**
 * The stored entries and leases. Only a file that provably does not exist (`ENOENT` on the file or on its directory) is an empty
 * store; everything else that is not a readable, well-formed store throws `CheckoutQuarantineStoreError`.
 */
async function readStore(stateDir: string): Promise<StoreState> {
  const path = quarantineFilePath(stateDir);
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { entries: [], leases: [] };
    throw new CheckoutQuarantineStoreError(path, "could not be inspected", { cause: error });
  }
  if (!info.isFile()) throw new CheckoutQuarantineStoreError(path, "is not a regular file");
  if (info.size > MAX_QUARANTINE_BYTES) throw new CheckoutQuarantineStoreError(path, `exceeds ${MAX_QUARANTINE_BYTES} bytes`);
  let text: string;
  try {
    const handle = await open(path, SAFE_READ_FLAGS);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_QUARANTINE_BYTES) throw new Error("not a readable regular file within the size limit");
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    // The file was there a moment ago: a failure to open or read it now is never read as "no quarantine".
    throw new CheckoutQuarantineStoreError(path, "could not be read", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new CheckoutQuarantineStoreError(path, "is not valid JSON", { cause: error });
  }
  const state = parseStore(raw);
  if (!state) throw new CheckoutQuarantineStoreError(path, "is malformed");
  return state;
}

async function ensureStateDirectory(stateDir: string): Promise<string> {
  const directory = resolve(stateDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("The orchestrator state directory must be a real directory.");
  return directory;
}

/** Atomically replaces the store: temporary file, fsync, rename, then an fsync of the directory, so the write survives a crash. */
async function writeStore(directory: string, state: StoreState): Promise<void> {
  const path = join(directory, QUARANTINE_FILE_NAME);
  const content = JSON.stringify({ version: QUARANTINE_STORE_VERSION, entries: state.entries, leases: state.leases }, null, 2) + "\n";
  if (Buffer.byteLength(content) > MAX_QUARANTINE_BYTES) {
    throw new Error(`The checkout quarantine store would exceed ${MAX_QUARANTINE_BYTES} bytes; clear resolved entries first.`);
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  await syncDirectory(directory);
}

function sameLease(lease: Pick<CheckoutLease, "key" | "job_id">, key: string, jobId: string): boolean {
  return lease.key === key && lease.job_id === jobId;
}

/**
 * The store with every lease of a proven-dead owner (see `lockOwnerIsDead`: same host, PID gone, or an earlier process with our
 * PID) turned into a quarantine entry: that runner died before it proved its writer stopped. Another host's lease and a live
 * owner's lease are kept as they are. `promoted` tells whether anything changed.
 */
function promoteDeadLeases(state: StoreState): { state: StoreState; promoted: boolean } {
  const dead = state.leases.filter((lease) => lockOwnerIsDead(lease));
  if (dead.length === 0) return { state, promoted: false };
  const entries = [...state.entries];
  const now = new Date().toISOString();
  for (const lease of dead) {
    if (entries.some((entry) => sameLease(entry, lease.key, lease.job_id))) continue;
    entries.push({
      key: lease.key, git: lease.git, job_id: lease.job_id, ...(lease.writer_pid !== undefined ? { pid: lease.writer_pid } : {}),
      quarantined_at: now,
      reason: `The runner process ${lease.pid} that started this job in the checkout (writer lease of ${lease.acquired_at}) ` +
        "exited before it confirmed that the job's process tree had stopped.",
    });
  }
  return { state: { entries, leases: state.leases.filter((lease) => !dead.includes(lease)) }, promoted: true };
}

/**
 * Runs `body` under the store's interprocess lock (`quarantine.json.lock`) with the store as it stands, dead leases already
 * turned into entries and written. `save` replaces the store; the lock is held until `body` settles, so nothing else reads a
 * half-made decision and no other process changes the store meanwhile.
 */
async function withLockedStore<T>(
  stateDir: string, body: (state: StoreState, save: (next: StoreState) => Promise<void>) => Promise<T>,
): Promise<T> {
  const directory = await ensureStateDirectory(stateDir);
  const lockPath = join(directory, QUARANTINE_FILE_NAME + QUARANTINE_LOCK_SUFFIX);
  return withLedgerFileLock(lockPath, QUARANTINE_LOCK_WAIT_MS, "checkout quarantine store lock", async () => {
    const settled = promoteDeadLeases(await readStore(directory));
    if (settled.promoted) await writeStore(directory, settled.state);
    return body(settled.state, (next) => writeStore(directory, next));
  });
}

/** Refuses (by throwing) when the caller's inspector does, or when a stored quarantine overlaps `checkout`. */
function assertNotQuarantined(state: StoreState, checkout: CheckoutRef, inspect: QuarantineInspector | undefined): void {
  inspect?.(state.entries);
  const conflict = state.entries.find((entry) => checkoutKeysConflict(entry.key, entry, checkout.key, checkout));
  if (conflict) throw new CheckoutQuarantineConflictError(conflict);
}

/**
 * Refuses (by throwing) while a live writer lease of another job overlaps `checkout`. Leases of proven-dead owners are already
 * quarantine entries here; what remains is a runner that may still be running its writer (or one on another host, which cannot be
 * proven dead), so a second writer or a guarded write must wait instead of racing it. `exceptJobId` is the caller's own job.
 */
function assertNoOverlappingLease(state: StoreState, checkout: CheckoutRef, exceptJobId?: string): void {
  const held = state.leases.find((lease) =>
    lease.job_id !== exceptJobId && checkoutKeysConflict(lease.key, lease, checkout.key, checkout));
  if (held) throw new CheckoutLeaseConflictError(held);
}

/**
 * Every quarantined checkout, oldest first. A lease whose owner is proven dead counts: it is turned into a durable entry here
 * (so it stays one even if that PID is reused later), and is reported even when that write is not possible. Throws
 * `CheckoutQuarantineStoreError` when the store cannot be trusted.
 */
export async function listCheckoutQuarantines(stateDir: string): Promise<CheckoutQuarantineEntry[]> {
  const stored = promoteDeadLeases(await readStore(stateDir));
  if (!stored.promoted) return stored.state.entries;
  try {
    return await withLockedStore(stateDir, async (state) => state.entries);
  } catch (error) {
    if (error instanceof CheckoutQuarantineStoreError) throw error;
    return stored.state.entries;
  }
}

/** Every writer lease in the store, oldest first, including those of other runners. Read-only. */
export async function listCheckoutLeases(stateDir: string): Promise<CheckoutLease[]> {
  return (await readStore(stateDir)).leases;
}

/** Adds `recorded` unless the same job and checkout is already stored; optionally drops that job's lease on the checkout too. */
async function publishQuarantine(
  stateDir: string, entry: Omit<CheckoutQuarantineEntry, "quarantined_at"> & { quarantined_at?: string }, consumeLease: boolean,
): Promise<CheckoutQuarantineEntry> {
  const recorded = parseEntry({ ...entry, quarantined_at: entry.quarantined_at ?? new Date().toISOString() });
  if (!recorded) throw new Error("Invalid checkout quarantine entry.");
  return withLockedStore(stateDir, async (state, save) => {
    const leases = consumeLease ? state.leases.filter((lease) => !sameLease(lease, recorded.key, recorded.job_id)) : state.leases;
    const leaseDropped = leases.length !== state.leases.length;
    const existing = state.entries.find((stored) => sameLease(stored, recorded.key, recorded.job_id));
    if (existing) {
      if (leaseDropped) await save({ entries: state.entries, leases });
      return existing;
    }
    // A lease becoming an entry does not grow the store, so it is never refused for lack of room.
    if (!leaseDropped && state.entries.length >= MAX_QUARANTINE_ENTRIES) {
      throw new Error(`The checkout quarantine store already holds ${MAX_QUARANTINE_ENTRIES} entries; clear resolved entries first.`);
    }
    await save({ entries: [...state.entries, recorded], leases });
    return recorded;
  });
}

/**
 * Durably records that `entry.key` may still be written to by processes of `entry.job_id`. Recording the same job and checkout
 * again is a no-op that returns the stored entry, so the first observation (and its timestamp) is kept.
 */
export async function recordCheckoutQuarantine(
  stateDir: string, entry: Omit<CheckoutQuarantineEntry, "quarantined_at"> & { quarantined_at?: string },
): Promise<CheckoutQuarantineEntry> {
  return publishQuarantine(stateDir, entry, false);
}

/**
 * Turns the writer lease of `entry.job_id` on `entry.key` into a quarantine entry in ONE store write: the job's process tree could
 * not be confirmed stopped, so its claim on the checkout becomes the quarantine and is never seen released in between. Works
 * without a lease too (then it only records the entry), and is idempotent like `recordCheckoutQuarantine`.
 */
export async function promoteLeaseToQuarantine(
  stateDir: string, entry: Omit<CheckoutQuarantineEntry, "quarantined_at"> & { quarantined_at?: string },
): Promise<CheckoutQuarantineEntry> {
  return publishQuarantine(stateDir, entry, true);
}

export interface AcquireCheckoutLeaseOptions {
  /** Judges the stored quarantines under the lock, before the lease is granted. */
  inspect?: QuarantineInspector;
  /** Test seam: the owner to record instead of this process. */
  owner?: NodeReservationOwner;
}

/**
 * Durably records, before a writer is spawned, that this runner is about to run `job_id` in `checkout`. Under one lock it
 * refuses a quarantined checkout (`CheckoutQuarantineConflictError`, or whatever `inspect` throws) and a checkout that another
 * job's live lease overlaps (`CheckoutLeaseConflictError`: never two writers in one checkout), and otherwise writes the
 * lease, so a runner that dies afterwards leaves the lease for the next reader to turn into a quarantine. Taking the same job's
 * lease on the same checkout again returns the stored one.
 */
export async function acquireCheckoutLease(
  stateDir: string, lease: CheckoutRef & { job_id: string }, options: AcquireCheckoutLeaseOptions = {},
): Promise<CheckoutLease> {
  const acquired = parseLease({
    key: lease.key, git: lease.git, job_id: lease.job_id, ...(options.owner ?? currentReservationOwner()),
    acquired_at: new Date().toISOString(),
  });
  if (!acquired) throw new Error("Invalid checkout writer lease.");
  return withLockedStore(stateDir, async (state, save) => {
    assertNotQuarantined(state, acquired, options.inspect);
    assertNoOverlappingLease(state, acquired, acquired.job_id);
    const existing = state.leases.find((stored) => sameLease(stored, acquired.key, acquired.job_id));
    if (existing) return existing;
    if (state.leases.length >= MAX_CHECKOUT_LEASES) {
      throw new Error(`The checkout quarantine store already holds ${MAX_CHECKOUT_LEASES} writer leases; no further writer is started.`);
    }
    await save({ entries: state.entries, leases: [...state.leases, acquired] });
    return acquired;
  });
}

/** Records the root PID of the spawned writer on its lease, so a quarantine made from the lease names the process to look for. */
export async function noteCheckoutLeaseWriter(stateDir: string, key: string, jobId: string, writerPid: number): Promise<void> {
  if (!isPid(writerPid)) throw new Error("Invalid checkout writer PID.");
  await withLockedStore(stateDir, async (state, save) => {
    if (!state.leases.some((lease) => sameLease(lease, key, jobId) && lease.writer_pid !== writerPid)) return;
    await save({
      entries: state.entries,
      leases: state.leases.map((lease) => sameLease(lease, key, jobId) ? { ...lease, writer_pid: writerPid } : lease),
    });
  });
}

/**
 * Removes the writer lease of `jobId` on `key`. Call it ONLY once the job's process tree is proven stopped (or was never
 * spawned); otherwise use `promoteLeaseToQuarantine`. Returns whether a lease was removed.
 */
export async function releaseCheckoutLease(stateDir: string, key: string, jobId: string): Promise<boolean> {
  return withLockedStore(stateDir, async (state, save) => {
    const leases = state.leases.filter((lease) => !sameLease(lease, key, jobId));
    if (leases.length === state.leases.length) return false;
    await save({ entries: state.entries, leases });
    return true;
  });
}

/**
 * Runs `write` (a write into `checkout` by this process, such as an integration apply) while holding the store lock, after
 * judging the quarantine under that same lock. A quarantine cannot be published, and no writer lease taken or turned into a
 * quarantine, between the check and the end of `write`: they wait for the lock. A quarantined checkout refuses with
 * `CheckoutQuarantineConflictError` (or whatever `inspect` throws) before `write` is called, and so does a checkout a live writer
 * lease overlaps (`CheckoutLeaseConflictError`): the other order of the race (a writer that asks for its lease while `write` runs
 * waits for the lock, then finds the checkout leased by nobody and writes after `write` ended). `write` must not use this store.
 */
export async function withCheckoutGuard<T>(
  stateDir: string, checkout: CheckoutRef, write: () => Promise<T>, options: { inspect?: QuarantineInspector } = {},
): Promise<T> {
  return withLockedStore(stateDir, async (state) => {
    assertNotQuarantined(state, checkout, options.inspect);
    assertNoOverlappingLease(state, checkout);
    return write();
  });
}

/**
 * The first stored quarantine that overlaps the checkout `key` (see `checkoutKeysConflict`), or undefined when none does. Throws
 * `CheckoutQuarantineStoreError` when the store cannot be trusted; a caller must then refuse the write.
 */
export async function findConflictingQuarantine(
  stateDir: string, key: string, lock: CheckoutLockKind,
): Promise<CheckoutQuarantineEntry | undefined> {
  return (await listCheckoutQuarantines(stateDir)).find((entry) => checkoutKeysConflict(entry.key, entry, key, lock));
}

/**
 * Whether a quarantined job's process may still be running: its root PID answers a signal-0 probe, or (POSIX, where a job's CLI
 * leads its own process group) the group still has members after the root itself exited. `EPERM` means alive but not ours.
 */
export function isQuarantinedProcessAlive(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  const probe = (target: number): boolean => {
    try {
      process.kill(target, 0);
      return true;
    } catch (error) {
      return !hasCode(error, "ESRCH");
    }
  };
  return probe(pid) || (platform !== "win32" && probe(-pid));
}

export interface ClearCheckoutQuarantineOptions {
  /** The exact checkout key to release (the Git top level, or the real working directory outside Git). */
  key: string;
  /** Release only the entry of this job; entries of other jobs in the same checkout stay. */
  expectJobId?: string;
  /** Release an entry even though its recorded process still looks alive. */
  force?: boolean;
  /** Test seam for the liveness probe. */
  isProcessAlive?: (pid: number) => boolean;
}

export interface ClearCheckoutQuarantineResult {
  cleared: CheckoutQuarantineEntry[];
  /** Matching entries that were kept because their recorded process is still alive (pass `force` after stopping it). */
  refused: Array<{ entry: CheckoutQuarantineEntry; reason: "process_alive" }>;
  /** Entries that still quarantine this checkout after the call (refused ones, and other jobs when `expectJobId` was given). */
  remaining: CheckoutQuarantineEntry[];
}

/**
 * Operator recovery: releases the quarantine entries of one checkout, including one made from a dead runner's writer lease. An
 * entry whose recorded process is still alive is refused unless `force` is set. Never called by the runner or by an MCP tool.
 */
export async function clearCheckoutQuarantine(
  stateDir: string, options: ClearCheckoutQuarantineOptions,
): Promise<ClearCheckoutQuarantineResult> {
  const isAlive = options.isProcessAlive ?? isQuarantinedProcessAlive;
  return withLockedStore(stateDir, async (state, save) => {
    const result: ClearCheckoutQuarantineResult = { cleared: [], refused: [], remaining: [] };
    const kept: CheckoutQuarantineEntry[] = [];
    for (const entry of state.entries) {
      if (entry.key !== options.key) {
        kept.push(entry);
      } else if (options.expectJobId !== undefined && entry.job_id !== options.expectJobId) {
        kept.push(entry);
        result.remaining.push(entry);
      } else if (options.force !== true && entry.pid !== undefined && isAlive(entry.pid)) {
        kept.push(entry);
        result.refused.push({ entry, reason: "process_alive" });
        result.remaining.push(entry);
      } else {
        result.cleared.push(entry);
      }
    }
    if (result.cleared.length > 0) await save({ entries: kept, leases: state.leases });
    return result;
  });
}
