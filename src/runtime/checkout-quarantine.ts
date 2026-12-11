import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isInsidePath } from "./guard.js";
import {
  currentReservationOwner, lockOwnerIsDead, syncDirectory, withLedgerFileLock, type NodeReservationOwner,
} from "./plan-ledger.js";

/**
 * Durable checkout quarantine and checkout leases.
 *
 * A write job whose process tree could not be confirmed ended may have left processes that still change files in its checkout.
 * The runner remembers that in memory, but memory is lost on a restart and is never shared with another runner process. This
 * store keeps the same fact on disk, in `<stateDir>/quarantine.json`: outside every checkout and outside job retention, so
 * neither a worker, a prune nor a restart can drop it. An entry never expires; only the local operator removes it
 * (`agrmcp worktrees quarantine clear`), and no MCP tool argument can.
 *
 * A quarantine entry is written when a termination fails, so a runner that dies while its writer still runs would leave nothing
 * behind. The same file therefore also holds leases. A runner records a writer lease BEFORE it spawns a writer into a checkout
 * and removes it only once the writer's process tree is proven stopped. A runner that changes a checkout itself (an integration
 * apply, the removal of a worktree) holds an apply or cleanup lease from before it looks at the checkout until its Git child
 * exited (`withCheckoutGuard`). A lease whose owner is proven dead is the trace of a crash in the middle of that, and is turned
 * into a quarantine entry by whoever reads the store next.
 *
 * Leases and entries live in one file and change under one interprocess lock (`quarantine.json.lock`), held only for the
 * read-modify-write of one update. What keeps two holders out of one checkout for longer than that is the lease itself: a
 * checkout a live lease overlaps is refused to every other writer, apply and cleanup.
 *
 * The store fails closed: a file that exists but cannot be read or parsed throws `CheckoutQuarantineStoreError`, and callers treat
 * that as "every checkout may be quarantined" instead of "nothing is".
 */

export const QUARANTINE_FILE_NAME = "quarantine.json";
const QUARANTINE_LOCK_SUFFIX = ".lock";
const QUARANTINE_STORE_VERSION = 1;
/** Largest quarantine file that is read or written; a larger one is not a store this code wrote and is refused (fail closed). */
const MAX_QUARANTINE_BYTES = 1024 * 1024;
/** Most entries recorded directly. Entries are never evicted, so a full store refuses a new entry instead of forgetting an old one. */
export const MAX_QUARANTINE_ENTRIES = 1024;
/** Most leases held at once, over every runner sharing the store; one more is refused, never an older lease dropped. */
export const MAX_CHECKOUT_LEASES = 256;
/**
 * Most entries and leases a store grows to, counted together: a lease is granted only while its own entry still fits, so turning
 * it into one never fails for lack of room. A store that already holds more (written before this was enforced) is still read,
 * and still cleared by the operator; it only takes nothing new.
 */
const MAX_STORED_ENTRIES = MAX_QUARANTINE_ENTRIES + MAX_CHECKOUT_LEASES;
const MAX_KEY_CHARS = 4096;
const MAX_JOB_ID_CHARS = 128;
const MAX_HOST_ID_CHARS = 128;
const MAX_REASON_CHARS = 1024;
/** Longest timestamp of a new entry (an ISO timestamp has 24 characters), so the entry a lease becomes has a known largest size. */
const MAX_TIMESTAMP_CHARS = 64;
/** How long a store operation waits for another holder of the store lock, which every holder keeps for one update only. */
const QUARANTINE_LOCK_WAIT_MS = 60_000;
/**
 * How long a writer waits for a live apply or cleanup lease on its checkout before it is refused. Those end by themselves within
 * a few Git commands, unlike a writer lease, which lasts as long as its job and is refused at once.
 */
const TRANSIENT_LEASE_WAIT_MS = 60_000;
const TRANSIENT_LEASE_POLL_MS = 50;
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

/** What a runner does in a checkout itself, under a lease, instead of running a writer job there. */
export type CheckoutLeasePurpose = "apply" | "cleanup";

/**
 * A runner's durable claim on the checkout `key`: it is about to run (or runs) the writer `job_id` there, or, with `purpose`, it
 * changes the checkout itself. The owner fields name the runner process, not the writer: the runner is who proves that whatever
 * it started has stopped, so its death is what turns the lease into a quarantine.
 */
export interface CheckoutLease extends NodeReservationOwner {
  /** The leased checkout, keyed like a quarantine entry. */
  key: string;
  git: boolean;
  /** The write job the lease was taken for; the integration of an apply lease; the job whose worktree a cleanup lease removes. */
  job_id: string;
  /** Absent on a writer lease. `apply`: an integration is applied into the checkout. `cleanup`: the worktree is being removed. */
  purpose?: CheckoutLeasePurpose;
  /** Root PID of the job's CLI, once it was spawned. */
  writer_pid?: number;
  acquired_at: string;
}

/** A checkout named for a lease or a guarded change. */
export type CheckoutRef = CheckoutLockKind & { key: string };

/** The quarantine file exists but cannot be trusted (unreadable, not a regular file, oversized or malformed). */
export class CheckoutQuarantineStoreError extends Error {
  constructor(readonly path: string, detail: string, options?: ErrorOptions) {
    super(`The checkout quarantine store ${path} ${detail}. Shared writes stay refused until it is repaired: confirm that no ` +
      "escaped job process is still running, then fix or remove the file.", options);
    this.name = "CheckoutQuarantineStoreError";
  }
}

/** A new lease or entry was refused because the store has no room left for it. Nothing was written and nothing forgotten. */
export class CheckoutQuarantineCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutQuarantineCapacityError";
  }
}

/** A lease was refused because a stored quarantine names the checkout. */
export class CheckoutQuarantineConflictError extends Error {
  constructor(readonly entry: CheckoutQuarantineEntry) {
    super(`Checkout ${entry.key} is quarantined: job ${entry.job_id} could not be confirmed stopped.`);
    this.name = "CheckoutQuarantineConflictError";
  }
}

/**
 * A lease was refused because another live lease holds an overlapping checkout: a writer runs (or is about to run) there, or a
 * runner applies into it or removes it, so a second holder would race with the first. Nothing is quarantined; the refusal ends
 * when that lease is released.
 */
export class CheckoutLeaseConflictError extends Error {
  constructor(readonly lease: CheckoutLease) {
    super(`Checkout ${lease.key} is held by the live ${lease.purpose ?? "writer"} lease of job ${lease.job_id} (runner process ${lease.pid}).`);
    this.name = "CheckoutLeaseConflictError";
  }
}

/**
 * Called under the store lock with the quarantines as they stand (dead leases already turned into entries), before a lease is
 * granted. It throws to refuse; a caller uses it for what only it knows (the runner: its in-memory half).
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
    key, git, job_id: jobId, purpose, pid, host_id: hostId, thread_id: thread, process_origin: origin, writer_pid: writerPid,
    acquired_at: acquiredAt,
  } = value as Record<string, unknown>;
  if (!isBoundedText(key, MAX_KEY_CHARS) || typeof git !== "boolean" || !isBoundedText(jobId, MAX_JOB_ID_CHARS)) return undefined;
  if (purpose !== undefined && purpose !== "apply" && purpose !== "cleanup") return undefined;
  if (!isPid(pid) || !isBoundedText(hostId, MAX_HOST_ID_CHARS) || !isTimestamp(acquiredAt)) return undefined;
  if (thread !== undefined && (typeof thread !== "number" || !Number.isSafeInteger(thread) || thread < 0)) return undefined;
  if (origin !== undefined && (typeof origin !== "number" || !Number.isFinite(origin))) return undefined;
  if (writerPid !== undefined && !isPid(writerPid)) return undefined;
  return {
    key, git, job_id: jobId, ...(purpose !== undefined ? { purpose } : {}), pid, host_id: hostId,
    ...(thread !== undefined ? { thread_id: thread } : {}),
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
 * list). A store without `leases` was written before leases existed and holds none. The entries are bounded by the size of the
 * file, not counted: a store that holds more of them than it may grow to is full, not untrustworthy, and every one still holds.
 */
function parseStore(raw: unknown): StoreState | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { version, entries: rawEntries, leases: rawLeases } = raw as Record<string, unknown>;
  if (version !== QUARANTINE_STORE_VERSION) return undefined;
  const entries = parseList(rawEntries, Number.POSITIVE_INFINITY, parseEntry);
  const leases = rawLeases === undefined ? [] : parseList(rawLeases, MAX_CHECKOUT_LEASES, parseLease);
  return entries && leases ? { entries, leases } : undefined;
}

function serializeStore(state: StoreState): string {
  return JSON.stringify({ version: QUARANTINE_STORE_VERSION, entries: state.entries, leases: state.leases }, null, 2) + "\n";
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, null, 2));
}

/** The largest entry a lease on this checkout may become; granting the lease keeps that much room free (`assertRoomFor`). */
function reservedEntry(lease: Pick<CheckoutLease, "key" | "git" | "job_id">): CheckoutQuarantineEntry {
  return {
    key: lease.key, git: lease.git, job_id: lease.job_id, pid: Number.MAX_SAFE_INTEGER,
    quarantined_at: "0".repeat(MAX_TIMESTAMP_CHARS), reason: "x".repeat(MAX_REASON_CHARS),
  };
}

/**
 * `entry`, made from a lease, with its reason cut until it is no larger than the room that lease kept free. Only an unusual
 * reason (wide or escaped characters) is ever cut; the checkout, the job and the PID are what the quarantine needs.
 */
function fitToReservation(entry: CheckoutQuarantineEntry): CheckoutQuarantineEntry {
  const limit = serializedBytes(reservedEntry(entry));
  let fitted = entry;
  for (let excess = serializedBytes(fitted) - limit; excess > 0 && fitted.reason.length > 0; excess = serializedBytes(fitted) - limit) {
    fitted = { ...fitted, reason: fitted.reason.slice(0, Math.max(0, fitted.reason.length - excess)) };
  }
  return fitted;
}

/**
 * Refuses a store that a new lease or a new direct entry would leave without room: more entries and leases than it may hold, or
 * too large once every lease is counted at its largest (a writer PID noted) and, on top of that, as the largest entry it may
 * become. Whatever the held leases turn into afterwards then still fits the file the reader accepts.
 */
function assertRoomFor(next: StoreState): void {
  if (next.entries.length + next.leases.length > MAX_STORED_ENTRIES) {
    throw new CheckoutQuarantineCapacityError(
      `The checkout quarantine store already holds ${MAX_STORED_ENTRIES} entries and leases; clear resolved entries first.`);
  }
  const reserved = serializeStore({
    entries: [...next.entries, ...next.leases.map(reservedEntry)],
    leases: next.leases.map((lease) => ({ ...lease, writer_pid: Number.MAX_SAFE_INTEGER })),
  });
  if (Buffer.byteLength(reserved) > MAX_QUARANTINE_BYTES) {
    throw new CheckoutQuarantineCapacityError(
      `The checkout quarantine store has no room left within ${MAX_QUARANTINE_BYTES} bytes; clear resolved entries first.`);
  }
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

/**
 * Atomically replaces the store: temporary file, fsync, rename, then an fsync of the directory, so the write survives a crash.
 * Nothing the reader would refuse is ever written: a store that is too large or does not read back is rejected here, with the
 * file on disk left as it was.
 */
async function writeStore(directory: string, state: StoreState): Promise<void> {
  const path = join(directory, QUARANTINE_FILE_NAME);
  const content = serializeStore(state);
  if (Buffer.byteLength(content) > MAX_QUARANTINE_BYTES) {
    throw new CheckoutQuarantineCapacityError(
      `The checkout quarantine store would exceed ${MAX_QUARANTINE_BYTES} bytes; clear resolved entries first.`);
  }
  if (!parseStore(JSON.parse(content))) throw new Error("The checkout quarantine store to be written would not be read back; nothing was written.");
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

/** What a dead runner left unproven, by the kind of lease it held. */
function deadLeaseReason(lease: CheckoutLease): string {
  const held = `${lease.purpose ?? "writer"} lease of ${lease.acquired_at}`;
  if (lease.purpose === "apply") {
    return `The runner process ${lease.pid} that was applying this integration into the checkout (${held}) exited before it ` +
      "confirmed that Git had finished writing.";
  }
  if (lease.purpose === "cleanup") {
    return `The runner process ${lease.pid} that was removing this worktree (${held}) exited before it confirmed that the ` +
      "removal had finished.";
  }
  return `The runner process ${lease.pid} that started this job in the checkout (${held}) exited before it confirmed that the ` +
    "job's process tree had stopped.";
}

/**
 * The store with every lease of a proven-dead owner (see `lockOwnerIsDead`: same host, PID gone, or an earlier process with our
 * PID) turned into a quarantine entry: that runner died before it proved that its writer, or its own Git child, had stopped.
 * Another host's lease and a live owner's lease are kept as they are. `promoted` tells whether anything changed.
 */
function promoteDeadLeases(state: StoreState): { state: StoreState; promoted: boolean } {
  const dead = state.leases.filter((lease) => lockOwnerIsDead(lease));
  if (dead.length === 0) return { state, promoted: false };
  const entries = [...state.entries];
  const now = new Date().toISOString();
  for (const lease of dead) {
    if (entries.some((entry) => sameLease(entry, lease.key, lease.job_id))) continue;
    entries.push(fitToReservation({
      key: lease.key, git: lease.git, job_id: lease.job_id, ...(lease.writer_pid !== undefined ? { pid: lease.writer_pid } : {}),
      quarantined_at: now, reason: deadLeaseReason(lease),
    }));
  }
  return { state: { entries, leases: state.leases.filter((lease) => !dead.includes(lease)) }, promoted: true };
}

type SaveStore = (next: StoreState) => Promise<void>;

/**
 * Runs `body` under the store's interprocess lock (`quarantine.json.lock`) with the store exactly as it is on disk. `save`
 * replaces the store; the lock is held until `body` settles, so nothing else reads a half-made decision and no other process
 * changes the store meanwhile. `body` must only read and write the store: the lock is never held across other work.
 */
async function withLockedStore<T>(stateDir: string, body: (stored: StoreState, save: SaveStore) => Promise<T>): Promise<T> {
  const directory = await ensureStateDirectory(stateDir);
  const lockPath = join(directory, QUARANTINE_FILE_NAME + QUARANTINE_LOCK_SUFFIX);
  return withLedgerFileLock(lockPath, QUARANTINE_LOCK_WAIT_MS, "checkout quarantine store lock", async () =>
    body(await readStore(directory), (next) => writeStore(directory, next)));
}

/** `withLockedStore`, with dead leases already turned into entries and written before `body` judges the store. */
async function withSettledStore<T>(stateDir: string, body: (state: StoreState, save: SaveStore) => Promise<T>): Promise<T> {
  return withLockedStore(stateDir, async (stored, save) => {
    const settled = promoteDeadLeases(stored);
    if (settled.promoted) await save(settled.state);
    return body(settled.state, save);
  });
}

/** Refuses (by throwing) when the caller's inspector does, or when a stored quarantine overlaps `checkout`. */
function assertNotQuarantined(state: StoreState, checkout: CheckoutRef, inspect: QuarantineInspector | undefined): void {
  inspect?.(state.entries);
  const conflict = state.entries.find((entry) => checkoutKeysConflict(entry.key, entry, checkout.key, checkout));
  if (conflict) throw new CheckoutQuarantineConflictError(conflict);
}

/**
 * Refuses (by throwing) while another live lease overlaps `checkout`. Leases of proven-dead owners are already quarantine entries
 * here; what remains is a runner that may still be running its writer or changing the checkout itself (or one on another host,
 * which cannot be proven dead), so a second holder must not race it. `ownWriterJobId` is the writer job that asks: its own
 * writer lease is no conflict. An apply or a cleanup passes nothing and shares a checkout with no lease at all.
 */
function assertNoOverlappingLease(state: StoreState, checkout: CheckoutRef, ownWriterJobId?: string): void {
  const held = state.leases.find((lease) =>
    !(lease.purpose === undefined && lease.job_id === ownWriterJobId) && checkoutKeysConflict(lease.key, lease, checkout.key, checkout));
  if (held) throw new CheckoutLeaseConflictError(held);
}

/**
 * Every quarantined checkout, oldest first. A lease whose owner is proven dead counts: it is turned into a durable entry here
 * (so it stays one even if that PID is reused later), and is reported even when that write is not possible. Throws
 * `CheckoutQuarantineStoreError` when the store cannot be trusted.
 */
export async function listCheckoutQuarantines(stateDir: string): Promise<CheckoutQuarantineEntry[]> {
  return (await readSettledCheckoutState(stateDir)).entries;
}

/** Quarantine entries and live leases taken from one settled snapshot of the store. */
export interface SettledCheckoutState {
  entries: CheckoutQuarantineEntry[];
  leases: CheckoutLease[];
}

/**
 * The entries and the leases of ONE snapshot of the store in which every lease of a proven-dead owner is already a quarantine
 * entry and no longer a lease. Reading them separately lets a lease turn into a quarantine between the two reads and be seen
 * as neither. Dead-lease promotions are persisted when possible; when that write is not possible the in-memory settled snapshot
 * is still returned. Throws `CheckoutQuarantineStoreError` when the store cannot be trusted.
 */
export async function readSettledCheckoutState(stateDir: string): Promise<SettledCheckoutState> {
  const stored = promoteDeadLeases(await readStore(stateDir));
  if (!stored.promoted) return stored.state;
  try {
    return await withSettledStore(stateDir, async (state) => state);
  } catch (error) {
    if (error instanceof CheckoutQuarantineStoreError) throw error;
    return stored.state;
  }
}

/** Every lease in the store (writer, apply and cleanup), oldest first, including those of other runners. Read-only. */
export async function listCheckoutLeases(stateDir: string): Promise<CheckoutLease[]> {
  return (await readStore(stateDir)).leases;
}

/**
 * The first lease still held on a checkout that overlaps `key` (see `checkoutKeysConflict`), or undefined when none is. The lease
 * of a proven-dead owner is a quarantine (`listCheckoutQuarantines`), not a lease, and is not returned. Read-only; throws
 * `CheckoutQuarantineStoreError` when the store cannot be trusted.
 */
export async function findConflictingLease(stateDir: string, key: string, lock: CheckoutLockKind): Promise<CheckoutLease | undefined> {
  const { state } = promoteDeadLeases(await readStore(stateDir));
  return state.leases.find((lease) => checkoutKeysConflict(lease.key, lease, key, lock));
}

/** Adds `recorded` unless the same job and checkout is already stored; optionally drops that job's lease on the checkout too. */
async function publishQuarantine(
  stateDir: string, entry: Omit<CheckoutQuarantineEntry, "quarantined_at"> & { quarantined_at?: string }, consumeLease: boolean,
): Promise<CheckoutQuarantineEntry> {
  const recorded = parseEntry({ ...entry, quarantined_at: entry.quarantined_at ?? new Date().toISOString() });
  if (!recorded || recorded.quarantined_at.length > MAX_TIMESTAMP_CHARS) throw new Error("Invalid checkout quarantine entry.");
  return withSettledStore(stateDir, async (state, save) => {
    const leases = consumeLease ? state.leases.filter((lease) => !sameLease(lease, recorded.key, recorded.job_id)) : state.leases;
    const leaseDropped = leases.length !== state.leases.length;
    const existing = state.entries.find((stored) => sameLease(stored, recorded.key, recorded.job_id));
    if (existing) {
      if (leaseDropped) await save({ entries: state.entries, leases });
      return existing;
    }
    if (leaseDropped) {
      // The lease kept the room of its entry free when it was granted, so turning it into one is never refused.
      const promoted = fitToReservation(recorded);
      await save({ entries: [...state.entries, promoted], leases });
      return promoted;
    }
    if (state.entries.length >= MAX_QUARANTINE_ENTRIES) {
      throw new CheckoutQuarantineCapacityError(
        `The checkout quarantine store already holds ${MAX_QUARANTINE_ENTRIES} entries; clear resolved entries first.`);
    }
    const next = { entries: [...state.entries, recorded], leases };
    assertRoomFor(next);
    await save(next);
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

interface GrantLeaseOptions {
  /** Judges the stored quarantines under the lock, before the lease is granted. */
  inspect?: QuarantineInspector;
  /** Test seam: the owner to record instead of this process. */
  owner?: NodeReservationOwner;
}

export interface AcquireCheckoutLeaseOptions extends GrantLeaseOptions {
  /**
   * How long the writer waits for a live apply or cleanup lease on its checkout to end before it is refused (default: one
   * minute). A live writer lease is never waited for: it lasts as long as its job.
   */
  transientWaitMs?: number;
}

/**
 * One locked read-modify-write that grants `claim` or refuses it: a quarantined checkout (`CheckoutQuarantineConflictError`, or
 * whatever `inspect` throws), a checkout another live lease overlaps (`CheckoutLeaseConflictError`), and a store without room
 * for the lease and for the entry it may become (`CheckoutQuarantineCapacityError`).
 */
async function grantLease(
  stateDir: string, claim: CheckoutRef & { job_id: string; purpose?: CheckoutLeasePurpose }, options: GrantLeaseOptions,
): Promise<CheckoutLease> {
  const acquired = parseLease({
    key: claim.key, git: claim.git, job_id: claim.job_id, ...(claim.purpose !== undefined ? { purpose: claim.purpose } : {}),
    ...(options.owner ?? currentReservationOwner()), acquired_at: new Date().toISOString(),
  });
  if (!acquired) throw new Error("Invalid checkout lease.");
  return withSettledStore(stateDir, async (state, save) => {
    assertNotQuarantined(state, acquired, options.inspect);
    assertNoOverlappingLease(state, acquired, acquired.purpose === undefined ? acquired.job_id : undefined);
    const existing = state.leases.find((stored) => sameLease(stored, acquired.key, acquired.job_id));
    if (existing) return existing;
    if (state.leases.length >= MAX_CHECKOUT_LEASES) {
      throw new CheckoutQuarantineCapacityError(
        `The checkout quarantine store already holds ${MAX_CHECKOUT_LEASES} leases; no further writer is started.`);
    }
    const next = { entries: state.entries, leases: [...state.leases, acquired] };
    assertRoomFor(next);
    await save(next);
    return acquired;
  });
}

/**
 * Durably records, before a writer is spawned, that this runner is about to run `job_id` in `checkout`. Under one lock it
 * refuses a quarantined checkout (`CheckoutQuarantineConflictError`, or whatever `inspect` throws) and a checkout that another
 * live lease overlaps (`CheckoutLeaseConflictError`: never two writers in one checkout, and never a writer in a checkout that is
 * being applied into or removed), and otherwise writes the lease, so a runner that dies afterwards leaves the lease for the
 * next reader to turn into a quarantine. An apply or a cleanup that holds the checkout is waited for first (`transientWaitMs`).
 * Taking the same job's lease on the same checkout again returns the stored one.
 */
export async function acquireCheckoutLease(
  stateDir: string, lease: CheckoutRef & { job_id: string }, options: AcquireCheckoutLeaseOptions = {},
): Promise<CheckoutLease> {
  const claim = { key: lease.key, git: lease.git, job_id: lease.job_id };
  const deadline = performance.now() + (options.transientWaitMs ?? TRANSIENT_LEASE_WAIT_MS);
  for (;;) {
    try {
      return await grantLease(stateDir, claim, options);
    } catch (error) {
      const endsSoon = error instanceof CheckoutLeaseConflictError && error.lease.purpose !== undefined;
      const remaining = deadline - performance.now();
      if (!endsSoon || remaining <= 0) throw error;
      await sleep(Math.min(TRANSIENT_LEASE_POLL_MS, remaining));
    }
  }
}

/** Records the root PID of the spawned writer on its lease, so a quarantine made from the lease names the process to look for. */
export async function noteCheckoutLeaseWriter(stateDir: string, key: string, jobId: string, writerPid: number): Promise<void> {
  if (!isPid(writerPid)) throw new Error("Invalid checkout writer PID.");
  await withSettledStore(stateDir, async (state, save) => {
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
  return withSettledStore(stateDir, async (state, save) => {
    const leases = state.leases.filter((lease) => !sameLease(lease, key, jobId));
    if (leases.length === state.leases.length) return false;
    await save({ entries: state.entries, leases });
    return true;
  });
}

/** What the work under a checkout guard tells the guard. */
export interface CheckoutGuardHandle {
  /**
   * Says that a process the work started in the checkout was not confirmed to have ended cleanly. The lease then becomes a
   * quarantine of the checkout, with `reason`, instead of being released.
   */
  unconfirmed(reason: string): void;
}

export interface CheckoutGuardOptions extends GrantLeaseOptions {
  /**
   * Told when the lease could be neither released nor turned into a quarantine once the work settled. The lease then stays
   * (it holds the checkout, and reads as a quarantine once this process exits); the outcome of the work is what the caller gets.
   */
  onUnsettled?: (error: unknown) => void;
}

/**
 * Runs `work` (this process changing `checkout` itself: an integration apply, the removal of a worktree) under a durable lease
 * of that checkout. The lease is granted before `work` is called, under the same lock that judges the quarantine, so a
 * quarantined checkout (`CheckoutQuarantineConflictError`, or whatever `inspect` throws) and a checkout any other live lease
 * overlaps (`CheckoutLeaseConflictError`) refuse with nothing done; that includes a lease with the same job id. While `work`
 * runs, every writer, apply and cleanup that asks for the checkout is refused by the lease, in this process and in any other,
 * and the store lock is free. Once `work` settled the lease is released, or turned into a quarantine when `work` reported an
 * unconfirmed process (`CheckoutGuardHandle.unconfirmed`). A process that dies in between leaves the lease, which the next
 * reader of the store turns into a quarantine.
 */
export async function withCheckoutGuard<T>(
  stateDir: string, claim: CheckoutRef & { job_id: string; purpose: CheckoutLeasePurpose },
  work: (guard: CheckoutGuardHandle) => Promise<T>, options: CheckoutGuardOptions = {},
): Promise<T> {
  const lease = await grantLease(stateDir, claim, options);
  let unconfirmed: string | undefined;
  try {
    return await work({ unconfirmed: (reason) => { unconfirmed ??= reason; } });
  } finally {
    try {
      if (unconfirmed === undefined) await releaseCheckoutLease(stateDir, lease.key, lease.job_id);
      else await promoteLeaseToQuarantine(stateDir, { key: lease.key, git: lease.git, job_id: lease.job_id, reason: unconfirmed });
    } catch (error) {
      options.onUnsettled?.(error);
    }
  }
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
 * Operator recovery: releases the quarantine entries of one checkout, including one made from a dead runner's lease. An
 * entry whose recorded process is still alive is refused unless `force` is set. Never called by the runner or by an MCP tool.
 *
 * It works on every store that can be read, a full one included. Should the store have no room to write a dead runner's lease
 * down as an entry (only a store filled before leases kept that room free), the cleared entries are taken out of the store as it
 * is on disk instead: that write only ever shrinks the file, and the leases left in it are turned into entries by the next reader.
 */
export async function clearCheckoutQuarantine(
  stateDir: string, options: ClearCheckoutQuarantineOptions,
): Promise<ClearCheckoutQuarantineResult> {
  const isAlive = options.isProcessAlive ?? isQuarantinedProcessAlive;
  return withLockedStore(stateDir, async (stored, save) => {
    const { state } = promoteDeadLeases(stored);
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
    if (result.cleared.length === 0) return result;
    try {
      await save({ entries: kept, leases: state.leases });
    } catch (error) {
      if (!(error instanceof CheckoutQuarantineCapacityError)) throw error;
      // A cleared entry is either one of the stored ones or the entry a dead runner's lease stands for.
      const clearedLease = (lease: CheckoutLease): boolean =>
        lockOwnerIsDead(lease) && result.cleared.some((entry) => sameLease(lease, entry.key, entry.job_id));
      await save({
        entries: stored.entries.filter((entry) => !result.cleared.includes(entry)),
        leases: stored.leases.filter((lease) => !clearedLease(lease)),
      });
    }
    return result;
  });
}
