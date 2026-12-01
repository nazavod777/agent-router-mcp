import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, type Dirent } from "node:fs";
import {
  chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink,
  utimes, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { getLocksDir, getWorktreesDir } from "../config/paths.js";
import { redactSecrets } from "../logging.js";
import type { RunMode, StructuredError, WorktreeInfo, WorktreeSnapshotInfo } from "../types.js";
import { filterOverrides, gitInvocation, IGNORE_SUBMODULES, isInsidePath, isolatedGitEnvironment, NULL_DEVICE } from "./guard.js";
import { redactionLookahead, truncateUtf8, utf8PrefixLength } from "./output.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 50;
const DEFAULT_DIFF_BYTES = 1024 * 1024;
const DETACHED_BRANCH = "HEAD";
const INCOMPLETE_TRAILING_TOKEN = /\S+$/;
const MANIFEST_NAME = ".orch-worktree.json";
const METADATA_DIR_NAME = ".metadata";
const MAX_MANIFEST_BYTES = 65_536;
/** Upper bound on metadata entries `listWorktreeManifests` visits, so a huge or hostile storage directory stays cheap. */
const MAX_MANIFEST_SCAN_ENTRIES = 10_000;
/** `O_NOFOLLOW` and `O_NONBLOCK` do not exist on every platform; the regular-file check still applies there. */
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const SAFE_JOB_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** Identity of the commits that capture a worker's files; fixed, so no user or repository configuration is involved. */
const CAPTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "agent-router-mcp",
  GIT_AUTHOR_EMAIL: "agent-router-mcp@local",
  GIT_COMMITTER_NAME: "agent-router-mcp",
  GIT_COMMITTER_EMAIL: "agent-router-mcp@local",
} satisfies NodeJS.ProcessEnv;
/**
 * Repository config that could run a command during checkout or diffing is switched off for every Git call, and no
 * transport protocol may be used (a repository's own config cannot re-enable one). Automatic maintenance and garbage
 * collection never run as a side effect of a commit: they would repack or prune the object store every worktree of the
 * repository shares, for an unbounded time, while the repository lock is held.
 */
export const GIT_OPTIONS: readonly string[] = [
  "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${NULL_DEVICE}`, "-c", "core.sshCommand=false", "-c", "protocol.allow=never",
  "-c", "maintenance.auto=false", "-c", "gc.auto=0",
];
/** Upper bound on index entries hidden by assume-unchanged or skip-worktree flags that a capture clears. */
const MAX_HIDDEN_INDEX_ENTRIES = 100_000;
/** Upper bound on one `git ls-files -z` record (tag and path); longer output means Git is not printing index records. */
const MAX_INDEX_RECORD_BYTES = 1024 * 1024;
const MAX_LS_FILES_STDERR_CHARS = 4096;
const SPACE_BYTE = 0x20;
const UPPER_S_BYTE = 0x53;
const LOWER_A_BYTE = 0x61;
const LOWER_S_BYTE = 0x73;
const LOWER_Z_BYTE = 0x7a;

/** Namespace of the refs that keep dirty-checkout snapshot commits reachable. */
export const SNAPSHOT_REF_PREFIX = "refs/orch/snapshots/";
/** Namespace of the retained pre-apply refs that restore an integration target's working state. */
export const UNDO_REF_PREFIX = "refs/orch/undo/";
/** A snapshot falls back to HEAD rather than copy more untracked (not ignored) files than this, or more bytes. */
export const SNAPSHOT_LIMITS = { maxUntrackedFiles: 5000, maxUntrackedBytes: 64 * 1024 * 1024 } as const;
/** Output bound for the listings a snapshot reads (status, index); larger repositories fail instead of snapshotting partially. */
const SNAPSHOT_LISTING_BYTES = 64 * 1024 * 1024;
/** More gitlinks than this are not inspected one by one; the snapshot falls back instead. */
const SNAPSHOT_MAX_SUBMODULES = 256;
const SNAPSHOT_MESSAGE = "orch: dirty snapshot";
/** Status and diff must not refresh the real index as a side effect: a snapshot leaves it byte-identical. */
const SNAPSHOT_ENV = { GIT_OPTIONAL_LOCKS: "0" } satisfies NodeJS.ProcessEnv;
/** A split index would write a new shared index file into the repository; the temporary index is always whole. */
const SNAPSHOT_CONFIG: readonly string[] = ["-c", "core.splitIndex=false"];
/**
 * A snapshot stores the working bytes as they are: no line-ending conversion while staging, reading or comparing. The
 * executable bit is forced on separately where the file system keeps it (see `tracksExecutableBit`). Conversions that
 * attributes select (`text`, `eol`, `ident`, `working-tree-encoding`) cannot be switched off by config; the captured
 * content is re-hashed instead and any difference falls back (see `capturedContentProblem`).
 */
const SNAPSHOT_FIDELITY_CONFIG: readonly string[] = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.safecrlf=false"];
const FILEMODE_CONFIG: readonly string[] = ["-c", "core.filemode=true"];
const GITLINK_MODE = "160000";
const SYMLINK_MODE = "120000";
const EXECUTABLE_MODE = "100755";
const REGULAR_MODE = "100644";
/** Attribute values that make Git convert content on checkout or check-in, so a snapshot could not reproduce the bytes. */
const CONVERTING_ATTRIBUTES = ["eol", "ident", "working-tree-encoding"] as const;
/** State files of an operation that leaves the index or HEAD mid-way; a snapshot of such a checkout is not taken. */
const IN_PROGRESS_MARKERS = [
  "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG", "sequencer",
] as const;
/** Untracked names that usually hold credentials; a snapshot includes them, so the caller is warned. */
const SECRET_LIKE_NAME = /\.env($|\.)|\.pem$|^id_(rsa|ed25519|ecdsa)/i;
const MAX_REPORTED_PATHS = 10;
/** Upper bound on dependency paths seeded into one worktree, so the manifest stays small. */
const MAX_SEED_PATHS = 64;
/** Upper bound on directory entries inspected in one write-job seed copy; a larger copy is not seeded. */
const MAX_SEED_SCAN_ENTRIES = 200_000;
/** Registry of repositories that hold retained undo refs, next to the locks directory in the state directory. */
const ORCH_REF_REGISTRY_NAME = "orch-ref-repositories.json";
const MAX_REGISTERED_REPOSITORIES = 1000;
/**
 * A repository registered this recently is never evicted to make room (M10): its undo ref is published right after the
 * registration, outside the registry lock, and until then the registry is the only thing that names the repository.
 */
const REGISTRATION_LEASE_MS = 10 * 60 * 1000;
const MAX_REGISTRY_BYTES = 1024 * 1024;
/** Upper bound on the repository's own excludes file copied into a seeded worktree's exclude file. */
const MAX_EXCLUDES_FILE_BYTES = 1024 * 1024;
const CARGO_TARGET_DIR_NAME = "cargo-target";
/** Error codes of a copy-on-write clone the file system cannot make. */
const REFLINK_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL", "ERR_FS_CP_EINVAL"]);

/** Ownership record written next to a worktree at creation; capture adds the commit and tree it produced. */
export interface WorktreeManifest {
  jobId: string;
  gitCommonDir: string;
  path: string;
  branch: string;
  baseCommit: string;
  /** Commit that captured the worker's final state (set by `captureWorktreeArtifact`). */
  resultCommit?: string;
  /** Tree object ID of `resultCommit`. */
  artifactDigest?: string;
  /** The dirty-checkout snapshot the worktree starts from (`baseCommit` is its commit). */
  snapshot?: WorktreeSnapshotInfo;
  /** Repository-relative paths seeded from the source checkout; capture refuses to commit any of them. */
  seededPaths?: string[];
  /** What was put at each seeded path, so cleanup deletes only its own copy or link (never a replaced or tracked file). */
  seeds?: SeedRecord[];
}

/** One seeded path and the file-system identity of the copy or link created there. */
export interface SeedRecord {
  path: string;
  kind: "copy" | "symlink";
  dev: number;
  ino: number;
}

/** Untracked or ignored dependency paths (relative to `sourceRoot`) copied into a new worktree. */
export interface WorktreeSeed {
  paths: readonly string[];
  /** Seeding is as strict as the stricter of this and the job's mode: a symlink is used only when both are readonly. */
  mode?: RunMode;
  /** Directory inside the source checkout the paths are relative to; defaults to its top level. */
  sourceRoot?: string;
}

export interface CreateWorktreeOptions {
  realCwd: string;
  gitTopLevel?: string;
  gitCommonDir?: string;
  relativeCwd?: string;
  isDirty?: boolean;
  jobId: string;
  mode: RunMode;
  baseRef?: string;
  worktreesDir?: string;
  locksDir?: string;
  /** Aborts setup promptly: the lock wait and every Git subprocess stop, and a half-made worktree is rolled back. */
  signal?: AbortSignal;
  /** Called with the worktree path right before it is created, so the caller can reserve it before it is visible. */
  onReserve?: (path: string) => void;
  /**
   * A snapshot (from `snapshotTree`) to start from instead of HEAD. An explicit `baseRef` always wins over it. The
   * commit, tree and parent are re-verified before use.
   */
  snapshotBase?: WorktreeSnapshotInfo;
  /**
   * `defaults.dirty_worktree_snapshot` (opt-in, default false): when the source checkout is dirty and no `baseRef` is
   * given, take a snapshot under the repository lock and start from it. Every fallback condition keeps HEAD with a warning.
   */
  dirtyWorktreeSnapshot?: boolean;
  /** Optional dependency seeding (`defaults.worktree_seed`). */
  worktreeSeed?: WorktreeSeed;
  /**
   * Seed paths the caller already validated with `prepareWorktreeSeed` against this checkout; used instead of
   * `worktreeSeed`. Every path is still re-resolved and re-checked when it is seeded.
   */
  preparedSeed?: PreparedSeed;
}

export type SnapshotFallbackReason =
  | "explicit_base_ref" | "no_head" | "operation_in_progress" | "unmerged_index" | "hidden_tracked_paths" | "dirty_submodules"
  | "filter_attributes" | "too_many_untracked_files" | "untracked_files_too_large" | "changed_during_snapshot"
  | "inspection_failed" | "content_fidelity";

export interface SnapshotTreeOptions {
  locksDir?: string;
  signal?: AbortSignal;
  jobId?: string;
  /** Names the ref `refs/orch/snapshots/<snapshotId>`; a random ID by default. */
  snapshotId?: string;
  /** An explicit base ref: no snapshot is taken (I6). */
  baseRef?: string;
  /** False: the snapshot commit is written but no ref keeps it (a read-only comparison). Default true. */
  createRef?: boolean;
  /** The caller already holds `withRepoLock` for this repository (the lock is not re-entrant). */
  lockHeld?: boolean;
  maxUntrackedFiles?: number;
  maxUntrackedBytes?: number;
  /** Test seam: runs after the preflight size checks and before the working files are staged (`git add -A`). */
  beforeCapture?: () => Promise<void>;
  /** Test seam: runs after the snapshot commit is written and before it is verified against the working tree. */
  beforeVerify?: () => Promise<void>;
}

export type SnapshotTreeResult =
  | {
    ok: true; snapshot: WorktreeSnapshotInfo; cleanHead: boolean; warnings: string[];
    /** Paths `git status` reported as changed (staged, index-only or in the working tree) or untracked when the snapshot was taken. */
    dirtyPaths: string[];
  }
  | { ok: false; fallbackReason: SnapshotFallbackReason; warning: string; warnings: string[] };

export interface WorktreeInspection {
  dirty: boolean;
  diff_stat: string;
  changed_files: string[];
  diff: string;
  has_ignored_files: boolean;
  head_moved: boolean;
  /** Set by `captureWorktreeArtifact`: the commit holding the worker's final state. */
  result_commit?: string;
  /** Set by `captureWorktreeArtifact`: the tree object ID of `result_commit`. */
  artifact_digest?: string;
  /** True when the tracked changes contain binary files; `inspectWorktree` cannot see untracked ones. */
  has_binary_files?: boolean;
  /** Paths Git reported as untracked. */
  untracked_files?: string[];
}

function repoHash(commonDir: string): string {
  return createHash("sha256").update(commonDir).digest("hex").slice(0, 24);
}

function manifestPath(target: string, jobId: string): string {
  return join(dirname(target), ".metadata", jobId, MANIFEST_NAME);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCode(error: unknown, code: string | number): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

interface GitOptions {
  signal?: AbortSignal;
  /** Marks the Git process as part of this job (`ORCH_JOB_ID`), so process-tree cleanup finds what it spawns. */
  jobId?: string;
  /** The command reads or writes working-tree files: every filter configured in the repository is disabled for it. */
  filters?: boolean;
  /** Extra environment variables, applied over the isolated Git environment. */
  env?: NodeJS.ProcessEnv;
  /** `-c name=value` pairs placed before the subcommand, after `GIT_OPTIONS`. */
  config?: readonly string[];
  /** Written to Git's standard input, which is then closed. */
  input?: string | Buffer;
  /** Largest standard output accepted; 4 MiB by default. */
  maxBuffer?: number;
}

async function runGit(cwd: string, args: string[], opts: GitOptions): Promise<string> {
  const invocation = gitInvocation([...GIT_OPTIONS, ...(opts.config ?? []), ...args]);
  const pending = execFileAsync(invocation.command, invocation.args, {
    cwd,
    env: { ...isolatedGitEnvironment(opts.jobId), ...opts.env },
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    signal: opts.signal,
    windowsHide: true,
  });
  let inputError: unknown;
  if (opts.input !== undefined) {
    // Git may exit before it reads all of its input; its exit status then reports the failure, not the broken pipe.
    pending.child.stdin?.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") inputError = error; });
    pending.child.stdin?.end(opts.input);
  }
  const { stdout } = await pending;
  if (inputError !== undefined) throw inputError;
  return stdout;
}

/** The repository's own filters (included and worktree config too), blanked; system and global config are ignored. */
export async function localFilterOverrides(cwd: string, opts: GitOptions = {}): Promise<string[]> {
  return filterOverrides(cwd, { signal: opts.signal, jobId: opts.jobId });
}

async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<string> {
  const overrides = opts.filters ? await localFilterOverrides(cwd, opts) : [];
  return runGit(cwd, [...overrides, ...args], opts);
}

interface HiddenIndexEntry {
  path: string;
  /** Git does not compare the working-tree file with the index (`git update-index --assume-unchanged`). */
  assumeUnchanged: boolean;
  /** Git treats the working-tree file as absent (`git update-index --skip-worktree`, or a sparse-checkout exclusion). */
  skipWorktree: boolean;
}

/**
 * Tracked entries whose working-tree file Git does not look at. `git ls-files -v` tags an assume-unchanged entry with a
 * lowercase letter and a skip-worktree entry with `S` (`s` when it is both): the same detection `hiddenTrackedPaths` in
 * integrate.ts applies to an integration target. The listing is streamed and only entries `keep` accepts are kept, so a
 * large index costs no memory; listing stops once `limit` entries are kept, and keeping more than
 * `MAX_HIDDEN_INDEX_ENTRIES` fails instead of returning a partial list.
 */
async function hiddenIndexEntries(
  cwd: string, opts: GitOptions, keep: (entry: HiddenIndexEntry) => boolean, limit = Number.POSITIVE_INFINITY,
): Promise<HiddenIndexEntry[]> {
  const invocation = gitInvocation([...GIT_OPTIONS, ...(opts.config ?? []), "ls-files", "-v", "-z"]);
  const child = spawn(invocation.command, invocation.args, {
    cwd,
    env: isolatedGitEnvironment(opts.jobId),
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    signal: opts.signal,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entries: HiddenIndexEntry[] = [];
  let pending: Buffer = Buffer.alloc(0);
  let stopped: "limit" | "overflow" | "record" | undefined;
  let stderr = "";
  const stop = (reason: NonNullable<typeof stopped>): void => {
    stopped = reason;
    child.kill("SIGKILL");
  };
  child.stdout.on("data", (chunk: Buffer) => {
    if (stopped) return;
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = data.indexOf(0, start); end !== -1; start = end + 1, end = data.indexOf(0, start)) {
      const tag = data[start];
      const lowercase = tag >= LOWER_A_BYTE && tag <= LOWER_Z_BYTE;
      if (end - start < 2 || data[start + 1] !== SPACE_BYTE || (!lowercase && tag !== UPPER_S_BYTE)) continue;
      const entry = {
        path: data.toString("utf8", start + 2, end), assumeUnchanged: lowercase, skipWorktree: tag === UPPER_S_BYTE || tag === LOWER_S_BYTE,
      };
      if (!keep(entry)) continue;
      if (entries.length >= MAX_HIDDEN_INDEX_ENTRIES) return stop("overflow");
      entries.push(entry);
      if (entries.length >= limit) return stop("limit");
    }
    pending = data.subarray(start);
    if (pending.length > MAX_INDEX_RECORD_BYTES) stop("record");
  });
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-MAX_LS_FILES_STDERR_CHARS); });
  await new Promise<void>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (stopped === "limit") resolveExit();
      else if (stopped === "overflow") reject(new Error(`More than ${MAX_HIDDEN_INDEX_ENTRIES} tracked files are hidden by index flags.`));
      else if (stopped === "record") reject(new Error("git ls-files returned an index record that is too long."));
      else if (code === 0) resolveExit();
      else reject(new Error(`git ls-files failed: ${stderr.trim() || code || "terminated"}`));
    });
  });
  return entries;
}

/** True when the index path exists in the worktree (as any file type, without following a symlink). */
function presentInWorktree(root: string, indexPath: string): boolean {
  try {
    lstatSync(join(root, indexPath));
    return true;
  } catch {
    return false;
  }
}

async function isSparseCheckout(cwd: string, opts: GitOptions): Promise<boolean> {
  try {
    return stripLineEnd(await git(cwd, ["config", "--bool", "--get", "core.sparseCheckout"], opts)) === "true";
  } catch (error) {
    if (hasCode(error, 1)) return false;
    throw error;
  }
}

/**
 * Clears the assume-unchanged and skip-worktree flags of tracked files, so that `status` and `add -A` see each file as it
 * is: a worker cannot keep an edit out of its captured result by flagging the file. In a sparse checkout, skip-worktree
 * marks the files the sparse patterns exclude, which are absent from the worktree; clearing it would capture them all as
 * deletions, so there only assume-unchanged is cleared and Git itself clears skip-worktree from files that are present
 * (the caller forces `sparse.expectFilesOutsideOfPatterns=false` for that). The flags are not restored afterwards:
 * whatever they hid is part of the captured commit.
 */
async function revealHiddenEdits(cwd: string, opts: GitOptions): Promise<void> {
  const sparse = await isSparseCheckout(cwd, opts);
  const hidden = await hiddenIndexEntries(cwd, opts, (entry) => entry.assumeUnchanged || (entry.skipWorktree && !sparse));
  // One `update-index` call applies only one of the two flag options, so each flag is cleared by its own call.
  const assumed = hidden.filter((entry) => entry.assumeUnchanged);
  const skipped = sparse ? [] : hidden.filter((entry) => entry.skipWorktree);
  for (const [flag, entries] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) {
    if (entries.length === 0) continue;
    await git(cwd, ["update-index", "-z", flag, "--stdin"], { ...opts, input: entries.map(({ path }) => `${path}\0`).join("") });
  }
}

/**
 * True when `dir` keeps the owner-executable bit a file is given, which Git's `core.filemode` assumes. A file system
 * without POSIX modes reports one fixed mode; forcing `core.filemode=true` there would capture a mode change on every
 * file, so it then falls back to the repository's own setting. Never true on Windows, where Git does not track the bit.
 */
async function tracksExecutableBit(dir: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const probe = join(dir, `.mode-probe-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx", mode: 0o600 });
    await chmod(probe, 0o700);
    const executable = ((await lstat(probe)).mode & 0o100) !== 0;
    await chmod(probe, 0o600);
    return executable && ((await lstat(probe)).mode & 0o100) === 0;
  } catch {
    return false; // The probe could not run; the repository's own core.filemode then decides, as it did before.
  } finally {
    await unlink(probe).catch(() => {});
  }
}

/**
 * Config for the calls that read the worker's files during capture: a mode-only change (`chmod +x`) is captured even when
 * the repository sets `core.filemode=false` (common for a checkout on a Windows drive), and skip-worktree cannot hide a
 * file present in a sparse checkout.
 */
async function captureConfig(probeDir: string): Promise<string[]> {
  return [
    "-c", "sparse.expectFilesOutsideOfPatterns=false",
    ...(await tracksExecutableBit(probeDir) ? FILEMODE_CONFIG : []),
  ];
}

/**
 * M2a: Git settings that keep bytes exactly as they are (no line-ending conversion on checkout or check-in, the
 * executable bit where the file system keeps it). A snapshot-based worktree is checked out, inspected and captured with
 * them, whatever `core.autocrlf` the repository or the user's global config sets: an LF-only snapshot blob is never
 * rewritten to CRLF on checkout, and a worker's CRLF bytes are never rewritten to LF at capture.
 */
async function byteExactConfig(probeDir: string): Promise<string[]> {
  return [...SNAPSHOT_FIDELITY_CONFIG, ...(await tracksExecutableBit(probeDir) ? FILEMODE_CONFIG : [])];
}

/** A lock without a readable owner PID is stale after this long. */
const LEGACY_LOCK_AGE_MS = 60_000;
const STALE_TOMBSTONE_SUFFIX = "stale";

interface RepoLockOwner { pid?: number; token?: string }

async function readLockOwner(path: string): Promise<RepoLockOwner | undefined> {
  try {
    const parsed = JSON.parse((await readFile(path, "utf8")).trim()) as { pid?: unknown; token?: unknown };
    return {
      ...(typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? { pid: parsed.pid } : {}),
      ...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
    };
  } catch {
    return undefined; // Empty, partial or legacy content: the owner is unknown.
  }
}

/**
 * A lock is stale when its owner process is gone. A live owner is never robbed, however old the lock is: the holder
 * would otherwise lose it in the middle of a Git operation. Only a lock with no readable owner falls back to its age.
 */
async function isStaleRepoLock(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path);
    const owner = await readLockOwner(path);
    if (owner?.pid !== undefined) {
      try {
        process.kill(owner.pid, 0);
        return false;
      } catch (error) {
        return hasCode(error, "ESRCH");
      }
    }
    return Date.now() - stats.mtimeMs > LEGACY_LOCK_AGE_MS;
  } catch {
    return false;
  }
}

/**
 * Takes over a lock that looked stale. The lock is first renamed to a unique tombstone, which only one contender can
 * win, and is deleted only after the tombstone is verified stale again: between the caller's check and the rename the
 * owner may have been replaced by a live one, whose lock is then put back instead of being destroyed.
 * Returns true when a stale lock was removed (or was already gone).
 */
export async function removeStaleRepoLock(path: string): Promise<boolean> {
  const tombstone = `${path}.${randomUUID()}.${STALE_TOMBSTONE_SUFFIX}`;
  try {
    await rename(path, tombstone);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return true;
    throw error;
  }
  if (await isStaleRepoLock(tombstone)) {
    await unlink(tombstone).catch(() => {});
    return true;
  }
  // A live lock was moved by mistake; link() refuses to overwrite a lock another contender created meanwhile.
  try {
    await link(tombstone, path);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  await unlink(tombstone).catch(() => {});
  return false;
}

/** Deletes the lock file only while it still holds our token and is still our file, never another process's lock. */
async function releaseRepoLock(lock: Awaited<ReturnType<typeof open>>, path: string, token: string): Promise<void> {
  try {
    const [onDisk, mine] = await Promise.all([stat(path), lock.stat()]);
    if (onDisk.ino === mine.ino && onDisk.dev === mine.dev && (await readLockOwner(path))?.token === token) {
      await unlink(path).catch(() => {});
    }
  } catch {
    // The lock file is already gone or was replaced; there is nothing of ours left to delete.
  } finally {
    await lock.close().catch(() => {});
  }
}

export async function withRepoLock<T>(
  commonDir: string, locksDir: string, action: () => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const path = join(locksDir, `${repoHash(commonDir)}.lock`);
  const deadline = performance.now() + LOCK_WAIT_MS;
  const token = randomUUID();
  let lock;
  for (;;) {
    signal?.throwIfAborted();
    try {
      lock = await open(path, "wx", 0o600);
      try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, token, created_at: Date.now() }));
      } catch (writeError) {
        await lock.close();
        await unlink(path).catch(() => {});
        throw writeError;
      }
      break;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      if (await isStaleRepoLock(path) && await removeStaleRepoLock(path)) continue;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for worktree lock ${path}.`);
      await setTimeout(Math.min(LOCK_POLL_MS, remaining), undefined, { signal });
    }
  }

  try {
    signal?.throwIfAborted();
    return await action();
  } finally {
    await releaseRepoLock(lock, path, token);
  }
}

async function resolveStoragePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT") || dirname(path) === path) throw error;
    return join(await resolveStoragePath(dirname(path)), basename(path));
  }
}

async function createPrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (await realpath(path) !== path) throw new Error(`Unexpected symbolic link in worktree storage: ${path}.`);
}

/** Drops the one line ending Git prints after a path: `\n`, or `\r\n` where Git runs with CRLF output. */
function stripLineEnd(output: string): string {
  return output.replace(/\r?\n$/, "");
}

async function verifyCheckout(cwd: string, commonDir: string, opts: GitOptions = {}): Promise<void> {
  const [top, common] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"], opts),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], opts),
  ]);
  if (await realpath(stripLineEnd(top)) !== cwd || await realpath(stripLineEnd(common)) !== commonDir) {
    throw new Error("Checkout does not belong to the expected Git repository.");
  }
}

const WORKTREE_LIST_PREFIX = "worktree ";

/**
 * Paths Git lists for the repository, normalized the way `target` is (absolute, native separators) so a Windows
 * `C:/x/y` listing equals `C:\x\y`; the real path is added too when the listed one is a link.
 */
async function registeredWorktreePaths(commonDir: string, opts: GitOptions = {}): Promise<Set<string>> {
  const output = await git(commonDir, ["--git-dir", commonDir, "worktree", "list", "--porcelain", "-z"], opts);
  const paths = new Set<string>();
  for (const entry of output.split("\0\0")) {
    const first = entry.split("\0", 1)[0];
    if (!first.startsWith(WORKTREE_LIST_PREFIX)) continue;
    const listed = resolve(first.slice(WORKTREE_LIST_PREFIX.length));
    paths.add(listed);
    try {
      paths.add(await realpath(listed));
    } catch {
      // A missing or unreadable listed path simply keeps its lexical form.
    }
  }
  return paths;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function deleteBranch(
  commonDir: string, branch: string, baseCommit: string, force: boolean, jobId?: string,
): Promise<void> {
  if (branch === DETACHED_BRANCH) return;
  const repo = ["--git-dir", commonDir];
  const opts: GitOptions = { jobId };
  try {
    await git(commonDir, [...repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], opts);
  } catch (error) {
    if (hasCode(error, 1)) return;
    throw error;
  }
  if (force) {
    await git(commonDir, [...repo, "branch", "-D", "--", branch], opts);
  } else {
    // Atomic delete only if the temporary branch still points at its original base commit (works even for unmerged base_ref).
    await git(commonDir, [...repo, "update-ref", "-d", `refs/heads/${branch}`, baseCommit], opts);
  }
}

function snapshotFallback(fallbackReason: SnapshotFallbackReason, warning: string, warnings: string[] = []): SnapshotTreeResult {
  return { ok: false, fallbackReason, warning, warnings };
}

function quotedPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_REPORTED_PATHS).map((path) => JSON.stringify(path)).join(", ");
  return paths.length > MAX_REPORTED_PATHS ? `${shown} and ${paths.length - MAX_REPORTED_PATHS} more` : shown;
}

/** The first state file of an unfinished merge, rebase, cherry-pick, revert or bisect, looked up worktree-aware. */
async function operationInProgress(top: string, opts: GitOptions): Promise<string | undefined> {
  const output = await git(top, [
    "rev-parse", "--path-format=absolute", ...IN_PROGRESS_MARKERS.flatMap((marker) => ["--git-path", marker]),
  ], opts);
  const paths = output.split(/\r?\n/).filter(Boolean);
  if (paths.length !== IN_PROGRESS_MARKERS.length) throw new Error("git rev-parse returned an unexpected path list.");
  for (const [index, path] of paths.entries()) {
    if (await pathExists(path)) return IN_PROGRESS_MARKERS[index];
  }
  return undefined;
}

/** `git diff-tree` / `diff-index` `--raw -z` records: `:<old mode> <new mode> <old id> <new id> <status>` then the path. */
interface RawDiffEntry {
  oldMode: string;
  newMode: string;
  newOid: string;
  status: string;
  path: string;
}

function readRawDiff(output: string): RawDiffEntry[] {
  const fields = output.split("\0");
  const entries: RawDiffEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const meta = fields[index];
    if (!meta) break;
    const [oldMode, newMode, , newOid, status] = meta.slice(1).split(" ");
    if (!meta.startsWith(":") || !newOid || !status) throw new Error("Git returned an unexpected raw diff record.");
    entries.push({ oldMode, newMode, newOid, status, path: fields[index + 1] });
  }
  return entries;
}

/** Nesting deeper than this, or more nested checkouts than `MAX_NESTED_SUBMODULES` below one submodule, count as changed. */
const MAX_SUBMODULE_DEPTH = 8;
const MAX_NESTED_SUBMODULES = 64;

/** Gitlinks (mode 160000) of the index of the checkout at `cwd`. */
async function indexGitlinks(cwd: string, opts: GitOptions): Promise<{ oid: string; path: string }[]> {
  const records = (await git(cwd, ["ls-files", "--stage", "-z"], { ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES })).split("\0");
  return records.filter((record) => record.startsWith(`${GITLINK_MODE} `)).map((record) => ({
    oid: record.slice(7, record.indexOf(" ", 7)), path: record.slice(record.indexOf("\t") + 1),
  }));
}

interface SubmoduleWalk {
  visited: number;
  /** Canonical paths of the checkouts already inspected, so a link cycle ends the walk. */
  seen: Set<string>;
}

/**
 * M3: true when the submodule checkout at `checkout` is not exactly the commit `expected`: another HEAD, changes inside it,
 * a gitlink inside it staged differently, or (recursively, bounded in depth and count, cycle-safe) any of those in a nested
 * initialized submodule. `status --ignore-submodules=all` cannot see inside a nested submodule, so each level is inspected
 * with its own filter-free settings. A walk that cannot be completed within its bounds counts as changed.
 */
async function submoduleChanged(
  checkout: string, expected: string, depth: number, walk: SubmoduleWalk, opts: GitOptions,
): Promise<boolean> {
  if (depth > MAX_SUBMODULE_DEPTH || ++walk.visited > MAX_NESTED_SUBMODULES) return true;
  const real = await realpath(checkout);
  if (walk.seen.has(real)) return true;
  walk.seen.add(real);
  const [subHead, subStatus] = await Promise.all([
    git(checkout, ["rev-parse", "--verify", "HEAD"], opts),
    git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", IGNORE_SUBMODULES], { ...opts, filters: true }),
  ]);
  const head = subHead.trim();
  if (head !== expected || subStatus.length > 0) return true;
  const staged = readRawDiff(await git(checkout, [
    "diff-index", "--cached", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=dirty", head, "--",
  ], { ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES }));
  if (staged.some((entry) => entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE)) return true;
  for (const nested of await indexGitlinks(checkout, opts)) {
    const nestedCheckout = join(checkout, nested.path);
    if (await pathExists(join(nestedCheckout, ".git")) && await submoduleChanged(nestedCheckout, nested.oid, depth + 1, walk, opts)) {
      return true;
    }
  }
  return false;
}

/**
 * Gitlinks whose state a snapshot could not record faithfully: staged differently from HEAD (changed, added or deleted),
 * checked out at another commit, or with changes inside the submodule or any submodule nested in it. Each submodule is
 * inspected with its own filters blanked, never by a recursive status that would run a submodule's configured commands.
 */
async function dirtySubmodules(top: string, head: string, opts: GitOptions): Promise<string[]> {
  // HEAD against the real index only (`--cached` never looks at a submodule's files): a staged gitlink deletion has no
  // index entry left for the loop below to see.
  const staged = readRawDiff(await git(top, [
    "diff-index", "--cached", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=dirty", head, "--",
  ], { ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES }));
  const dirty = staged.filter((entry) => entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE).map(({ path }) => path);
  if (dirty.length > 0) return dirty;
  const gitlinks = await indexGitlinks(top, opts);
  if (gitlinks.length > SNAPSHOT_MAX_SUBMODULES) return gitlinks.map(({ path }) => path);
  for (const { oid, path } of gitlinks) {
    let headOid: string | undefined;
    try {
      headOid = (await git(top, ["rev-parse", "--verify", "--quiet", `HEAD:${path}`], opts)).trim();
    } catch (error) {
      if (!hasCode(error, 1)) throw error;
    }
    const checkout = join(top, path);
    if (headOid !== oid) dirty.push(path);
    else if (await pathExists(join(checkout, ".git")) && await submoduleChanged(checkout, oid, 1, { visited: 0, seen: new Set() }, opts)) {
      dirty.push(path);
    }
  }
  return dirty;
}

/**
 * Paths whose attributes a snapshot cannot honor: `filtered` have a `filter` (Git LFS and other clean/smudge filters),
 * `converted` have `eol=crlf`, `ident` or `working-tree-encoding`, which change the bytes on checkout or check-in.
 */
async function attributeProblems(
  top: string, paths: readonly string[], opts: GitOptions,
): Promise<{ filtered: string[]; converted: string[] }> {
  if (paths.length === 0) return { filtered: [], converted: [] };
  const output = await git(top, ["--literal-pathspecs", "check-attr", "-z", "--stdin", "filter", ...CONVERTING_ATTRIBUTES], {
    ...opts, input: paths.map((path) => `${path}\0`).join(""), maxBuffer: SNAPSHOT_LISTING_BYTES,
  });
  const filtered = new Set<string>();
  const converted = new Set<string>();
  for (const [path, attribute, value] of readCheckAttr(output)) {
    if (value === "unspecified" || value === "unset") continue;
    if (attribute === "filter") filtered.add(path);
    else if (attribute !== "eol" || value === "crlf") converted.add(path);
  }
  return { filtered: [...filtered], converted: [...converted] };
}

/** `git check-attr -z` output as `[path, attribute, value]` triples. */
function readCheckAttr(output: string): [string, string, string][] {
  const fields = output.split("\0");
  const triples: [string, string, string][] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) triples.push([fields[index], fields[index + 1], fields[index + 2]]);
  return triples;
}

/** I5: the snapshot commit holds exactly the working state; a file changed or added meanwhile fails the check. */
async function matchesWorkingTree(top: string, commit: string, indexOpts: GitOptions): Promise<boolean> {
  try {
    await git(top, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, commit, "--"], indexOpts);
  } catch (error) {
    if (hasCode(error, 1)) return false;
    throw error;
  }
  const added = await git(top, ["ls-files", "--others", "--exclude-standard", "-z"], { ...indexOpts, maxBuffer: SNAPSHOT_LISTING_BYTES });
  return added.length === 0;
}

/**
 * Explicit author and committer dates for the commits behind orchestrator refs: an inherited `GIT_COMMITTER_DATE` would
 * back-date the commit, and retention would then delete its ref at once.
 */
export function commitDateEnv(now = new Date()): NodeJS.ProcessEnv {
  const date = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
}

type SnapshotProblem = { reason: SnapshotFallbackReason; warning: string };

/**
 * M4: the paths `git add -A` will write new blobs for, judged BEFORE it runs, so an oversized capture never fills the
 * object store every worktree shares: untracked files as `git status` lists them (nested checkouts, any unreadable path
 * fails) and staged additions, including intent-to-add entries and staged files that grew on disk since they were staged
 * (the blob is the file as it is now). A staged addition deleted from the working tree is simply not captured.
 */
async function newFilesProblem(
  top: string, untracked: readonly string[], added: readonly string[], maxFiles: number, maxBytes: number,
): Promise<SnapshotProblem | undefined> {
  const nested = untracked.filter((path) => path.endsWith("/"));
  if (nested.length > 0) {
    return { reason: "dirty_submodules", warning: `Untracked nested Git checkouts cannot be recorded by a snapshot: ${quotedPaths(nested)}.` };
  }
  const newPaths = [...new Set([...untracked, ...added])];
  const stagedOnly = new Set(added);
  for (const path of untracked) stagedOnly.delete(path);
  // Only paths that exist on disk count (M4): `git add -A` drops a staged addition deleted from the working tree. The loop
  // stops at the cap, so a huge listing is not inspected path by path.
  let files = 0;
  let bytes = 0;
  for (const path of newPaths) {
    let info;
    try {
      info = await lstat(join(top, path));
    } catch (error) {
      if (stagedOnly.has(path) && hasCode(error, "ENOENT")) continue;
      return { reason: "inspection_failed", warning: `New file ${JSON.stringify(path)} could not be inspected: ${errorMessage(error)}` };
    }
    if (!info.isFile() && !info.isSymbolicLink()) {
      return { reason: "inspection_failed", warning: `New path ${JSON.stringify(path)} is neither a file nor a symbolic link.` };
    }
    if (++files > maxFiles) {
      return { reason: "too_many_untracked_files", warning: `More than ${maxFiles} new files would be captured.` };
    }
    bytes += info.size;
    if (bytes > maxBytes) return { reason: "untracked_files_too_large", warning: `New files exceed ${maxBytes} bytes.` };
  }
  return undefined;
}

/** Sizes of blobs in the object store, in the order given. */
async function blobSizes(top: string, oids: readonly string[], opts: GitOptions): Promise<number[]> {
  if (oids.length === 0) return [];
  const output = await git(top, ["cat-file", "--batch-check=%(objectsize)"], {
    ...opts, input: oids.map((oid) => `${oid}\n`).join(""), maxBuffer: SNAPSHOT_LISTING_BYTES,
  });
  const sizes = output.split(/\r?\n/).filter(Boolean).map(Number);
  if (sizes.length !== oids.length || sizes.some((size) => !Number.isSafeInteger(size) || size < 0)) {
    throw new Error("git cat-file returned unexpected object sizes.");
  }
  return sizes;
}

/**
 * Re-hashes every captured path from its working file without any conversion (`hash-object --no-filters`, a symbolic
 * link by its target) and compares blob and mode with what the snapshot tree holds: a conversion an attribute applied,
 * or a mode Git did not record, makes the snapshot differ from the working bytes.
 */
async function capturedContentProblem(
  top: string, entries: readonly RawDiffEntry[], modeBits: boolean, opts: GitOptions,
): Promise<SnapshotProblem | undefined> {
  const mismatched: string[] = [];
  const files: RawDiffEntry[] = [];
  for (const entry of entries) {
    if (/[\r\n]/.test(entry.path)) {
      return { reason: "inspection_failed", warning: `Path ${JSON.stringify(entry.path)} contains a line break and cannot be verified.` };
    }
    const full = join(top, entry.path);
    let info;
    try {
      info = await lstat(full);
    } catch (error) {
      return { reason: "inspection_failed", warning: `Captured path ${JSON.stringify(entry.path)} could not be inspected: ${errorMessage(error)}` };
    }
    if (info.isSymbolicLink()) {
      const oid = (await git(top, ["hash-object", "--stdin"], { ...opts, input: await readlink(full, { encoding: "buffer" }) })).trim();
      if (entry.newMode !== SYMLINK_MODE || oid !== entry.newOid) mismatched.push(entry.path);
    } else if (!info.isFile()) {
      mismatched.push(entry.path);
    } else {
      const expectedMode = (info.mode & 0o100) !== 0 ? EXECUTABLE_MODE : REGULAR_MODE;
      if (modeBits ? entry.newMode !== expectedMode : entry.newMode !== EXECUTABLE_MODE && entry.newMode !== REGULAR_MODE) {
        mismatched.push(entry.path);
      } else {
        files.push(entry);
      }
    }
  }
  if (files.length > 0) {
    const hashed = (await git(top, ["hash-object", "--no-filters", "--stdin-paths"], {
      ...opts, input: files.map(({ path }) => `${path}\n`).join(""), maxBuffer: SNAPSHOT_LISTING_BYTES,
    })).split(/\r?\n/).filter(Boolean);
    if (hashed.length !== files.length) throw new Error("git hash-object returned an unexpected number of object IDs.");
    for (const [index, entry] of files.entries()) if (hashed[index] !== entry.newOid) mismatched.push(entry.path);
  }
  if (mismatched.length === 0) return undefined;
  return {
    reason: "content_fidelity",
    warning: `The snapshot could not keep the exact working bytes or file mode of ${quotedPaths(mismatched)} ` +
      "(line-ending, ident or encoding conversion, or a mode Git does not record).",
  };
}

/** The non-gitlink entries of the snapshot's temporary index, as raw diff records (`newOid` is the stored blob). */
async function trackedEntries(top: string, indexOpts: GitOptions): Promise<RawDiffEntry[]> {
  const records = (await git(top, ["ls-files", "--stage", "-z"], { ...indexOpts, maxBuffer: SNAPSHOT_LISTING_BYTES })).split("\0");
  const entries: RawDiffEntry[] = [];
  for (const record of records) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, oid] = record.slice(0, tab).split(" ");
    if (mode === GITLINK_MODE) continue;
    entries.push({ oldMode: mode, newMode: mode, newOid: oid, status: "M", path: record.slice(tab + 1) });
  }
  return entries;
}

/** Attributes that may make Git store other bytes than the working file holds, or the reverse. */
const CONTENT_ATTRIBUTES = ["text", "eol", "ident", "working-tree-encoding", "filter"] as const;
/** Attributes that rewrite bytes beyond line endings: such a file is verified whatever its line endings are. */
const BYTE_REWRITING_ATTRIBUTES: ReadonlySet<string> = new Set(["ident", "working-tree-encoding", "filter"]);
/** `git ls-files --eol` working-tree classes in which a line-ending normalization can hide a difference. */
const LINE_ENDING_RISK_CLASSES: ReadonlySet<string> = new Set(["crlf", "mixed", "-text"]);

/**
 * M2b: tracked entries of the snapshot index whose attributes (`text`, `eol`, `ident`, `working-tree-encoding`, `filter`)
 * may have let Git keep the old blob for different working bytes. A plain `git add` of a CRLF file under `text` stores
 * HEAD's LF blob and refreshes the index stat data, so the path vanishes from `git status` and from the tree diff; the
 * raw working bytes of these paths are therefore verified independently of both. A line-ending-only attribute needs
 * checking just for files whose working copy has CRLF (or cannot be classified); `text=auto` leaves binary files alone.
 */
async function attributeAffectedEntries(
  top: string, tracked: readonly RawDiffEntry[], indexOpts: GitOptions, opts: GitOptions,
): Promise<RawDiffEntry[]> {
  if (tracked.length === 0) return [];
  const attributes = new Map<string, Map<string, string>>();
  const attrOutput = await git(top, ["--literal-pathspecs", "check-attr", "-z", "--stdin", ...CONTENT_ATTRIBUTES], {
    ...opts, input: tracked.map(({ path }) => `${path}\0`).join(""), maxBuffer: SNAPSHOT_LISTING_BYTES,
  });
  for (const [path, attribute, value] of readCheckAttr(attrOutput)) {
    if (value === "unspecified" || value === "unset") continue;
    const perPath = attributes.get(path) ?? new Map<string, string>();
    perPath.set(attribute, value);
    attributes.set(path, perPath);
  }
  if (attributes.size === 0) return [];
  const workingClass = new Map<string, string>();
  const eolOutput = await git(top, ["ls-files", "--eol", "-z"], { ...indexOpts, maxBuffer: SNAPSHOT_LISTING_BYTES });
  for (const record of eolOutput.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab >= 0) workingClass.set(record.slice(tab + 1), /\bw\/(\S*)/.exec(record.slice(0, tab))?.[1] ?? "");
  }
  return tracked.filter(({ path }) => {
    const values = attributes.get(path);
    if (values === undefined) return false;
    if ([...values.keys()].some((attribute) => BYTE_REWRITING_ATTRIBUTES.has(attribute))) return true;
    const working = workingClass.get(path) ?? "";
    // `text=auto` converts only what it detects as text; an explicit `text` or `eol` also converts what looks binary.
    return values.get("text") === "auto" ? working === "crlf" || working === "mixed" : LINE_ENDING_RISK_CLASSES.has(working);
  });
}

/**
 * Checks the FINAL snapshot tree, i.e. exactly what `git add -A` put into the temporary index, against HEAD (M2b, M3, M4):
 * no gitlink (a submodule change or an untracked nested checkout `add` turned into one), no filter or converting
 * attribute, the count and byte caps over the added paths, and byte and mode fidelity of every captured path and of every
 * path `status` reported as changed, even one whose stored blob equals HEAD's (so `tree === headTree` proves nothing).
 */
async function capturedTreeProblem(
  top: string, headTree: string, tree: string, limits: { maxFiles: number; maxBytes: number; modeBits: boolean },
  opts: GitOptions, reported: { paths: readonly string[]; indexOpts: GitOptions },
): Promise<SnapshotProblem | undefined> {
  const entries = readRawDiff(await git(top, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", headTree, tree], {
    ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES,
  }));
  const gitlinks = entries.filter((entry) => entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE);
  if (gitlinks.length > 0) {
    return { reason: "dirty_submodules", warning: `Submodules or nested Git checkouts would be captured: ${quotedPaths(gitlinks.map(({ path }) => path))}.` };
  }
  const { filtered, converted } = await attributeProblems(top, entries.map(({ path }) => path), opts);
  if (filtered.length > 0) {
    return { reason: "filter_attributes", warning: `Changed paths use a Git filter such as LFS: ${quotedPaths(filtered)}.` };
  }
  if (converted.length > 0) {
    return { reason: "content_fidelity", warning: `Changed paths use eol=crlf, ident or working-tree-encoding: ${quotedPaths(converted)}.` };
  }
  const added = entries.filter((entry) => entry.status === "A");
  if (added.length > limits.maxFiles) {
    return { reason: "too_many_untracked_files", warning: `More than ${limits.maxFiles} new files would be captured (${added.length}).` };
  }
  const bytes = (await blobSizes(top, added.map(({ newOid }) => newOid), opts)).reduce((sum, size) => sum + size, 0);
  if (bytes > limits.maxBytes) {
    return { reason: "untracked_files_too_large", warning: `New files would capture more than ${limits.maxBytes} bytes.` };
  }
  // Paths `status` reported as changed (their stored blob may equal HEAD's after an attribute normalized the bytes) and
  // tracked paths an attribute could have normalized without `status` noticing (M2b) are verified against the raw bytes too.
  const tracked = await trackedEntries(top, reported.indexOpts);
  const listed = new Set(entries.map(({ path }) => path));
  const verified = entries.filter((entry) => entry.status !== "D");
  const reportedPaths = new Set(reported.paths.filter((path) => !path.endsWith("/") && !listed.has(path)));
  verified.push(...tracked.filter(({ path }) => reportedPaths.has(path)));
  const checked = new Set([...listed, ...reportedPaths]);
  verified.push(...(await attributeAffectedEntries(top, tracked, reported.indexOpts, opts)).filter(({ path }) => !checked.has(path)));
  return capturedContentProblem(top, verified, limits.modeBits, opts);
}

/**
 * Moves the loose objects and packs of a private object directory into the shared one. Objects are content-addressed, so
 * one that already exists is kept as it is; each file arrives under a temporary name and is linked into place, and a pack's
 * index goes last, so no reader sees a half-copied object.
 */
async function promoteObjects(privateDir: string, sharedDir: string): Promise<void> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(relative(privateDir, path));
    }
  };
  await walk(privateDir);
  files.sort((left, right) => Number(left.endsWith(".idx")) - Number(right.endsWith(".idx")));
  for (const file of files) {
    const destination = join(sharedDir, file);
    await mkdir(dirname(destination), { recursive: true });
    const temp = join(dirname(destination), `tmp_obj_${randomUUID()}`);
    try {
      await copyFile(join(privateDir, file), temp, constants.COPYFILE_EXCL);
      await link(temp, destination);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
}

async function snapshotLocked(top: string, snapshotId: string, options: SnapshotTreeOptions): Promise<SnapshotTreeResult> {
  const plainOpts: GitOptions = { signal: options.signal, jobId: options.jobId, env: SNAPSHOT_ENV, config: SNAPSHOT_CONFIG };
  let head: string;
  try {
    head = (await git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], plainOpts)).trim();
  } catch (error) {
    if (hasCode(error, 1)) return snapshotFallback("no_head", "The source checkout has no HEAD commit to snapshot from.");
    throw error;
  }
  const headTree = (await git(top, ["rev-parse", "--verify", `${head}^{tree}`], plainOpts)).trim();
  if (!GIT_OBJECT_ID.test(head) || !GIT_OBJECT_ID.test(headTree)) throw new Error("Git returned an invalid HEAD commit.");
  // The mode probe runs in the repository's own Git directory, on the file system the working files live on.
  const gitDir = stripLineEnd(await git(top, ["rev-parse", "--path-format=absolute", "--git-dir"], plainOpts));
  const modeBits = await tracksExecutableBit(gitDir);
  const opts: GitOptions = {
    ...plainOpts, config: [...SNAPSHOT_CONFIG, ...SNAPSHOT_FIDELITY_CONFIG, ...(modeBits ? FILEMODE_CONFIG : [])],
  };
  const fileOpts: GitOptions = { ...opts, filters: true };

  // I4: every condition a snapshot could not record faithfully is a fallback, never a partial snapshot.
  const operation = await operationInProgress(top, opts);
  if (operation) {
    return snapshotFallback("operation_in_progress", `A merge, rebase, cherry-pick, revert or bisect is in progress (${operation}).`);
  }
  if ((await git(top, ["ls-files", "--unmerged", "-z"], { ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES })).length > 0) {
    return snapshotFallback("unmerged_index", "The source checkout has unmerged index entries.");
  }
  if ((await hiddenIndexEntries(top, opts, () => true, 1)).length > 0) {
    return snapshotFallback("hidden_tracked_paths", "Tracked files are hidden by skip-worktree or assume-unchanged flags.");
  }
  const submodules = await dirtySubmodules(top, head, opts);
  if (submodules.length > 0) {
    return snapshotFallback("dirty_submodules", `Submodules have changes a snapshot cannot record: ${quotedPaths(submodules)}.`);
  }
  const status = readStatus(await git(top, [
    "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", IGNORE_SUBMODULES,
  ], { ...fileOpts, maxBuffer: SNAPSHOT_LISTING_BYTES }));
  const { filtered } = await attributeProblems(top, status.changed, opts);
  if (filtered.length > 0) {
    return snapshotFallback("filter_attributes", `Changed paths use a Git filter such as LFS: ${quotedPaths(filtered)}.`);
  }
  const maxFiles = options.maxUntrackedFiles ?? SNAPSHOT_LIMITS.maxUntrackedFiles;
  const maxBytes = options.maxUntrackedBytes ?? SNAPSHOT_LIMITS.maxUntrackedBytes;
  // A cheap first pass over what status lists, before any blob is written; the final tree is checked again below.
  const untracked = await newFilesProblem(top, status.untracked, status.added, maxFiles, maxBytes);
  if (untracked) return snapshotFallback(untracked.reason, untracked.warning);
  const warnings: string[] = [];
  const secretLike = status.untracked.filter((path) => SECRET_LIKE_NAME.test(basename(path)));
  if (secretLike.length > 0) {
    warnings.push(`The snapshot includes untracked files that look like secrets: ${quotedPaths(secretLike)}. ` +
      "Add them to .gitignore to keep them out of worktree snapshots.");
  }

  // The real index is only copied, never written: every write goes to a private temporary index.
  const indexPath = stripLineEnd(await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"], opts));
  const scratch = await mkdtemp(join(tmpdir(), "orch-snapshot-"));
  try {
    await chmod(scratch, 0o700);
    const tempIndex = join(scratch, "index");
    try {
      const indexInfo = await stat(indexPath);
      await copyFile(indexPath, tempIndex, constants.COPYFILE_EXCL);
      await chmod(tempIndex, 0o600);
      // Git's racy-git check compares each entry's mtime with the index file's mtime. The copy would get a fresh, newer
      // mtime, which hides a same-size edit made in the same second as the last index write: `git add` would keep the stale
      // blob. Backdating the copy one whole second before the original (never later, so no sub-second rounding can push it
      // past an entry) keeps the check conservative: recently written entries are re-hashed, older ones are not.
      const racySeconds = Math.max(0, Math.floor(indexInfo.mtimeMs / 1000) - 1);
      await utimes(tempIndex, racySeconds, racySeconds);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
    // M4: every object this snapshot writes goes to a private object directory (the shared one only readable through an
    // alternate) and moves into the shared store once the snapshot has passed all checks. A file that grew after the
    // preflight size check therefore never leaves an oversized blob in the store every worktree shares.
    const privateObjects = join(scratch, "objects");
    await mkdir(privateObjects, { mode: 0o700 });
    const sharedObjects = stripLineEnd(await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], opts));
    const objectEnv = { GIT_OBJECT_DIRECTORY: privateObjects, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(sharedObjects) };
    const stagingEnv = { ...SNAPSHOT_ENV, ...objectEnv };
    const indexEnv = { ...stagingEnv, GIT_INDEX_FILE: tempIndex };
    const indexOpts: GitOptions = { ...fileOpts, env: indexEnv };
    const stagingOpts: GitOptions = { ...opts, env: stagingEnv };
    await options.beforeCapture?.();
    await git(top, ["add", "-A", "--", "."], indexOpts);
    const tree = (await git(top, ["write-tree"], { ...opts, env: indexEnv })).trim();
    if (!GIT_OBJECT_ID.test(tree)) throw new Error("Git returned an invalid snapshot tree.");
    const cleanHead = tree === headTree;
    // An equal tree is not proof that HEAD holds the working bytes: an attribute may have normalized them into HEAD's blob,
    // and `git add` may have refreshed the stat data of such a file so that `status` calls it clean (M2b).
    const problem = await capturedTreeProblem(
      top, headTree, tree, { maxFiles, maxBytes, modeBits }, stagingOpts, { paths: status.changed, indexOpts: { ...opts, env: indexEnv } },
    );
    if (problem) return snapshotFallback(problem.reason, problem.warning, warnings);
    const commit = cleanHead ? head : (await git(top, ["commit-tree", "--no-gpg-sign", tree, "-p", head, "-m", SNAPSHOT_MESSAGE], {
      ...opts, env: { ...stagingEnv, ...CAPTURE_IDENTITY, ...commitDateEnv() },
    })).trim();
    if (!GIT_OBJECT_ID.test(commit)) throw new Error("Git returned an invalid snapshot commit.");
    await options.beforeVerify?.();
    if (!(await matchesWorkingTree(top, commit, indexOpts))) {
      return snapshotFallback("changed_during_snapshot", "The source checkout changed while it was being snapshotted.", warnings);
    }
    // M3: gitlinks and initialized submodules are checked again right before the snapshot is published; the working-tree
    // comparison above ignores submodules, so an edit made inside one since the first check would otherwise go unseen.
    const lateSubmodules = await dirtySubmodules(top, head, opts);
    if (lateSubmodules.length > 0) {
      return snapshotFallback(
        "dirty_submodules", `Submodules changed while the snapshot was being taken: ${quotedPaths(lateSubmodules)}.`, warnings,
      );
    }
    if (!cleanHead) await promoteObjects(privateObjects, sharedObjects);
    let ref: string | undefined;
    if (!cleanHead && options.createRef !== false) {
      ref = `${SNAPSHOT_REF_PREFIX}${snapshotId}`;
      // An empty old value creates the ref only when it does not exist yet; `--no-deref` never follows a symbolic ref.
      // Git 2.53+ itself rejects a dangling symref here while older Git overwrote it; refuse on every version.
      if (await isSymbolicRef(top, ref, opts)) throw new Error(`Refusing to publish snapshot over symbolic ref ${JSON.stringify(ref)}.`);
      await git(top, ["update-ref", "--no-deref", ref, commit, ""], opts);
    }
    return {
      ok: true, cleanHead, warnings, dirtyPaths: [...new Set(status.changed.map((path) => path.replace(/\/$/, "")))].sort(),
      snapshot: { commit, tree, head, created_at: new Date().toISOString(), ...(ref !== undefined && { ref }) },
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Freezes the working state of the checkout at `cwd` (tracked edits, staged changes and untracked files that are not
 * ignored) as a commit whose parent is HEAD, kept reachable by `refs/orch/snapshots/<id>`. HEAD, the index, the stash,
 * every other ref and the working files stay byte-identical: the index is copied to a private 0700 directory and only
 * that copy is staged into; hooks, fsmonitor and filters are off. When the state cannot be recorded faithfully (see
 * `SnapshotFallbackReason`) nothing is written and the caller gets a fallback with a warning instead.
 */
export async function snapshotTree(cwd: string, options: SnapshotTreeOptions = {}): Promise<SnapshotTreeResult> {
  if (options.baseRef) {
    return snapshotFallback("explicit_base_ref", "An explicit base_ref was given; it is used instead of a snapshot of uncommitted changes.");
  }
  const snapshotId = options.snapshotId ?? `snapshot-${randomUUID()}`;
  if (!SAFE_JOB_ID.test(snapshotId)) throw new Error("Invalid snapshot ID.");
  const opts: GitOptions = { signal: options.signal, jobId: options.jobId, env: SNAPSHOT_ENV };
  const [top, commonDir] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"], opts),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], opts),
  ].map(async (pending) => realpath(stripLineEnd(await pending))));
  const take = () => snapshotLocked(top, snapshotId, options);
  return options.lockHeld ? take() : withRepoLock(commonDir, options.locksDir ?? getLocksDir(), take, options.signal);
}

/** Re-checks a snapshot handed to `createWorktree`: real commit, matching tree, and HEAD as its parent (or itself). */
async function verifySnapshot(top: string, snapshot: WorktreeSnapshotInfo, opts: GitOptions): Promise<void> {
  const { commit, tree, head } = snapshot;
  if (![commit, tree, head].every((id) => GIT_OBJECT_ID.test(id))) throw new Error("The worktree snapshot has an invalid object ID.");
  const resolved = async (revision: string) => (await git(top, ["rev-parse", "--verify", "--end-of-options", revision], opts)).trim();
  if (await resolved(`${commit}^{commit}`) !== commit || await resolved(`${commit}^{tree}`) !== tree ||
      (commit !== head && await resolved(`${commit}^1`) !== head)) {
    throw new Error("The worktree snapshot does not match its recorded commit, tree and HEAD.");
  }
}

/**
 * A seed path as a normalized repository-relative POSIX path; absolute, parent-escaping or multi-line paths are refused,
 * and so is a leading ":", which Git would read as pathspec magic.
 */
function normalizeSeedPath(raw: string): string {
  const slashed = raw.replaceAll("\\", "/");
  const normalized = posix.normalize(slashed).replace(/\/+$/, "");
  if (!normalized || normalized === "." || isAbsolute(raw) || posix.isAbsolute(slashed) || /^[a-zA-Z]:/.test(slashed) ||
      normalized === ".." || normalized.startsWith("../") || normalized.startsWith(":") || /[\0\r\n]/.test(normalized) ||
      normalized.split("/").includes(".git")) {
    throw new Error(`Invalid worktree seed path ${JSON.stringify(raw)}.`);
  }
  return normalized;
}

/** gitignore pattern matching exactly this path from the top (no trailing slash, so a seeded symlink matches too). */
function excludePattern(path: string): string {
  return `/${path.replace(/[\\*?[\]]/g, "\\$&").replace(/ $/, "\\ ")}`;
}

const DESTINATION_RACED = "The destination was created by another process; it was left as it is.";

/**
 * Moves a finished private copy to `destination` without replacing anything (M6). A directory is published by CLAIMING the
 * name first (`mkdir` fails when anything, even an empty directory, is there; `rename` onto an empty directory would
 * silently replace it) and then moving the copy's entries into the claimed directory; a file goes through `link`, which
 * refuses an existing name. A failure after the claim removes only the directory this call created.
 */
async function publishSeedCopy(staging: string, destination: string): Promise<void> {
  const info = await lstat(staging);
  if (!info.isDirectory()) {
    try {
      await link(staging, destination);
    } catch (error) {
      if (hasCode(error, "EEXIST")) throw new Error(DESTINATION_RACED);
      throw error;
    }
    await unlink(staging);
    return;
  }
  try {
    await mkdir(destination);
  } catch (error) {
    if (hasCode(error, "EEXIST")) throw new Error(DESTINATION_RACED);
    throw error;
  }
  const claimed = await lstat(destination);
  try {
    for (const name of await readdir(staging)) await rename(join(staging, name), join(destination, name));
    await chmod(destination, info.mode & 0o7777);
    await utimes(destination, info.atime, info.mtime);
    await rmdir(staging);
  } catch (error) {
    await removeIfStillOurs(destination, claimed);
    throw error;
  }
}

/**
 * A copy-on-write clone only: never a plain copy, symlink or hard link (M6). The clone is made at a private, uniquely
 * named sibling of `destination` and only then moved into place, so every failure removes just what this call created:
 * a `destination` another process made meanwhile (the EEXIST case included) is never touched, let alone deleted.
 */
export async function reflinkCopy(source: string, destination: string): Promise<"copied" | "unsupported" | Error> {
  const staging = `${destination}.orch-seed-${randomUUID()}.tmp`;
  try {
    await cp(source, staging, {
      recursive: true, mode: constants.COPYFILE_FICLONE_FORCE, errorOnExist: true, force: false,
      verbatimSymlinks: true, preserveTimestamps: true,
    });
    await publishSeedCopy(staging, destination);
    return "copied";
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code !== undefined && REFLINK_UNSUPPORTED_CODES.has(code) ? "unsupported" : error instanceof Error ? error : new Error(String(error));
  }
}

/** The per-worktree exclude file (`$GIT_DIR/worktrees/<name>/info/exclude`); Git itself reads only the common one. */
async function worktreeExcludeFile(worktreePath: string, opts: GitOptions): Promise<string> {
  const gitDir = stripLineEnd(await git(worktreePath, ["rev-parse", "--path-format=absolute", "--git-dir"], opts));
  return join(gitDir, "info", "exclude");
}

/** The repository's own `core.excludesFile` contents, so passing the per-worktree file in its place loses no pattern. */
async function localExcludes(top: string, opts: GitOptions): Promise<string> {
  let configured: string;
  try {
    configured = stripLineEnd(await git(top, ["config", "--path", "--get", "core.excludesFile"], opts));
  } catch (error) {
    if (hasCode(error, 1)) return "";
    throw error;
  }
  try {
    const content = await readFile(resolve(top, configured));
    return content.length > MAX_EXCLUDES_FILE_BYTES ? "" : `${content.toString("utf8").replace(/\n?$/, "\n")}`;
  } catch {
    return "";
  }
}

/** Seed paths that passed the eligibility check, resolved against the source checkout. */
export interface PreparedSeed {
  sourceRoot: string;
  /** Repository-relative POSIX paths: gitignored in the source checkout, holding no tracked file. */
  paths: string[];
  symlinkAllowed: boolean;
  warnings: string[];
}

/** The ones of `paths` that `.gitignore` rules (and `info/exclude`, `core.excludesFile`) ignore in the checkout at `top`. */
async function ignoredPaths(top: string, paths: readonly string[], opts: GitOptions): Promise<Set<string>> {
  try {
    // check-ignore accepts no pathspec magic at all; `normalizeSeedPath` refuses a leading ":", so none can be read as magic.
    const output = await git(top, ["check-ignore", "-z", "--stdin"], {
      ...opts, input: paths.map((path) => `${path}\0`).join(""),
    });
    return new Set(output.split("\0").filter(Boolean));
  } catch (error) {
    if (hasCode(error, 1)) return new Set(); // None of them is ignored.
    throw error;
  }
}

/** The place a seed path resolves to, or why it cannot be seeded; neither when the path does not exist (reported where it is seeded). */
interface SeedSource {
  source?: string;
  problem?: string;
}

/**
 * Resolves a seed path ONCE to its canonical place (M7) and decides whether that place may be seeded. What gets copied is
 * what the path RESOLVES to, so that place must itself lie inside the seed root, be gitignored and hold no tracked file:
 * an ignored alias (`ignored_alias -> tracked_dir`) otherwise copies tracked content under an ignored name. The returned
 * `source` is the exact path that was verified; the copy must read from it and never resolve the link again.
 */
async function resolveSeedSource(topLevel: string, sourceRoot: string, repoPath: string, opts: GitOptions): Promise<SeedSource> {
  const lexical = join(topLevel, repoPath);
  let resolved: string;
  try {
    resolved = await realpath(lexical);
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return {};
    throw error;
  }
  if (resolved === lexical) return { source: resolved };
  if (!isInsidePath(sourceRoot, resolved) || resolved === sourceRoot) return { problem: "it resolves outside the seed root of the source checkout" };
  const target = relative(topLevel, resolved).replaceAll("\\", "/");
  if (!target || target.split("/").includes(".git") || /[\0\r\n]/.test(target) || target.startsWith(":")) {
    return { problem: `it resolves to ${JSON.stringify(target)}, which is not a seedable path` };
  }
  if (!(await ignoredPaths(topLevel, [target], opts)).has(target)) {
    return { problem: `it resolves to ${JSON.stringify(target)}, which is not ignored by Git` };
  }
  const tracked = (await git(topLevel, ["--literal-pathspecs", "ls-files", "-z", "--", target], {
    ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES,
  })).split("\0").filter(Boolean);
  return tracked.length > 0 ? { problem: `it resolves to ${JSON.stringify(target)}, which contains tracked files` } : { source: resolved };
}

/** A seed path that passed the eligibility check, with the canonical place that was verified (undefined: it does not exist). */
interface EligibleSeed {
  path: string;
  source: string | undefined;
}

/**
 * The paths of `requested` (repository-relative, normalized) that may be seeded: gitignored, holding no tracked file, and,
 * where the path is or crosses a symbolic link, resolving to such a place too (M7). The others are skipped with a warning.
 */
async function eligibleSeeds(
  topLevel: string, sourceRoot: string, requested: readonly string[], opts: GitOptions,
): Promise<{ seeds: EligibleSeed[]; warnings: string[] }> {
  const seeds: EligibleSeed[] = [];
  const warnings: string[] = [];
  if (requested.length === 0) return { seeds, warnings };
  const ignored = await ignoredPaths(topLevel, requested, opts);
  const tracked = (await git(topLevel, ["--literal-pathspecs", "ls-files", "-z", "--", ...requested], {
    ...opts, maxBuffer: SNAPSHOT_LISTING_BYTES,
  })).split("\0").filter(Boolean);
  for (const path of requested) {
    if (!ignored.has(path)) {
      warnings.push(`Seed path ${JSON.stringify(path)} is not ignored by Git; only gitignored dependency paths are seeded.`);
    } else if (tracked.some((file) => isSeededPath(file, [path]))) {
      warnings.push(`Seed path ${JSON.stringify(path)} contains tracked files; it was not seeded.`);
    } else {
      const { source, problem } = await resolveSeedSource(topLevel, sourceRoot, path, opts);
      if (problem) warnings.push(`Seed path ${JSON.stringify(path)} was not seeded: ${problem}.`);
      else seeds.push({ path, source });
    }
  }
  return { seeds, warnings };
}

/**
 * Validates `defaults.worktree_seed` BEFORE any snapshot of the source checkout is taken (M7): only gitignored paths that
 * hold no tracked file are seeded, so a seeded path is never part of a snapshot, the worktree or a captured commit.
 * Every other path is skipped with a warning; a malformed path or seed root throws.
 */
async function prepareSeed(topLevel: string, seed: WorktreeSeed, mode: RunMode, opts: GitOptions): Promise<PreparedSeed> {
  if (seed.paths.length > MAX_SEED_PATHS) throw new Error(`At most ${MAX_SEED_PATHS} worktree seed paths are allowed.`);
  const sourceRoot = await realpath(seed.sourceRoot ?? topLevel);
  if (!isInsidePath(topLevel, sourceRoot)) throw new Error("The worktree seed root is outside the source checkout.");
  const rootOffset = relative(topLevel, sourceRoot).replaceAll("\\", "/");
  const requested = [...new Set(seed.paths.map((raw) => {
    const path = normalizeSeedPath(raw);
    return rootOffset ? posix.join(rootOffset, path) : path;
  }))];
  const { seeds, warnings } = await eligibleSeeds(topLevel, sourceRoot, requested, opts);
  return { sourceRoot, paths: seeds.map(({ path }) => path), symlinkAllowed: mode === "readonly" && (seed.mode ?? "readonly") === "readonly", warnings };
}

/**
 * Public form of the seed eligibility check, for a caller that validates `defaults.worktree_seed` before it creates the
 * worktree (pass the result as `CreateWorktreeOptions.preparedSeed`). `topLevel` is the source checkout's top level.
 */
export async function prepareWorktreeSeed(
  topLevel: string, seed: WorktreeSeed, mode: RunMode, opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<PreparedSeed> {
  const timeout = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? AbortSignal.timeout(opts.timeoutMs) : undefined;
  const signal = opts.signal && timeout ? AbortSignal.any([opts.signal, timeout]) : opts.signal ?? timeout;
  return prepareSeed(await realpath(topLevel), seed, mode, { signal });
}

/**
 * A caller-supplied `PreparedSeed` is not trusted blindly: its root must lie in this checkout, its paths must be
 * well-formed, and a symlink is never allowed for a write job. Ignore status and resolution are checked again per path
 * by `seedWorktree`.
 */
async function revalidatedSeed(topLevel: string, prepared: PreparedSeed, mode: RunMode): Promise<PreparedSeed> {
  if (prepared.paths.length > MAX_SEED_PATHS) throw new Error(`At most ${MAX_SEED_PATHS} worktree seed paths are allowed.`);
  const sourceRoot = await realpath(prepared.sourceRoot);
  if (!isInsidePath(topLevel, sourceRoot)) throw new Error("The worktree seed root is outside the source checkout.");
  const paths = [...new Set(prepared.paths.map(normalizeSeedPath))];
  return { sourceRoot, paths, symlinkAllowed: prepared.symlinkAllowed && mode === "readonly", warnings: [...prepared.warnings] };
}

/**
 * Symbolic links inside a seeded copy that do not resolve to a place inside it: absolute links back into the source
 * checkout, relative links that climb out, and dangling links (writing through one could create a file anywhere).
 * Returns paths relative to `root`; throws when the copy has more than `MAX_SEED_SCAN_ENTRIES` entries.
 */
export async function seedSymlinkEscapes(root: string): Promise<string[]> {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink()) return ["."];
  if (!rootInfo.isDirectory()) return [];
  const realRoot = await realpath(root);
  const escapes: string[] = [];
  const pending = [root];
  let visited = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++visited > MAX_SEED_SCAN_ENTRIES) throw new Error(`The seeded copy has more than ${MAX_SEED_SCAN_ENTRIES} entries.`);
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isSymbolicLink()) {
        const resolved = await realpath(path).catch(() => undefined);
        if (resolved === undefined || !isInsidePath(realRoot, resolved)) escapes.push(relative(root, path));
      }
    }
  }
  return escapes.sort();
}

/**
 * Creates the parent directories of `repoPath` below `root` one level at a time, never through a symbolic link: every
 * existing component must be a real directory, so `mkdir` cannot create anything outside the worktree.
 */
async function ensureRealParent(root: string, repoPath: string): Promise<void> {
  let current = root;
  for (const component of posix.dirname(repoPath).split("/").filter((part) => part && part !== ".")) {
    current = join(current, component);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      await mkdir(current);
      info = await lstat(current);
    }
    if (!info.isDirectory()) {
      throw new Error(`Seed path ${JSON.stringify(repoPath)} passes through a symbolic link or a file in the worktree.`);
    }
  }
}

/**
 * Seeds the prepared dependency paths into a new worktree. A write job gets copy-on-write clones only (skipped with a
 * warning where the file system has none), and only when no symbolic link inside the copy leads out of it; a readonly
 * job may get a symlink instead. Hard links are never used. Seeded paths are written to the per-worktree exclude file,
 * which capture passes as `core.excludesFile`, and each one's identity is recorded for cleanup.
 */
async function seedWorktree(
  topLevel: string, target: string, prepared: PreparedSeed, opts: GitOptions,
): Promise<{ seeds: SeedRecord[]; warnings: string[] }> {
  const seeds: SeedRecord[] = [];
  // Whoever prepared the paths, the ACTUAL source of each is verified again right before it is copied (M7). It is resolved
  // exactly once, here: the copy reads from the very path that was checked, never from a link resolved a second time.
  const eligible = await eligibleSeeds(topLevel, prepared.sourceRoot, prepared.paths, opts);
  const warnings: string[] = [...eligible.warnings];
  for (const { path: repoPath, source } of eligible.seeds) {
    if (source === undefined) {
      warnings.push(`Seed path ${JSON.stringify(repoPath)} does not exist in the source checkout; it was not seeded.`);
      continue;
    }
    if (!isInsidePath(prepared.sourceRoot, source) || source === prepared.sourceRoot) {
      warnings.push(`Seed path ${JSON.stringify(repoPath)} was not seeded: it resolves outside the seed root of the source checkout.`);
      continue;
    }
    // The verified place itself must not have turned into a link (or moved) since it was checked.
    if (await realpath(source).catch(() => undefined) !== source) {
      warnings.push(`Seed path ${JSON.stringify(repoPath)} was not seeded: it changed while it was being checked.`);
      continue;
    }
    await ensureRealParent(target, repoPath);
    const destination = join(target, repoPath);
    if (await pathExists(destination)) {
      warnings.push(`Seed path ${JSON.stringify(repoPath)} already exists in the worktree; it was not seeded.`);
      continue;
    }
    const copied = await reflinkCopy(source, destination);
    let kind: SeedRecord["kind"] | undefined;
    if (copied === "copied") {
      const created = await lstat(destination);
      const escapes = prepared.symlinkAllowed ? [] : await seedSymlinkEscapes(destination).catch((error: unknown) => error as Error);
      if (Array.isArray(escapes) && escapes.length === 0) {
        kind = "copy";
      } else {
        await removeIfStillOurs(destination, created);
        warnings.push(`Seed path ${JSON.stringify(repoPath)} was not seeded: ${Array.isArray(escapes)
          ? `symbolic links inside it lead outside the copy (${quotedPaths(escapes)}), and a write job never gets links into the source checkout.`
          : escapes.message}`);
      }
    } else if (copied === "unsupported" && prepared.symlinkAllowed) {
      try {
        await symlink(source, destination);
        kind = "symlink";
      } catch (error) {
        // Another process created the name meanwhile (M6): it is not ours, so it is skipped, never rolled back over.
        if (!hasCode(error, "EEXIST")) throw error;
        warnings.push(`Seed path ${JSON.stringify(repoPath)} was created by another process meanwhile; it was not seeded.`);
      }
    } else {
      warnings.push(copied === "unsupported"
        ? `Seed path ${JSON.stringify(repoPath)} was not seeded: the file system has no copy-on-write (reflink) copies, ` +
          "and a write job never gets symlinked or hard-linked dependencies."
        : `Seed path ${JSON.stringify(repoPath)} was not seeded: ${copied.message}`);
    }
    if (kind !== undefined) {
      const info = await lstat(destination);
      seeds.push({ path: repoPath, kind, dev: info.dev, ino: info.ino });
    }
  }
  if (seeds.length > 0) {
    const exclude = await worktreeExcludeFile(target, opts);
    await mkdir(dirname(exclude), { recursive: true, mode: 0o700 });
    const patterns = seeds.map(({ path }) => excludePattern(path)).join("\n");
    await writeFile(exclude, `${await localExcludes(topLevel, opts)}# agent-router-mcp seeded dependencies\n${patterns}\n`, { mode: 0o600 });
  }
  return { seeds, warnings };
}

/** Deletes `path` only while it is still the entry (same device and inode) this process created there. */
async function removeIfStillOurs(path: string, created: { dev: number; ino: number }): Promise<void> {
  try {
    const now = await lstat(path);
    if (now.dev !== created.dev || now.ino !== created.ino) return;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  await rm(path, { recursive: true, force: true });
}

/** True when `path` is one of `seeded` or lies below one. */
function isSeededPath(path: string, seeded: readonly string[]): boolean {
  const clean = path.replace(/\/$/, "");
  return seeded.some((seed) => clean === seed || clean.startsWith(`${seed}/`));
}

/**
 * Per-worktree Cargo build directory for a write job (`CARGO_TARGET_DIR`): next to the ownership manifest, outside the
 * checkout, so builds neither share a target directory nor leave ignored files that block a clean removal.
 */
export function getWorktreeCargoTargetDir(worktreePath: string): string {
  const target = resolve(worktreePath);
  return join(dirname(target), METADATA_DIR_NAME, basename(target), CARGO_TARGET_DIR_NAME);
}

const NOT_COPIED_WARNING = "Uncommitted and untracked changes in the source checkout are not copied into the worktree.";
const BASE_REF_WINS_WARNING = "An explicit base_ref was given; the worktree starts from it, not from a snapshot of uncommitted changes.";

interface WorktreeBase {
  sha: string;
  snapshot?: WorktreeSnapshotInfo;
  /** Snapshot ref this call created (rolled back when the worktree cannot be created). */
  createdRef?: string;
  warnings: string[];
}

/**
 * The commit a new worktree starts from. An explicit `baseRef` always wins (I6); otherwise a given or freshly taken
 * snapshot of a dirty checkout; otherwise HEAD. Runs under the repository lock.
 */
async function worktreeBase(topLevel: string, opts: CreateWorktreeOptions, gitOpts: GitOptions): Promise<WorktreeBase> {
  const { signal } = opts;
  const warnings: string[] = [];
  let snapshot: WorktreeSnapshotInfo | undefined;
  let createdRef: string | undefined;
  const wantsSnapshot = opts.snapshotBase !== undefined || (opts.dirtyWorktreeSnapshot === true && opts.isDirty === true);
  if (opts.baseRef) {
    if (wantsSnapshot) warnings.push(BASE_REF_WINS_WARNING);
  } else if (opts.snapshotBase) {
    await verifySnapshot(topLevel, opts.snapshotBase, gitOpts);
    snapshot = opts.snapshotBase;
  } else if (wantsSnapshot) {
    try {
      const taken = await snapshotTree(topLevel, { lockHeld: true, snapshotId: opts.jobId, signal, jobId: opts.jobId });
      if (taken.ok) {
        warnings.push(...taken.warnings);
        if (!taken.cleanHead) {
          snapshot = taken.snapshot;
          createdRef = taken.snapshot.ref;
        }
      } else {
        warnings.push(`Dirty worktree snapshot skipped: ${taken.warning}`, ...taken.warnings, NOT_COPIED_WARNING);
      }
    } catch (error) {
      signal?.throwIfAborted();
      warnings.push(`Dirty worktree snapshot failed: ${errorMessage(error)}`, NOT_COPIED_WARNING);
    }
  } else if (opts.isDirty) {
    warnings.push(NOT_COPIED_WARNING);
  }
  if (snapshot) {
    warnings.push(`The worktree starts from snapshot ${snapshot.commit.slice(0, 12)} of the source checkout's uncommitted changes.`);
    return { sha: snapshot.commit, snapshot, createdRef, warnings };
  }
  const ref = opts.baseRef || "HEAD";
  try {
    return { sha: (await git(topLevel, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], gitOpts)).trim(), warnings };
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`Cannot resolve worktree base ref ${JSON.stringify(ref)} to a commit.`, { cause: error });
  }
}

interface WorktreeLocation {
  topLevel: string;
  commonDir: string;
  repoDir: string;
  target: string;
  relativeCwd: string;
  gitOpts: GitOptions;
}

async function addWorktree(
  opts: CreateWorktreeOptions, location: WorktreeLocation, base: WorktreeBase, prepared: PreparedSeed | undefined,
): Promise<{
  worktree: WorktreeInfo;
  effectiveCwd: string;
  warnings: string[];
}> {
  const { topLevel, commonDir, repoDir, target, relativeCwd, gitOpts } = location;
  const { signal, jobId } = opts;
  const { sha, snapshot } = base;
  await createPrivateDirectory(repoDir);
  if (await pathExists(target)) throw new Error("Worktree target already exists.");
  const metadata = manifestPath(target, opts.jobId);
  await createPrivateDirectory(dirname(dirname(metadata)));
  await mkdir(dirname(metadata), { mode: 0o700 });
  const branch = opts.mode === "readonly" ? DETACHED_BRANCH : `orch/${opts.jobId}`;
  const options = opts.mode === "readonly" ? ["--detach"] : ["-b", branch];
  let added = false;
  try {
    opts.onReserve?.(target);
    // A snapshot's blobs hold the exact working bytes: they are checked out without any line-ending conversion (M2a).
    const config = snapshot ? await byteExactConfig(repoDir) : undefined;
    await git(topLevel, ["worktree", "add", ...options, "--", target, sha], { ...gitOpts, filters: true, ...(config && { config }) });
    added = true;
    signal?.throwIfAborted();
    const effectiveCwd = await realpath(join(target, relativeCwd));
    if (!isInsidePath(target, effectiveCwd) || !(await stat(effectiveCwd)).isDirectory()) {
      throw new Error("The working directory is absent or outside the new worktree.");
    }
    const seeding = prepared && prepared.paths.length > 0
      ? await seedWorktree(topLevel, target, prepared, gitOpts) : { seeds: [], warnings: [] };
    const manifest: WorktreeManifest = {
      jobId: opts.jobId, gitCommonDir: commonDir, path: target, branch, baseCommit: sha, ...(snapshot && { snapshot }),
      ...(seeding.seeds.length > 0 && { seededPaths: seeding.seeds.map(({ path }) => path), seeds: seeding.seeds }),
    };
    await writeFile(metadata, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
    return {
      worktree: { path: target, branch, base_commit: sha, relative_cwd: relativeCwd, ...(snapshot && { snapshot }) },
      effectiveCwd,
      warnings: [...base.warnings, ...(prepared?.warnings ?? []), ...seeding.warnings],
    };
  } catch (error) {
    try {
      // Rollback must finish even when setup was aborted, so it carries no abort signal.
      if (added) {
        await git(topLevel, ["worktree", "remove", "--force", "--", target], { jobId, filters: true });
        await deleteBranch(commonDir, branch, sha, true, jobId);
      }
      await unlink(metadata).catch((err: unknown) => { if (!hasCode(err, "ENOENT")) throw err; });
      await rmdir(dirname(metadata));
    } catch (cleanupError) {
      throw new Error(`${errorMessage(error)} Worktree rollback failed: ${errorMessage(cleanupError)}`, { cause: error });
    }
    throw error;
  }
}

export async function createWorktree(opts: CreateWorktreeOptions): Promise<{
  worktree: WorktreeInfo;
  effectiveCwd: string;
  warnings: string[];
}> {
  try {
    if (!opts.gitTopLevel || !opts.gitCommonDir) throw new Error("Worktree isolation requires a Git working tree.");
    if (!SAFE_JOB_ID.test(opts.jobId)) throw new Error("Invalid job ID for a worktree.");
    const [topLevel, commonDir, realCwd] = await Promise.all([
      realpath(opts.gitTopLevel), realpath(opts.gitCommonDir), realpath(opts.realCwd),
    ]);
    const storage = await resolveStoragePath(resolve(opts.worktreesDir ?? getWorktreesDir()));
    if (isInsidePath(topLevel, storage) || isInsidePath(commonDir, storage)) {
      throw new Error("Worktree storage must be outside the source repository.");
    }
    const repoDir = join(storage, repoHash(commonDir));
    const target = join(repoDir, opts.jobId);
    const relativeCwd = opts.relativeCwd ?? "";
    if (!isInsidePath(target, resolve(target, relativeCwd)) || resolve(topLevel, relativeCwd) !== realCwd) {
      throw new Error("The relative working directory does not match the source checkout.");
    }

    const { signal, jobId } = opts;
    const gitOpts: GitOptions = { signal, jobId };
    return await withRepoLock(commonDir, opts.locksDir ?? getLocksDir(), async () => {
      await verifyCheckout(topLevel, commonDir, gitOpts);
      // Seed eligibility is settled before any snapshot is taken, so no seeded path can end up in one.
      const prepared = opts.preparedSeed ? await revalidatedSeed(topLevel, opts.preparedSeed, opts.mode)
        : opts.worktreeSeed && opts.worktreeSeed.paths.length > 0
          ? await prepareSeed(topLevel, opts.worktreeSeed, opts.mode, gitOpts) : undefined;
      const base = await worktreeBase(topLevel, opts, gitOpts);
      try {
        return await addWorktree(opts, { topLevel, commonDir, repoDir, target, relativeCwd, gitOpts }, base, prepared);
      } catch (error) {
        if (base.createdRef !== undefined && base.snapshot) {
          // Rollback must finish even when setup was aborted, so it carries no abort signal.
          await git(topLevel, ["update-ref", "--no-deref", "-d", base.createdRef, base.snapshot.commit], { jobId }).catch(() => {});
        }
        throw error;
      }
    }, signal);
  } catch (error) {
    const message = opts.signal?.aborted ? "Worktree setup was aborted." : errorMessage(error);
    throw { code: "WORKTREE_ERROR", message, retryable: false } satisfies StructuredError;
  }
}

/**
 * Reads `git diff` redacted BEFORE it is clipped to `maxBytes`: the read window extends past the cap, so a secret that
 * straddles the cap is replaced whole. If even the window is cut, its incomplete last token is discarded.
 */
const MAX_DIFF_STDERR_CHARS = 4096;

/**
 * The reportable tail of git's stderr. It is redacted BEFORE it is cut to size, so a secret that starts near the beginning
 * of the kept window is masked whole; when the window itself was cut, its first (possibly partial) word is dropped.
 */
export function reportedStderr(window: string, windowCut: boolean, extraSecrets: string[]): string {
  const whole = windowCut ? window.replace(/^\S{1,512}/, "") : window;
  return redactSecrets(whole, extraSecrets).slice(-MAX_DIFF_STDERR_CHARS);
}

/** `head` compares `base` with that commit instead of the working tree. */
async function readDiff(
  cwd: string, base: string, maxBytes: number, extraSecrets: string[], opts: GitOptions, head?: string,
): Promise<{ diff: string; truncated: boolean }> {
  const overrides = await localFilterOverrides(cwd, opts);
  const revisions = head === undefined ? [base] : [base, head];
  const invocation = gitInvocation([
    ...GIT_OPTIONS, ...(opts.config ?? []), ...overrides, "diff", "--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, ...revisions, "--",
  ]);
  const child = spawn(invocation.command, invocation.args, {
    cwd,
    env: isolatedGitEnvironment(opts.jobId),
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    signal: opts.signal,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const windowBytes = maxBytes + redactionLookahead(extraSecrets);
  const chunks: Buffer[] = [];
  let kept = 0;
  // Raw stderr window: wider than what is reported, so a secret near its start is still whole when it is redacted.
  const stderrWindowChars = MAX_DIFF_STDERR_CHARS + redactionLookahead(extraSecrets);
  let stderr = "";
  let stderrCut = false;
  const keepStderr = (text: string): void => {
    const joined = stderr + text;
    stderrCut ||= joined.length > stderrWindowChars;
    stderr = joined.slice(-stderrWindowChars);
  };
  // A multi-byte character split across two chunks must not turn into replacement characters.
  const stderrDecoder = new StringDecoder("utf8");
  child.stdout.on("data", (chunk: Buffer) => {
    const keep = Math.min(chunk.length, windowBytes + 1 - kept);
    if (keep > 0) chunks.push(chunk.subarray(0, keep));
    kept += keep;
  });
  child.stderr.on("data", (chunk: Buffer) => keepStderr(stderrDecoder.write(chunk)));
  await new Promise<void>((resolveExit, reject) => {
    child.on("error", reject);
    child.once("close", (code) => {
      keepStderr(stderrDecoder.end());
      if (code === 0) resolveExit();
      else reject(new Error(`git diff failed: ${reportedStderr(stderr, stderrCut, extraSecrets).trim() || code || "terminated"}`));
    });
  });
  // The lookahead byte identifies whether the read window itself was cut.
  const bytes = Buffer.concat(chunks, kept);
  const windowCut = kept > windowBytes;
  const window = windowCut ? bytes.subarray(0, utf8PrefixLength(bytes, windowBytes)).toString("utf8") : bytes.toString("utf8");
  const complete = windowCut ? window.replace(INCOMPLETE_TRAILING_TOKEN, "") : window;
  const clipped = truncateUtf8(redactSecrets(complete, extraSecrets), maxBytes);
  return { diff: clipped.text, truncated: windowCut || clipped.truncated };
}

function readStatus(status: string): { changed: string[]; untracked: string[]; added: string[]; ignored: boolean } {
  const entries = status.split("\0");
  const changed: string[] = [];
  const untracked: string[] = [];
  const added: string[] = [];
  let ignored = false;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === "!!") {
      ignored = true;
      continue;
    }
    changed.push(path);
    if (code === "??") untracked.push(path);
    // Staged additions, including intent-to-add (` A`) entries: `git add -A` writes the working bytes of each as a new blob.
    else if (code[0] === "A" || code[1] === "A") added.push(path);
    if (/[RC]/.test(code)) changed.push(entries[++index]);
  }
  return { changed, untracked, added, ignored };
}

/** A diff clipped to `available` bytes, with the truncation notice (when it was cut) counted inside that budget. */
function fitDiff(diff: string, truncated: boolean, available: number): string {
  const truncation = truncated ? truncateUtf8("\n[Diff truncated.]\n", available).text : "";
  return truncateUtf8(diff, available - Buffer.byteLength(truncation)).text + truncation;
}

/**
 * True when `git diff --numstat -z --no-renames` output lists a binary file. Git prints `-\t-\t<path>` for those; with
 * renames off every NUL-separated record starts with its own two counts, so a path can never be mistaken for one.
 */
function hasBinaryEntry(numstat: string): boolean {
  return numstat.split("\0").some((record) => record.startsWith("-\t-\t"));
}

/** `extraSecrets` are redacted from the diff and the untracked-file notice before they are clipped to `maxDiffBytes`. */
export async function inspectWorktree(
  worktree: WorktreeInfo, maxDiffBytes = DEFAULT_DIFF_BYTES, extraSecrets: string[] = [],
  opts: { jobId?: string; signal?: AbortSignal } = {},
): Promise<WorktreeInspection> {
  const gitOpts: GitOptions = { ...opts, filters: true };
  const base = worktree.base_commit;
  if (!GIT_OBJECT_ID.test(base)) throw new Error("Invalid worktree base commit.");
  const cwd = worktree.path;
  const maxBytes = Math.max(0, Math.floor(maxDiffBytes));
  const [rawStatus, diffStat, committedPaths, numstat, head] = await Promise.all([
    git(cwd, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", IGNORE_SUBMODULES], gitOpts),
    git(cwd, ["diff", "--stat", "--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, base, "--"], gitOpts),
    git(cwd, ["diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, base, "--"], gitOpts),
    git(cwd, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, base, "--"], gitOpts),
    git(cwd, ["rev-parse", "--verify", "HEAD"], opts),
  ]);
  const status = readStatus(rawStatus);
  const notice = status.untracked.length
    ? redactSecrets(`\n[Untracked files: ${status.untracked.map((path) => JSON.stringify(path)).join(", ")}]\n`, extraSecrets) : "";
  const suffix = truncateUtf8(notice, maxBytes).text;
  const available = maxBytes - Buffer.byteLength(suffix);
  const { diff, truncated } = await readDiff(cwd, base, available, extraSecrets, opts);
  return {
    dirty: status.changed.length > 0,
    diff_stat: diffStat.trimEnd(),
    changed_files: [...new Set([...committedPaths.split("\0").filter(Boolean), ...status.changed])],
    diff: fitDiff(diff, truncated, available) + suffix,
    has_ignored_files: status.ignored,
    head_moved: head.trim() !== base,
    has_binary_files: hasBinaryEntry(numstat),
    untracked_files: status.untracked,
  };
}

const MANIFEST_STRING_FIELDS = ["jobId", "gitCommonDir", "path", "branch", "baseCommit"] as const;
const MANIFEST_OPTIONAL_FIELDS = ["resultCommit", "artifactDigest"] as const;

function isWorktreeManifest(value: unknown): value is WorktreeManifest {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const snapshot = record.snapshot as Record<string, unknown> | undefined;
  const seeded = record.seededPaths;
  const seeds = record.seeds;
  return MANIFEST_STRING_FIELDS.every((field) => typeof record[field] === "string") &&
    MANIFEST_OPTIONAL_FIELDS.every((field) => record[field] === undefined || typeof record[field] === "string") &&
    (snapshot === undefined || (typeof snapshot === "object" && snapshot !== null &&
      ["commit", "tree", "head"].every((field) => typeof snapshot[field] === "string"))) &&
    (seeded === undefined || (Array.isArray(seeded) && seeded.every((path) => typeof path === "string"))) &&
    (seeds === undefined || (Array.isArray(seeds) && seeds.every(isSeedRecord)));
}

function isSeedRecord(value: unknown): value is SeedRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.path === "string" && (record.kind === "copy" || record.kind === "symlink") &&
    Number.isSafeInteger(record.dev) && Number.isSafeInteger(record.ino);
}

/** Reads one manifest file without following a symbolic link; anything but a small, valid manifest yields undefined. */
async function readManifestFile(path: string): Promise<WorktreeManifest | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, SAFE_READ_FLAGS);
    if (!(await handle.stat()).isFile()) return undefined;
    const buffer = Buffer.allocUnsafe(MAX_MANIFEST_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_MANIFEST_BYTES) return undefined;
    const parsed: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    return isWorktreeManifest(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The ownership manifest of a worktree, or undefined when it is missing, unreadable, malformed or not at a canonical path. */
export async function readWorktreeManifest(worktreePath: string, jobId: string): Promise<WorktreeManifest | undefined> {
  if (!SAFE_JOB_ID.test(jobId)) return undefined;
  const path = manifestPath(resolve(worktreePath), jobId);
  try {
    if (await realpath(path) !== path) return undefined;
  } catch {
    return undefined;
  }
  return readManifestFile(path);
}

/** Entries of a real (not linked) directory; a missing, linked or unreadable directory has none. */
async function readRealDirectory(path: string): Promise<Dirent[]> {
  try {
    if (!(await lstat(path)).isDirectory()) return [];
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Every valid manifest below the worktree storage (`<storage>/<repo hash>/.metadata/<job ID>/.orch-worktree.json`).
 * Linked directories and files are skipped, and so are manifests that are broken or that do not describe the place they
 * are stored in. At most `MAX_MANIFEST_SCAN_ENTRIES` job entries are visited.
 */
export async function listWorktreeManifests(worktreesDir?: string): Promise<WorktreeManifest[]> {
  const storage = await resolveStoragePath(resolve(worktreesDir ?? getWorktreesDir()));
  const manifests: WorktreeManifest[] = [];
  let visited = 0;
  for (const repoEntry of await readRealDirectory(storage)) {
    if (!repoEntry.isDirectory()) continue;
    const metadataDir = join(storage, repoEntry.name, METADATA_DIR_NAME);
    for (const jobEntry of await readRealDirectory(metadataDir)) {
      if (++visited > MAX_MANIFEST_SCAN_ENTRIES) return sortedManifests(manifests);
      if (!jobEntry.isDirectory() || !SAFE_JOB_ID.test(jobEntry.name)) continue;
      const manifest = await readManifestFile(join(metadataDir, jobEntry.name, MANIFEST_NAME));
      if (manifest && manifest.jobId === jobEntry.name && manifest.path === join(storage, repoEntry.name, jobEntry.name) &&
          repoHash(manifest.gitCommonDir) === repoEntry.name) {
        manifests.push(manifest);
      }
    }
  }
  return sortedManifests(manifests);
}

function sortedManifests(manifests: WorktreeManifest[]): WorktreeManifest[] {
  return manifests.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/** Replaces the manifest in one step (private temporary file, then rename), so a reader never sees a partial file. */
async function replaceManifest(path: string, manifest: WorktreeManifest): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function isSymbolicRef(cwd: string, ref: string, opts: GitOptions): Promise<boolean> {
  try {
    await git(cwd, ["symbolic-ref", "--quiet", ref], opts);
    return true;
  } catch (error) {
    if (hasCode(error, 1)) return false;
    throw error;
  }
}

/** The full ref `HEAD` points at (`refs/heads/...`), or undefined for a detached HEAD. */
async function currentBranchRef(cwd: string, opts: GitOptions): Promise<string | undefined> {
  try {
    return stripLineEnd(await git(cwd, ["symbolic-ref", "--quiet", "HEAD"], opts));
  } catch (error) {
    if (hasCode(error, 1)) return undefined;
    throw error;
  }
}

async function hasStagedChanges(cwd: string, opts: GitOptions): Promise<boolean> {
  try {
    await git(cwd, ["diff", "--cached", "--quiet", IGNORE_SUBMODULES], opts);
    return false;
  } catch (error) {
    if (hasCode(error, 1)) return true;
    throw error;
  }
}

/**
 * Turns what a worker left in its worktree into one commit on the worktree branch, so the result no longer depends on
 * loose files: everything not ignored (new, modified, deleted, renamed, binary, mode changes) is staged and committed, and
 * edits the worker already committed are kept. Index flags cannot hide an edit: assume-unchanged and skip-worktree are
 * cleared first (see `revealHiddenEdits`), and a mode-only change is seen even under `core.filemode=false` where the file
 * system keeps modes. The commit and its tree are recorded in the ownership manifest.
 * A worktree with no change since its base commit gets no commit. The returned diff compares the base commit with the
 * result commit, so new files appear with their full contents.
 * Throws when the worktree is not the one this orchestrator created, when HEAD is not on the expected branch, or when Git fails.
 */
export async function captureWorktreeArtifact(worktree: WorktreeInfo, opts: {
  gitCommonDir: string;
  jobId: string;
  maxDiffBytes?: number;
  extraSecrets?: string[];
  signal?: AbortSignal;
  locksDir?: string;
}): Promise<WorktreeInspection> {
  const { jobId, signal } = opts;
  if (!SAFE_JOB_ID.test(jobId)) throw new Error("Invalid job ID for artifact capture.");
  const base = worktree.base_commit;
  if (!GIT_OBJECT_ID.test(base)) throw new Error("Invalid worktree base commit.");
  const commonDir = await realpath(opts.gitCommonDir);
  const target = resolve(worktree.path);
  const branch = worktree.branch;
  if (branch !== DETACHED_BRANCH && branch !== `orch/${basename(target)}`) {
    throw new Error("Worktree branch does not belong to this worktree.");
  }
  const maxBytes = Math.max(0, Math.floor(opts.maxDiffBytes ?? DEFAULT_DIFF_BYTES));
  const extraSecrets = opts.extraSecrets ?? [];
  const readOpts: GitOptions = { jobId, signal };
  const fileOpts: GitOptions = { ...readOpts, filters: true };

  return withRepoLock(commonDir, opts.locksDir ?? getLocksDir(), async () => {
    const mismatch = await verifyWorktreeIdentity(worktree, commonDir);
    if (mismatch !== undefined) throw new Error(`Worktree identity check failed: ${mismatch}.`);
    if (await currentBranchRef(target, readOpts) !== (branch === DETACHED_BRANCH ? undefined : `refs/heads/${branch}`)) {
      throw new Error("Worktree HEAD is not on the branch created for this job.");
    }

    const metadata = manifestPath(target, basename(target));
    const startManifest = await readManifestFile(metadata);
    // Seeded dependencies are excluded through the per-worktree exclude file, which Git reads only when it is passed in.
    const seeded = startManifest?.seededPaths ?? [];
    const excludes = seeded.length > 0 ? ["-c", `core.excludesFile=${await worktreeExcludeFile(target, readOpts)}`] : [];
    // A snapshot-based worktree was checked out byte for byte, so it is captured byte for byte too (M2a).
    const config = [
      ...await captureConfig(dirname(metadata)), ...(startManifest?.snapshot ? SNAPSHOT_FIDELITY_CONFIG : []), ...excludes,
    ];
    const captureRead: GitOptions = { ...readOpts, config };
    const captureFiles: GitOptions = { ...fileOpts, config };
    await revealHiddenEdits(target, captureRead);
    const status = readStatus(await git(
      target, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", IGNORE_SUBMODULES], captureFiles,
    ));
    const leaked = status.changed.filter((path) => isSeededPath(path, seeded));
    if (leaked.length > 0) {
      throw new Error(`Seeded dependency paths appear in the worktree status and are never captured: ${quotedPaths(leaked)}.`);
    }
    if (status.changed.length > 0) {
      // Filters are disabled and hooks are off for these calls (see GIT_OPTIONS); the author is fixed, never configured.
      await git(target, ["add", "-A", "--"], captureFiles);
      if (await hasStagedChanges(target, captureRead)) {
        await git(target, ["commit", "--no-gpg-sign", "--no-verify", "-m", `orch: capture artifact for ${jobId}`], {
          ...readOpts, env: CAPTURE_IDENTITY,
        });
      }
    }

    const headSha = (await git(target, ["rev-parse", "--verify", "HEAD"], readOpts)).trim();
    if (!GIT_OBJECT_ID.test(headSha)) throw new Error("Git returned an invalid HEAD commit.");
    if (headSha === base) {
      if (status.changed.length > 0) throw new Error("Worktree changes could not be captured into a commit.");
      return {
        dirty: false, diff_stat: "", changed_files: [], diff: "", has_ignored_files: status.ignored, head_moved: false,
        has_binary_files: false, untracked_files: [],
      };
    }

    if (seeded.length > 0) {
      const committed = (await git(target, [
        "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, base, headSha, "--",
      ], captureFiles)).split("\0").filter((path) => path && isSeededPath(path, seeded));
      if (committed.length > 0) {
        throw new Error(`Seeded dependency paths were committed in the worktree and are never captured: ${quotedPaths(committed)}.`);
      }
    }
    const artifactDigest = (await git(target, ["rev-parse", "--verify", `${headSha}^{tree}`], readOpts)).trim();
    if (await realpath(metadata) !== metadata) throw new Error("Worktree manifest path is not canonical.");
    const manifest = await readManifestFile(metadata);
    if (!manifest || manifest.branch !== branch || manifest.jobId !== basename(target)) {
      throw new Error("Worktree manifest could not be read.");
    }
    if (manifest.resultCommit !== headSha || manifest.artifactDigest !== artifactDigest) {
      await replaceManifest(metadata, { ...manifest, resultCommit: headSha, artifactDigest });
    }

    const comparison = ["--no-ext-diff", "--no-textconv", IGNORE_SUBMODULES, base, headSha, "--"];
    const [diffStat, changedPaths, numstat, { diff, truncated }] = await Promise.all([
      git(target, ["diff", "--stat", ...comparison], captureFiles),
      // Renames are not paired, so both the removed and the added path are listed.
      git(target, ["diff", "--name-only", "-z", "--no-renames", ...comparison], captureFiles),
      git(target, ["diff", "--numstat", "-z", "--no-renames", ...comparison], captureFiles),
      readDiff(target, base, maxBytes, extraSecrets, captureRead, headSha),
    ]);
    return {
      dirty: true,
      diff_stat: diffStat.trimEnd(),
      changed_files: changedPaths.split("\0").filter(Boolean),
      diff: fitDiff(diff, truncated, maxBytes),
      has_ignored_files: status.ignored,
      head_moved: true,
      result_commit: headSha,
      artifact_digest: artifactDigest,
      has_binary_files: hasBinaryEntry(numstat),
      untracked_files: status.untracked,
    };
  }, signal);
}

/**
 * The commit `refs/heads/<branch>` must still point at for a captured worktree to be deleted: the captured result
 * commit, or the base commit when nothing was captured. Any other commit means someone added work after capture.
 */
async function capturedBranchTip(
  commonDir: string, branch: string, manifest: WorktreeManifest, baseCommit: string, opts: GitOptions,
): Promise<string> {
  if (branch === DETACHED_BRANCH) return baseCommit;
  let tip: string;
  try {
    tip = (await git(commonDir, ["--git-dir", commonDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], opts)).trim();
  } catch (error) {
    if (hasCode(error, 1)) return manifest.resultCommit ?? baseCommit; // No branch left; deleteBranch has nothing to do.
    throw error;
  }
  if (tip !== baseCommit && tip !== manifest.resultCommit) {
    throw new Error("Worktree branch moved beyond the captured result commit.");
  }
  return tip;
}

/**
 * Cleanliness of a seeded worktree with the seeded paths left out: they are expected as untracked or ignored entries.
 * Anything else, including a tracked (added or committed) file below a seeded path, still counts.
 */
async function stateExcludingSeeds(
  target: string, baseCommit: string, seeded: readonly string[], opts: GitOptions,
): Promise<Pick<WorktreeInspection, "dirty" | "has_ignored_files" | "head_moved">> {
  const [rawStatus, head] = await Promise.all([
    git(target, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", IGNORE_SUBMODULES], { ...opts, filters: true }),
    git(target, ["rev-parse", "--verify", "HEAD"], opts),
  ]);
  let dirty = false;
  let ignored = false;
  const entries = rawStatus.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    if (/[RC]/.test(code)) index++;
    const loose = code === "??" || code === "!!";
    if (loose && isSeededPath(entry.slice(3), seeded)) continue;
    if (code === "!!") ignored = true;
    else dirty = true;
  }
  return { dirty, has_ignored_files: ignored, head_moved: head.trim() !== baseCommit };
}

/**
 * Why the seeded paths must not be deleted, or undefined when each one is still exactly the copy or link `createWorktree`
 * made (same file-system identity and kind) or is already gone. A replaced entry, or a path below a symbolic link, is
 * never deleted.
 */
async function seedOwnershipProblem(target: string, manifest: WorktreeManifest): Promise<string | undefined> {
  const records = new Map((manifest.seeds ?? []).map((record) => [record.path, record]));
  for (const path of manifest.seededPaths ?? []) {
    const record = records.get(path);
    if (!record) return `Seeded path ${JSON.stringify(path)} has no ownership record; it is left in place.`;
    const destination = join(target, path);
    if (!isInsidePath(target, destination) || destination === target) return `Seeded path ${JSON.stringify(path)} is outside the worktree.`;
    let info;
    try {
      if (await realpath(dirname(destination)) !== dirname(destination)) {
        return `Seeded path ${JSON.stringify(path)} now lies below a symbolic link; it is left in place.`;
      }
      info = await lstat(destination);
    } catch (error) {
      if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) continue; // Already gone.
      throw error;
    }
    if (info.dev !== record.dev || info.ino !== record.ino || info.isSymbolicLink() !== (record.kind === "symlink")) {
      return `Seeded path ${JSON.stringify(path)} was replaced after seeding; it is left in place.`;
    }
  }
  return undefined;
}

/**
 * Why Git will refuse to remove the registered worktree at `target` however clean it is: it is locked
 * (`git worktree lock`). Read from `git worktree list --porcelain`, whose block of a locked worktree has a `locked` line.
 */
async function worktreeLockedReason(commonDir: string, target: string, opts: GitOptions): Promise<string | undefined> {
  const output = await git(commonDir, ["--git-dir", commonDir, "worktree", "list", "--porcelain", "-z"], opts);
  for (const block of output.split("\0\0")) {
    const lines = block.split("\0");
    const listed = lines[0]?.startsWith(WORKTREE_LIST_PREFIX) ? resolve(lines[0].slice(WORKTREE_LIST_PREFIX.length)) : undefined;
    if (listed === undefined || (listed !== target && await realpath(listed).catch(() => listed) !== target)) continue;
    const locked = lines.find((line) => line === "locked" || line.startsWith("locked "));
    if (locked !== undefined) return locked.slice("locked".length).trim() || "no reason given";
  }
  return undefined;
}

/** A verified seeded path moved out of the checkout, to be put back if the removal is refused. */
interface StashedSeed {
  /** Repository-relative path of the seed. */
  path: string;
  from: string;
  to: string;
}

/**
 * Moves the verified seeded copies and links (never following a link: a seeded symlink moves as a link) into a private
 * directory next to the manifest, so a refused `git worktree remove` can put them back (M8). They are deleted for good
 * only after Git has removed the checkout.
 */
async function stashSeededPaths(target: string, seeded: readonly string[], trash: string): Promise<StashedSeed[]> {
  const stashed: StashedSeed[] = [];
  await mkdir(trash, { mode: 0o700 });
  try {
    for (const [index, path] of seeded.entries()) {
      const from = join(target, path);
      if (!(await pathExists(from))) continue;
      const to = join(trash, String(index));
      await rename(from, to);
      stashed.push({ path, from, to });
    }
  } catch (error) {
    await restoreSeededPaths(target, stashed);
    await rm(trash, { recursive: true, force: true });
    throw error;
  }
  return stashed;
}

/**
 * Puts the stashed seeds back where they were (M8). A failed `git worktree remove` may already have deleted a directory
 * the stash left empty (the parent of a nested seed such as `packages/app/node_modules`), so each parent chain is re-made
 * first, never through a symbolic link. When the checkout itself is gone there is nothing to put them back into. Every seed
 * is tried; the first failure is thrown after the others, and the caller then keeps the stash directory.
 */
async function restoreSeededPaths(target: string, stashed: readonly StashedSeed[]): Promise<void> {
  if (!(await pathExists(target))) return;
  let failure: unknown;
  for (const { path, from, to } of [...stashed].reverse()) {
    try {
      await ensureRealParent(target, path);
      await rename(to, from);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

export async function removeWorktree(worktree: WorktreeInfo, opts: {
  gitCommonDir: string;
  force?: boolean;
  worktreesDir?: string;
  locksDir?: string;
  /**
   * Without `force`: also accept a worktree whose HEAD is the commit recorded by `captureWorktreeArtifact`. Uncommitted
   * changes, ignored files and any other new commit still refuse the removal.
   */
  allowCapturedCommit?: boolean;
  /**
   * With `allowCapturedCommit`: the captured commit the caller knows was integrated. When the manifest records a
   * different (newer) capture, for example by a continuation that reused the checkout, the removal is refused.
   */
  integratedCommit?: string;
}): Promise<{ removed: boolean; reason?: string }> {
  try {
    const commonDir = await realpath(opts.gitCommonDir);
    const target = resolve(worktree.path);
    const jobId = basename(target);
    const storage = opts.worktreesDir
      ? await resolveStoragePath(resolve(opts.worktreesDir))
      : dirname(dirname(target));
    if (!SAFE_JOB_ID.test(jobId) || target !== join(storage, repoHash(commonDir), jobId)) {
      throw new Error("Worktree path is outside its expected repository storage.");
    }

    const gitOpts: GitOptions = { jobId };
    return await withRepoLock(commonDir, opts.locksDir ?? getLocksDir(), async () => {
      const metadata = manifestPath(target, jobId);
      if (await realpath(metadata) !== metadata) throw new Error("Worktree manifest path is not canonical.");
      const manifest = JSON.parse(await readFile(metadata, "utf8")) as WorktreeManifest;
      const branch = worktree.branch;
      if (manifest.path !== target || manifest.jobId !== jobId || manifest.gitCommonDir !== commonDir ||
          manifest.branch !== branch || manifest.baseCommit !== worktree.base_commit ||
          (branch !== DETACHED_BRANCH && branch !== `orch/${jobId}`)) {
        throw new Error("Worktree ownership could not be verified.");
      }
      const repo = ["--git-dir", commonDir];
      const captured = opts.allowCapturedCommit === true && !opts.force;
      if (captured && opts.integratedCommit !== undefined && manifest.resultCommit !== undefined &&
          manifest.resultCommit !== opts.integratedCommit) {
        return { removed: false, reason: "Worktree holds a newer captured result than the integrated one." };
      }
      let expectedTip = worktree.base_commit;
      let stashedSeeds: StashedSeed[] = [];
      let seedTrash: string | undefined;
      const registered = (await registeredWorktreePaths(commonDir, gitOpts)).has(target);
      if (registered) {
        if (await realpath(target) !== target) throw new Error("Worktree path is not canonical.");
        await verifyCheckout(target, commonDir, gitOpts);
        if (!opts.force) {
          // Every check runs before a seeded path is deleted: a refused removal leaves the checkout exactly as it was.
          const seeded = isWorktreeManifest(manifest) ? manifest.seededPaths ?? [] : [];
          const state = seeded.length > 0
            ? await stateExcludingSeeds(target, worktree.base_commit, seeded, gitOpts) : await inspectWorktree(worktree, 0, [], gitOpts);
          if (state.dirty) return { removed: false, reason: "Worktree has tracked or untracked changes." };
          if (state.has_ignored_files) return { removed: false, reason: "Worktree contains ignored files." };
          // `status` does not look at a flagged file, so an edit hidden behind the flag would be deleted unseen. In a
          // sparse checkout an absent skip-worktree file is an ordinary exclusion; a present one still hides an edit.
          const sparse = await isSparseCheckout(target, gitOpts);
          const hidesEdit = (entry: HiddenIndexEntry) => entry.assumeUnchanged || !sparse || presentInWorktree(target, entry.path);
          if ((await hiddenIndexEntries(target, gitOpts, hidesEdit, 1)).length > 0) {
            return { removed: false, reason: "Worktree has tracked files hidden by assume-unchanged or skip-worktree flags." };
          }
          if (captured) {
            const head = (await git(target, ["rev-parse", "--verify", "HEAD"], gitOpts)).trim();
            if (head !== worktree.base_commit && head !== manifest.resultCommit) {
              return { removed: false, reason: "Worktree HEAD moved beyond the captured result commit." };
            }
            // Checked before the checkout is removed, so a refusal never leaves a half-removed worktree behind.
            expectedTip = await capturedBranchTip(commonDir, branch, manifest, worktree.base_commit, gitOpts);
          } else if (state.head_moved) {
            return { removed: false, reason: "Worktree HEAD moved from the base commit." };
          }
          if (seeded.length > 0) {
            const problem = await seedOwnershipProblem(target, manifest);
            if (problem) return { removed: false, reason: problem };
            // A locked worktree is refused by Git whatever its state; that is known before any seed is touched (M8).
            const lockReason = await worktreeLockedReason(commonDir, target, gitOpts);
            if (lockReason !== undefined) return { removed: false, reason: `Worktree is locked (${lockReason}).` };
            seedTrash = join(dirname(metadata), `seed-removal-${randomUUID()}`);
            stashedSeeds = await stashSeededPaths(target, seeded, seedTrash);
          }
        }
        try {
          await git(commonDir, [...repo, "worktree", "remove", ...(opts.force ? ["--force"] : []), "--", target], { ...gitOpts, filters: true });
        } catch (error) {
          // A refused removal leaves the checkout, seeded dependencies included, exactly as it was (M8).
          if (stashedSeeds.length > 0) {
            try {
              await restoreSeededPaths(target, stashedSeeds);
            } catch (restoreError) {
              // The stash directory is kept: it still holds the seeds that could not be put back.
              throw new Error(`${errorMessage(error)} Seeded dependencies could not be restored (kept in ${seedTrash}): ${errorMessage(restoreError)}`, { cause: error });
            }
          }
          if (seedTrash !== undefined) await rm(seedTrash, { recursive: true, force: true });
          throw error;
        }
        if (seedTrash !== undefined) await rm(seedTrash, { recursive: true, force: true });
      } else if (await pathExists(target)) {
        // A prior removal may have succeeded before branch or manifest cleanup failed.
        throw new Error("Worktree path is not registered with the source repository.");
      } else if (captured) {
        expectedTip = await capturedBranchTip(commonDir, branch, manifest, worktree.base_commit, gitOpts);
      }
      await deleteBranch(commonDir, branch, expectedTip, opts.force === true, jobId);
      await unlink(metadata);
      await rm(getWorktreeCargoTargetDir(target), { recursive: true, force: true });
      await rmdir(dirname(metadata));
      return { removed: true };
    });
  } catch (error) {
    return { removed: false, reason: errorMessage(error) };
  }
}

const MAX_GIT_LINK_BYTES = 4096;
const GITDIR_LINE = /^gitdir:\s*(.+?)\s*$/m;

/**
 * Confirms that `worktree.path` is still the exact worktree this orchestrator registered for the job, before anything is
 * inspected in it: the canonical path is unchanged, its `.git` file is a link into this repository's worktree
 * administration whose back-link points here, Git still lists it, and the manifest written at creation names it.
 * Returns undefined when the identity holds, otherwise the reason it does not.
 */
export async function verifyWorktreeIdentity(worktree: WorktreeInfo, gitCommonDir: string): Promise<string | undefined> {
  try {
    const commonDir = await realpath(gitCommonDir);
    const target = resolve(worktree.path);
    const jobId = basename(target);
    if (!SAFE_JOB_ID.test(jobId)) return "the worktree directory name is not a job ID";
    if (await realpath(target) !== target) return "the worktree path is not canonical (it is, or passes through, a symbolic link)";

    const marker = join(target, ".git");
    const markerInfo = await lstat(marker);
    if (!markerInfo.isFile() || markerInfo.size > MAX_GIT_LINK_BYTES) return "the worktree .git entry is not a linked-worktree file";
    const link = GITDIR_LINE.exec(await readFile(marker, "utf8"));
    if (!link) return "the worktree .git file has no gitdir link";
    const adminDir = await realpath(resolve(target, link[1]));
    if (dirname(adminDir) !== join(commonDir, "worktrees")) return "the worktree is linked to another repository";
    const backLink = (await readFile(join(adminDir, "gitdir"), "utf8")).trim();
    if (await realpath(dirname(resolve(adminDir, backLink))) !== target) return "the repository links this worktree name to another directory";
    if (!(await registeredWorktreePaths(commonDir, { jobId })).has(target)) return "Git no longer lists this worktree";

    const manifest = JSON.parse(await readFile(manifestPath(target, jobId), "utf8")) as Partial<WorktreeManifest>;
    if (manifest.path !== target || manifest.gitCommonDir !== commonDir || manifest.baseCommit !== worktree.base_commit) {
      return "the worktree manifest does not match this worktree";
    }
    return undefined;
  } catch (error) {
    return `the worktree could not be verified (${errorMessage(error)})`;
  }
}

/** One `refs/orch/snapshots/*` or `refs/orch/undo/*` ref with the commit it names and that commit's committer time. */
export interface OrchRefEntry {
  ref: string;
  commit: string;
  /** Committer time of `commit` in epoch milliseconds: when the snapshot or undo commit was written. */
  committedAt: number;
}

const ORCH_REF_NAMESPACES = [SNAPSHOT_REF_PREFIX, UNDO_REF_PREFIX] as const;
const MAX_ORCH_REF_LISTING_BYTES = 16 * 1024 * 1024;

function isOrchRef(ref: string): boolean {
  return ORCH_REF_NAMESPACES.some((prefix) => ref.startsWith(prefix) && SAFE_JOB_ID.test(ref.slice(prefix.length)));
}

/**
 * Every snapshot and undo ref of the repository. A symbolic ref in these namespaces is not listed (R1): it names no
 * snapshot commit of its own, and acting on it would act on whatever branch it points at.
 */
export async function listOrchRefs(gitCommonDir: string, opts: { signal?: AbortSignal } = {}): Promise<OrchRefEntry[]> {
  const commonDir = await realpath(gitCommonDir);
  const output = await git(commonDir, [
    "--git-dir", commonDir, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)",
    ...ORCH_REF_NAMESPACES.map((prefix) => prefix.slice(0, -1)),
  ], { signal: opts.signal, maxBuffer: MAX_ORCH_REF_LISTING_BYTES });
  const entries: OrchRefEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [ref, commit, seconds, symref] = line.split("\0");
    if (!ref || !isOrchRef(ref) || symref || !GIT_OBJECT_ID.test(commit ?? "") || !/^\d+$/.test(seconds ?? "")) continue;
    entries.push({ ref, commit, committedAt: Number(seconds) * 1000 });
  }
  return entries;
}

/**
 * Deletes a snapshot or undo ref only while it still names `expected` (atomic `git update-ref -d <ref> <expected>`).
 * `--no-deref` deletes the ref itself even when it is a symbolic ref, never the branch it points at (R1).
 */
export async function deleteOrchRef(gitCommonDir: string, ref: string, expected: string): Promise<void> {
  if (!isOrchRef(ref) || !GIT_OBJECT_ID.test(expected)) throw new Error(`Refusing to delete ${JSON.stringify(ref)}.`);
  const commonDir = await realpath(gitCommonDir);
  await git(commonDir, ["--git-dir", commonDir, "update-ref", "--no-deref", "-d", ref, expected]);
}

/** The registry of repositories holding retained undo refs: next to the locks directory, in the orchestrator state directory. */
export function orchRefRegistryPath(locksDir?: string): string {
  return join(dirname(resolve(locksDir ?? getLocksDir())), ORCH_REF_REGISTRY_NAME);
}

interface OrchRefRegistryEntry {
  git_common_dir: string;
  /** ISO-8601 time of the latest registration. */
  registered_at: string;
}

function isRegistryEntry(value: unknown): value is OrchRefRegistryEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.git_common_dir === "string" && isAbsolute(entry.git_common_dir) &&
    typeof entry.registered_at === "string" && Number.isFinite(Date.parse(entry.registered_at));
}

/** Registered repositories; a missing registry has none. An unreadable or malformed one throws, so it is never overwritten. */
async function readOrchRefRegistry(path: string): Promise<OrchRefRegistryEntry[]> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, SAFE_READ_FLAGS);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`The undo-ref registry ${path} is not a regular file.`);
    const buffer = Buffer.allocUnsafe(MAX_REGISTRY_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_REGISTRY_BYTES) throw new Error(`The undo-ref registry ${path} is too large.`);
    const parsed = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as { repositories?: unknown };
    if (!Array.isArray(parsed.repositories) || !parsed.repositories.every(isRegistryEntry)) {
      throw new Error(`The undo-ref registry ${path} is malformed; repair or delete it.`);
    }
    return parsed.repositories;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Rewrites the registry under its own lock (never a repository lock, so holding one while registering cannot deadlock). */
async function updateOrchRefRegistry(
  locksDir: string | undefined,
  update: (entries: OrchRefRegistryEntry[]) => Promise<OrchRefRegistryEntry[] | undefined> | OrchRefRegistryEntry[] | undefined,
): Promise<void> {
  const path = orchRefRegistryPath(locksDir);
  await withRepoLock(path, locksDir ?? getLocksDir(), async () => {
    const next = await update(await readOrchRefRegistry(path));
    if (next === undefined) return;
    const content = JSON.stringify({ version: 1, repositories: next });
    // M10: a registry the reader would refuse (see `readOrchRefRegistry`) is never written over a readable one.
    if (Buffer.byteLength(content) > MAX_REGISTRY_BYTES) {
      throw new Error(`The undo-ref registry would exceed ${MAX_REGISTRY_BYTES} bytes; it was left unchanged.`);
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, content, { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  });
}

/**
 * Records that the repository holds an undo ref, so cleanup finds it after its worktree manifests are gone and after a
 * restart (M10). Call before writing the ref: a registered repository without refs is harmless, an unregistered ref is not.
 * The entry is pinned against eviction for a lease window (`REGISTRATION_LEASE_MS`), and callers register once more after the
 * ref is written. `maxRepositories` is a test seam for the capacity.
 */
export async function registerOrchRefRepository(
  gitCommonDir: string, opts: { locksDir?: string; maxRepositories?: number } = {},
): Promise<void> {
  const commonDir = await realpath(gitCommonDir);
  await updateOrchRefRegistry(opts.locksDir, async (entries) => {
    const fresh = { git_common_dir: commonDir, registered_at: new Date().toISOString() };
    return makeRoomInRegistry([fresh, ...entries.filter((entry) => entry.git_common_dir !== commonDir)], opts.maxRepositories);
  });
}

/** True unless the repository is gone or holds no `refs/orch/*` ref; one that cannot be inspected counts as active. */
async function holdsLiveOrchRefs(entry: OrchRefRegistryEntry): Promise<boolean> {
  try {
    return (await listOrchRefs(entry.git_common_dir)).length > 0;
  } catch (error) {
    return !hasCode(error, "ENOENT");
  }
}

function registryFits(entries: readonly OrchRefRegistryEntry[], maxRepositories: number): boolean {
  return entries.length <= maxRepositories &&
    Buffer.byteLength(JSON.stringify({ version: 1, repositories: entries })) <= MAX_REGISTRY_BYTES;
}

/**
 * M10: keeps a registry (newest first, the entry just registered first) within its count and size limits by dropping
 * repositories that no longer hold a `refs/orch/*` ref, oldest first. A repository with live refs is never evicted, and
 * neither is one registered within `REGISTRATION_LEASE_MS` (its ref may not be published yet): when only such repositories
 * are left over the limit, registering fails loudly instead of losing track of their refs.
 */
async function makeRoomInRegistry(
  entries: OrchRefRegistryEntry[], maxRepositories = MAX_REGISTERED_REPOSITORIES,
): Promise<OrchRefRegistryEntry[]> {
  const kept = [...entries];
  const leaseStart = Date.now() - REGISTRATION_LEASE_MS;
  for (let index = kept.length - 1; index > 0 && !registryFits(kept, maxRepositories); index--) {
    if (Date.parse(kept[index].registered_at) >= leaseStart) continue;
    if (!(await holdsLiveOrchRefs(kept[index]))) kept.splice(index, 1);
  }
  if (!registryFits(kept, maxRepositories)) {
    throw new Error(
      `The undo-ref registry is full of repositories that still hold or are about to hold refs/orch refs (limit ${maxRepositories} ` +
      "repositories); delete expired refs (agrmcp worktrees clean) and retry.",
    );
  }
  return kept;
}

/** Repositories registered by `registerOrchRefRepository`, newest first. */
export async function listOrchRefRepositories(opts: { locksDir?: string } = {}): Promise<string[]> {
  return (await readOrchRefRegistry(orchRefRegistryPath(opts.locksDir))).map((entry) => entry.git_common_dir);
}

/**
 * Drops repositories from the registry. Only entries registered before `registeredBefore` (epoch milliseconds) are
 * dropped: a repository registered again meanwhile may already hold a new undo ref.
 */
export async function unregisterOrchRefRepositories(
  gitCommonDirs: readonly string[], registeredBefore: number, opts: { locksDir?: string } = {},
): Promise<void> {
  if (gitCommonDirs.length === 0) return;
  const dropped = new Set(gitCommonDirs);
  await updateOrchRefRegistry(opts.locksDir, (entries) => {
    const kept = entries.filter((entry) => !dropped.has(entry.git_common_dir) || Date.parse(entry.registered_at) >= registeredBefore);
    return kept.length === entries.length ? undefined : kept;
  });
}
