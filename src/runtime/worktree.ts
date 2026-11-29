import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, type Dirent } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { getLocksDir, getWorktreesDir } from "../config/paths.js";
import { redactSecrets } from "../logging.js";
import type { RunMode, StructuredError, WorktreeInfo } from "../types.js";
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
}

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
  input?: string;
}

async function runGit(cwd: string, args: string[], opts: GitOptions): Promise<string> {
  const invocation = gitInvocation([...GIT_OPTIONS, ...(opts.config ?? []), ...args]);
  const pending = execFileAsync(invocation.command, invocation.args, {
    cwd,
    env: { ...isolatedGitEnvironment(opts.jobId), ...opts.env },
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 4 * 1024 * 1024,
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
    ...(await tracksExecutableBit(probeDir) ? ["-c", "core.filemode=true"] : []),
  ];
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
      const ref = opts.baseRef || "HEAD";
      let sha: string;
      try {
        sha = (await git(topLevel, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], gitOpts)).trim();
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error(`Cannot resolve worktree base ref ${JSON.stringify(ref)} to a commit.`, { cause: error });
      }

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
        await git(topLevel, ["worktree", "add", ...options, "--", target, sha], { ...gitOpts, filters: true });
        added = true;
        signal?.throwIfAborted();
        const effectiveCwd = await realpath(join(target, relativeCwd));
        if (!isInsidePath(target, effectiveCwd) || !(await stat(effectiveCwd)).isDirectory()) {
          throw new Error("The working directory is absent or outside the new worktree.");
        }
        const manifest: WorktreeManifest = { jobId: opts.jobId, gitCommonDir: commonDir, path: target, branch, baseCommit: sha };
        await writeFile(metadata, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
        return {
          worktree: { path: target, branch, base_commit: sha, relative_cwd: relativeCwd },
          effectiveCwd,
          warnings: opts.isDirty
            ? ["Uncommitted and untracked changes in the source checkout are not copied into the worktree."]
            : [],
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

function readStatus(status: string): { changed: string[]; untracked: string[]; ignored: boolean } {
  const entries = status.split("\0");
  const changed: string[] = [];
  const untracked: string[] = [];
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
    if (/[RC]/.test(code)) changed.push(entries[++index]);
  }
  return { changed, untracked, ignored };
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
  return MANIFEST_STRING_FIELDS.every((field) => typeof record[field] === "string") &&
    MANIFEST_OPTIONAL_FIELDS.every((field) => record[field] === undefined || typeof record[field] === "string");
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
    const config = await captureConfig(dirname(metadata));
    const captureRead: GitOptions = { ...readOpts, config };
    const captureFiles: GitOptions = { ...fileOpts, config };
    await revealHiddenEdits(target, captureRead);
    const status = readStatus(await git(
      target, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", IGNORE_SUBMODULES], captureFiles,
    ));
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
      const registered = (await registeredWorktreePaths(commonDir, gitOpts)).has(target);
      if (registered) {
        if (await realpath(target) !== target) throw new Error("Worktree path is not canonical.");
        await verifyCheckout(target, commonDir, gitOpts);
        if (!opts.force) {
          const state = await inspectWorktree(worktree, 0, [], gitOpts);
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
        }
        await git(commonDir, [...repo, "worktree", "remove", ...(opts.force ? ["--force"] : []), "--", target], { ...gitOpts, filters: true });
      } else if (await pathExists(target)) {
        // A prior removal may have succeeded before branch or manifest cleanup failed.
        throw new Error("Worktree path is not registered with the source repository.");
      } else if (captured) {
        expectedTip = await capturedBranchTip(commonDir, branch, manifest, worktree.base_commit, gitOpts);
      }
      await deleteBranch(commonDir, branch, expectedTip, opts.force === true, jobId);
      await unlink(metadata);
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
