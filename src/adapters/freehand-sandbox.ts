/**
 * Linux readonly sandbox for the Freehand CLI, built on bubblewrap (`bwrap`).
 *
 * Freehand has no sandbox of its own, so a readonly run is wrapped: the whole filesystem is read-only, `/tmp` is empty, the
 * user's real Freehand home, the orchestrator's own config and state (every run directory included), the host temporary
 * directories (`TMPDIR`, `TEMP`, `TMP`) and `XDG_RUNTIME_DIR` are masked, and the job's scoped Freehand home is the only
 * writable path. `bwrap` resolves every bind source in the host mount namespace, so masking the state directory never hides
 * the job's own home, which is bound in afterwards. A working directory inside a private, temporary or socket directory (or
 * holding one) is refused; one that a mask (or the empty `/tmp`) would otherwise hide is bound back read-only, as are the
 * binary and its shebang interpreter, and every mask a rebind could have restored is applied again on top. A functional
 * self-test runs a miniature of this exact topology once per binary (cached), and the sandbox fails closed with
 * `SANDBOX_UNAVAILABLE`: an isolation flag is never dropped.
 *
 * The refusals and the hide/expose layers are computed backend-neutrally by `computeFreehandSandboxTopology`, which the
 * other native backends (Landlock in `freehand-sandbox-landlock.ts`) consume so every backend hides the same paths.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getStateDir, getUserConfigPath } from "../config/paths.js";
import { resolveShebangInterpreter } from "./freehand-credentials.js";
import {
  buildFreehandLandlockInvocation, clearLandlockProbeCache, probeFreehandLandlock,
} from "./freehand-sandbox-landlock.js";
import {
  buildFreehandSeatbeltInvocation, clearSeatbeltProbeCache, probeFreehandSeatbelt,
} from "./freehand-sandbox-seatbelt.js";
import { clearWslProbeCache } from "./freehand-wsl.js";
import { adapterError, execProbe, resolveBinary } from "./probe-utils.js";

/** Where the job's scoped Freehand home appears inside the sandbox. */
export const SANDBOX_FREEHAND_HOME = "/tmp/agrmcp-fh-home";
/** The synthetic empty `HOME` of a sandboxed run (`<job fh-home>/home` bound in), so no host shell profile is ever sourced. */
export const SANDBOX_HOME = `${SANDBOX_FREEHAND_HOME}/home`;
/** Name of the empty home directory inside a job's Freehand home. */
export const JOB_HOME_DIR_NAME = "home";

/** Native readonly sandbox backends: Linux bubblewrap, Linux Landlock + seccomp, macOS Seatbelt, Windows WSL2. */
export type FreehandSandboxKind = "bwrap" | "landlock" | "seatbelt" | "wsl2";

/** Backend-neutral outcome of a sandbox self-test, for doctor and health reporting. */
export interface FreehandSandboxProbeResult {
  available: boolean;
  backend?: FreehandSandboxKind;
  /** The sandbox launcher executable (`bwrap`, the Python interpreter, `/usr/bin/sandbox-exec` or `wsl.exe`). */
  binaryPath?: string;
  /** A short truthful description of the enforced isolation. */
  detail?: string;
  /** Why the backend is unavailable (when `available` is false). */
  reason?: string;
  /** The Landlock ABI version of the running kernel. */
  abi?: number;
  /** The WSL2 distribution that hosts the sandbox. */
  wslDistro?: string;
}

export interface BwrapProbeResult {
  available: boolean;
  bwrapPath?: string;
  reason?: string;
}

/** How a readonly Freehand run is launched by one backend: the command, and the scoped paths it exposes to Freehand. */
export interface FreehandReadonlyLaunch {
  backend: FreehandSandboxKind;
  command: string;
  args: string[];
  /** The `FREEHAND_HOME` the sandboxed Freehand sees. */
  sandboxFreehandHome: string;
  /** The synthetic empty `HOME` the sandboxed Freehand sees. */
  sandboxHome: string;
  /** The only writable temporary directory the sandboxed Freehand sees. */
  sandboxTmpDir: string;
  /** Environment variables the backend needs on top of the job environment. */
  extraEnv?: Record<string, string>;
  /** Extra directories the runner must remove after the run. */
  extraTempDirs?: string[];
}

/** The inputs of a readonly Freehand run shared by every backend. */
export interface FreehandBwrapInput {
  binaryPath: string;
  freehandArgs: readonly string[];
  cwd: string;
  jobFreehandHome: string;
  realFreehandHome: string;
  homeDir?: string;
  env: NodeJS.ProcessEnv;
  skillsSourceDir?: string;
  maskedExtraDirs?: readonly string[];
  /** The orchestrator's runs directory (the parent of the job directory); masked even when it is custom. */
  runsDir?: string;
  /** The resolved `bwrap` executable; looked up on PATH when omitted. */
  bwrapPath?: string;
}

const BWRAP_BINARY = "bwrap";
const SANDBOX_TMP = "/tmp";
const DEV_NULL = "/dev/null";
const SELF_TEST_TIMEOUT_MS = 10_000;
const SELF_TEST_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SELF_TEST_CACHE_ENTRIES = 64;
const MAX_REASON_CHARS = 300;
const MAX_GIT_ROOT_LEVELS = 64;
const MAX_GIT_POINTER_BYTES = 4096;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
/** Credential files of a Freehand home whose symlink targets must stay unreadable through the read-only root. */
const FREEHAND_SECRET_FILES = ["auth.json", "config.json"] as const;
/** Orchestrator state subdirectories that are private to other jobs (leases, plans, locks). */
const PRIVATE_STATE_SUBDIRS = ["runs", "plans", "locks"] as const;

/** Isolation flags shared by the self-test and the real run; kept in one place so the test proves what the run uses. */
const BASE_ISOLATION_ARGS: readonly string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", SANDBOX_TMP];
const NAMESPACE_ARGS: readonly string[] = [
  "--unshare-user", "--cap-drop", "ALL", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session",
];

interface CachedProbe {
  at: number;
  result: BwrapProbeResult;
}

const probeCache = new Map<string, CachedProbe>();

/** Forgets every cached sandbox verdict: bubblewrap, Landlock, Seatbelt and the WSL2 probe. */
export function clearFreehandSandboxCache(): void {
  probeCache.clear();
  clearLandlockProbeCache();
  clearSeatbeltProbeCache();
  clearWslProbeCache();
}

function cachedProbe(key: string, now: number): BwrapProbeResult | undefined {
  const entry = probeCache.get(key);
  if (entry === undefined) return undefined;
  if (now - entry.at > SELF_TEST_CACHE_TTL_MS) {
    probeCache.delete(key);
    return undefined;
  }
  return entry.result;
}

function rememberProbe(key: string, result: BwrapProbeResult, now: number): void {
  probeCache.delete(key);
  probeCache.set(key, { at: now, result });
  while (probeCache.size > MAX_SELF_TEST_CACHE_ENTRIES) probeCache.delete(probeCache.keys().next().value!);
}

export function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_REASON_CHARS ? flat : flat.slice(-MAX_REASON_CHARS);
}

export function sandboxUnavailable(message: string) {
  const error = adapterError("SANDBOX_UNAVAILABLE", message, false);
  error.failure_scope = "harness";
  return error;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

export function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** True when `child` is `parent` or lies inside it (both already resolved). */
export function containsPath(parent: string, child: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

function strictlyInside(parent: string, child: string): boolean {
  return child !== parent && containsPath(parent, child);
}

function overlaps(left: string, right: string): boolean {
  return containsPath(left, right) || containsPath(right, left);
}

/** The lexical and canonical spellings of a path that exist as directories (both kept when they differ). */
function existingDirectorySpellings(path: string): string[] {
  const lexical = resolve(path);
  const spellings = new Set<string>();
  if (isExistingDirectory(lexical)) spellings.add(lexical);
  const canonical = realOrResolved(lexical);
  if (canonical !== lexical && isExistingDirectory(canonical)) spellings.add(canonical);
  return [...spellings];
}

/** Lexical and canonical spellings of a path, whether or not it exists (for containment checks). */
function bothSpellings(path: string): string[] {
  const lexical = resolve(path);
  return [...new Set([lexical, realOrResolved(lexical)])];
}

/** Sorted outermost first, without any directory that lies inside another one of the list. */
function outermostOnly(paths: Iterable<string>): string[] {
  const unique = [...new Set(paths)].sort((left, right) => left.length - right.length);
  return unique.filter((dir, index) => !unique.slice(0, index).some((outer) => containsPath(outer, dir)));
}

export interface GitCheckout {
  root: string;
  gitDir?: string;
  commonDir?: string;
}

function readSmallText(path: string): string | undefined {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_GIT_POINTER_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The checkout holding `start` (already canonical): its top level, and for a linked worktree its private git directory
 * and the shared common directory (`.git` file `gitdir:` pointer plus `commondir`). Read from files only, bounded.
 */
function findGitCheckout(start: string): GitCheckout | undefined {
  let dir = start;
  for (let level = 0; level < MAX_GIT_ROOT_LEVELS; level += 1) {
    const marker = join(dir, ".git");
    let info;
    try {
      info = lstatSync(marker);
    } catch {
      info = undefined;
    }
    if (info?.isDirectory()) return { root: dir };
    if (info?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readSmallText(marker) ?? "")?.[1]?.trim();
      if (pointer === undefined) return { root: dir };
      const gitDir = realOrResolved(isAbsolute(pointer) ? pointer : resolve(dir, pointer));
      const common = readSmallText(join(gitDir, "commondir"))?.trim();
      const commonDir = common ? realOrResolved(isAbsolute(common) ? common : resolve(gitDir, common)) : gitDir;
      return { root: dir, gitDir, commonDir };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** The directories a `.git` pointer target may never be, hold, or sit inside (all already in both spellings). */
interface GitPointerGuards {
  strictlyPrivate: readonly string[];
  stateDirs: readonly string[];
  /** Host `TMPDIR` / `TEMP` / `TMP` and `XDG_RUNTIME_DIR`. */
  tempRoots: readonly string[];
  hiddenByMasks: (path: string) => boolean;
}

/**
 * Refuses (fail closed) a linked worktree whose `.git` file (`gitdir:`) or `commondir` points at a directory the readonly
 * sandbox must hide: the same private-directory and temporary/socket-directory refusals as the working directory, before
 * either path is rebound. The pointers are repository content, so they are never trusted to name a safe directory: one that
 * is `/tmp` (or an ancestor of it) or the sandbox's Freehand home mount point, overlaps a Freehand home, the agrmcp config,
 * a private state directory, the state directory itself, a host temporary directory or `XDG_RUNTIME_DIR`, or that would be
 * rebound from a masked location (such as a socket directory under `/tmp`) without looking like a git directory, is refused.
 */
function assertSafeGitPointerTargets(checkout: GitCheckout | undefined, guards: GitPointerGuards): void {
  if (checkout?.gitDir === undefined) return;
  const targets = [
    { label: "gitdir", path: checkout.gitDir, marker: (dir: string) => isRegularFile(join(dir, "HEAD")) },
    { label: "commondir", path: checkout.commonDir ?? checkout.gitDir, marker: (dir: string) => isExistingDirectory(join(dir, "objects")) },
  ];
  for (const { label, path, marker } of targets) {
    const refuse = (where: string) => sandboxUnavailable(
      `The checkout's ${label} pointer targets ${where}, which the readonly sandbox must hide. Run from another checkout.`);
    if (containsPath(path, SANDBOX_TMP)) throw refuse("/tmp or one of its ancestors");
    if (overlaps(SANDBOX_FREEHAND_HOME, path)) throw refuse(`${SANDBOX_FREEHAND_HOME}, where the sandbox mounts the job's Freehand home`);
    if (guards.strictlyPrivate.some((dir) => overlaps(dir, path))) {
      throw refuse("a private directory (the Freehand home, the agrmcp config or a runs, plans or locks directory)");
    }
    if (guards.stateDirs.includes(path)) throw refuse("the agrmcp state directory");
    if (guards.tempRoots.some((dir) => overlaps(dir, path))) {
      throw refuse("a host temporary or socket directory (TMPDIR, TEMP, TMP or XDG_RUNTIME_DIR)");
    }
    if (isExistingDirectory(path) && guards.hiddenByMasks(path) && !marker(path)) {
      throw refuse("a masked directory (for example under /tmp) that is not a git directory");
    }
  }
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

/**
 * Runs `<binary> --version` inside a miniature of a real run's topology: the base isolation, a masked directory, a
 * read-only rebind of a working directory under the empty `/tmp`, the writable job home with its read-only `config.json`,
 * the namespaces and `--chdir`. Any failure (bwrap missing, user namespaces blocked, a mount step refused, the CLI not
 * starting inside the sandbox) reports the sandbox as unavailable; it is never weakened and retried.
 */
export async function probeFreehandBwrap(opts: {
  binaryPath: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  bwrapPath?: string;
  execFn?: typeof execProbe;
}): Promise<BwrapProbeResult> {
  if ((opts.platform ?? process.platform) !== "linux") {
    return { available: false, reason: "Bubblewrap (bwrap) readonly sandbox is only available on Linux." };
  }
  const bwrapPath = opts.bwrapPath ?? resolveBinary(BWRAP_BINARY);
  if (bwrapPath === undefined) return { available: false, reason: "Bubblewrap (bwrap) was not found on PATH." };
  const binary = realOrResolved(opts.binaryPath);
  const key = `${bwrapPath}\0${binary}`;
  const now = Date.now();
  const cached = cachedProbe(key, now);
  if (cached !== undefined) return cached;
  const run = opts.execFn ?? execProbe;
  let scratch: string | undefined;
  try {
    try {
      scratch = await realpath(await mkdtemp(join(tmpdir(), "agrmcp-bwrap-test-")));
    } catch (error) {
      // A scratch directory that cannot be made says nothing lasting about bwrap: not cached.
      return { available: false, bwrapPath, reason: `The bubblewrap self-test could not prepare its scratch directory (${(error as NodeJS.ErrnoException).code ?? "error"}).` };
    }
    const fhHome = join(scratch, "fh-home");
    const masked = join(scratch, "masked");
    const cwd = join(scratch, "cwd");
    await mkdir(join(fhHome, JOB_HOME_DIR_NAME), { recursive: true, mode: PRIVATE_DIR_MODE });
    await mkdir(masked, { mode: PRIVATE_DIR_MODE });
    await mkdir(cwd, { mode: PRIVATE_DIR_MODE });
    await writeFile(join(fhHome, "config.json"), "{}\n", { mode: PRIVATE_FILE_MODE });
    // The launcher's interpreter (and its venv) under the empty /tmp is restored the way a real run restores it.
    const launcher = launcherPaths(binary, process.env);
    const venv = launcher.venvRoot !== undefined && strictlyInside(SANDBOX_TMP, launcher.venvRoot) ? launcher.venvRoot : undefined;
    const launcherFiles = [...new Set([binary, ...launcher.interpreterFiles])]
      .filter((file) => containsPath(SANDBOX_TMP, file) && (venv === undefined || !containsPath(venv, file)));
    const args = [
      ...BASE_ISOLATION_ARGS,
      "--tmpfs", masked,
      "--ro-bind", cwd, cwd,
      ...(venv !== undefined ? ["--ro-bind", venv, venv] : []),
      ...launcherFiles.flatMap((file) => ["--ro-bind", file, file]),
      "--bind", fhHome, SANDBOX_FREEHAND_HOME,
      "--ro-bind", join(fhHome, "config.json"), `${SANDBOX_FREEHAND_HOME}/config.json`,
      ...NAMESPACE_ARGS,
      "--chdir", cwd,
      "--", binary, "--version",
    ];
    const output = await run(bwrapPath, args, opts.timeoutMs ?? SELF_TEST_TIMEOUT_MS, {
      env: { PATH: process.env.PATH ?? "", HOME: SANDBOX_HOME, FREEHAND_HOME: SANDBOX_FREEHAND_HOME, TMPDIR: SANDBOX_TMP },
    });
    const detail = oneLine(output.stderr || output.stdout);
    const result: BwrapProbeResult = output.ok
      ? { available: true, bwrapPath }
      : {
        available: false,
        bwrapPath,
        reason: `The bubblewrap self-test failed (${output.timedOut ? "timed out" : `exit ${output.exitCode ?? "n/a"}`})` +
          `${detail ? `: ${detail}` : ""}. The readonly sandbox needs unprivileged user namespaces.`,
      };
    // A timed-out or killed self-test says nothing lasting about the host; only a definite verdict is cached.
    if (!output.timedOut) rememberProbe(key, result, now);
    return result;
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Run topology
// ---------------------------------------------------------------------------

/**
 * The skills directory to mount, or undefined. It must be a real directory and must neither be, hold, nor sit inside a
 * Freehand home (except exactly `<home>/skills`) or any private orchestrator directory, so the mount never exposes
 * credentials, MCP definitions or other jobs.
 */
function validatedSkillsDir(
  skillsSourceDir: string | undefined, freehandHomes: readonly string[], privateDirs: readonly string[], credentialTargets: readonly string[],
): string | undefined {
  if (skillsSourceDir === undefined) return undefined;
  let real: string;
  try {
    real = realpathSync(skillsSourceDir);
    if (!lstatSync(real).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  for (const home of freehandHomes) {
    if (real === join(home, "skills")) continue;
    if (overlaps(home, real)) return undefined;
  }
  if (credentialTargets.some((target) => overlaps(target, real))) return undefined;
  return privateDirs.some((dir) => overlaps(dir, real)) ? undefined : real;
}

/** Host temporary directories Python's `tempfile.gettempdir()` would consult (`TMPDIR`, `TEMP`, `TMP`), absolute only. */
const HOST_TEMP_ENV = ["TMPDIR", "TEMP", "TMP"] as const;

function absoluteEnvPath(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value && isAbsolute(value) ? value : undefined;
}

export interface LauncherPaths {
  /** The shebang interpreter (lexical and canonical spellings), when the binary is a `#!` script. */
  interpreterFiles: string[];
  /** The interpreter's virtual environment root (holding `pyvenv.cfg`), when it has one. */
  venvRoot?: string;
}

/** What a `#!` launcher needs besides itself to start: its interpreter and, for a Python venv, the venv root. */
function launcherPaths(realBinary: string, env: NodeJS.ProcessEnv): LauncherPaths {
  const interpreter = resolveShebangInterpreter(realBinary, env);
  if (interpreter === undefined) return { interpreterFiles: [] };
  const lexical = resolve(interpreter);
  const venvRoot = dirname(dirname(lexical));
  const hasVenv = venvRoot !== dirname(venvRoot) && readSmallText(join(venvRoot, "pyvenv.cfg")) !== undefined;
  return { interpreterFiles: [...new Set([lexical, realOrResolved(lexical)])], ...(hasVenv ? { venvRoot: realOrResolved(venvRoot) } : {}) };
}

/**
 * What a readonly Freehand run must hide and expose, independent of the backend that enforces it. Layering (later layers
 * win over earlier ones for every path they contain), which `bwrap` applies as mounts and Landlock as a read allowlist:
 * 1. the whole filesystem readable, `/tmp` hidden;
 * 2. `masks` hidden: every sensitive host directory (Freehand homes, agrmcp config and state, the runs directory, the host
 *    `TMPDIR` / `TEMP` / `TMP`, `XDG_RUNTIME_DIR`, extras), outermost only and none under `/tmp`;
 * 3. `rebinds` (directories) and `fileRebinds` (files) visible again: the working directory with its checkout's git
 *    directories, the binary and its shebang interpreter (with its venv when that is safe), when 2 hid them;
 * 4. `remasks` hidden again (every private directory a rebind restored), and `escapedTargets` (credential symlink targets
 *    that would otherwise stay readable) hidden;
 * 5. the job's Freehand home writable (with its `config.json` read-only) and the validated skills directory readable.
 */
export interface FreehandSandboxTopology {
  /** The canonical working directory. */
  realCwd: string;
  realBinary: string;
  /** The canonical job Freehand home (the only writable path). */
  jobHome: string;
  homeDir: string;
  /** Every Freehand home spelling (the real one and the default `~/.freehand`). */
  freehandHomes: string[];
  configDirs: string[];
  stateDirs: string[];
  runsDirs: string[];
  /** Runs, plans and locks directories that belong to other jobs. */
  privateStateDirs: string[];
  /** Freehand homes, agrmcp config and private state: never a cwd, binary or skills source. */
  strictlyPrivate: string[];
  /** Host `TMPDIR` / `TEMP` / `TMP` (absolute, other than `/tmp`), as given. */
  hostTempDirs: string[];
  runtimeDir?: string;
  /** Both spellings of every host temporary and runtime directory. */
  tempRoots: string[];
  launcher: LauncherPaths;
  /** The binary followed by its interpreter files. */
  launcherFiles: string[];
  checkout?: GitCheckout;
  /** Every existing spelling of a sensitive directory (before the outermost filter). */
  maskCandidates: string[];
  masks: string[];
  rebinds: string[];
  fileRebinds: string[];
  remasks: string[];
  /** External credential symlink targets visible after layer 4 would be applied, with their kind. */
  escapedTargets: Array<{ path: string; kind: "file" | "dir" }>;
  /** Every external target of a credential symlink, visible or not. */
  credentialTargets: string[];
  /** The canonical skills directory to expose read-only, when it passed validation. */
  skillsDir?: string;
}

/**
 * Plans a readonly Freehand run for any backend: resolves the paths, applies every refusal (a working directory, binary,
 * interpreter or job home that would expose or sit inside a private, temporary or socket directory) and computes the
 * layers described on {@link FreehandSandboxTopology}. Throws `SANDBOX_UNAVAILABLE` on a refusal; never touches the disk
 * beyond reads.
 */
export function computeFreehandSandboxTopology(opts: FreehandBwrapInput): FreehandSandboxTopology {
  const home = opts.homeDir ?? homedir();
  let realCwd: string;
  try {
    realCwd = realpathSync(opts.cwd);
  } catch {
    throw sandboxUnavailable("The working directory could not be resolved, so the Freehand readonly sandbox cannot start.");
  }
  const realBinary = realOrResolved(opts.binaryPath);
  const jobHome = realOrResolved(opts.jobFreehandHome);
  const freehandHomes = [...new Set([...bothSpellings(opts.realFreehandHome), ...bothSpellings(join(home, ".freehand"))])];
  const configDirs = bothSpellings(dirname(getUserConfigPath(opts.env, home)));
  const stateDirs = bothSpellings(getStateDir());
  const runsDirs = opts.runsDir !== undefined ? bothSpellings(opts.runsDir) : [];
  const privateStateDirs = [
    ...runsDirs,
    ...stateDirs.flatMap((dir) => PRIVATE_STATE_SUBDIRS.map((name) => join(dir, name))),
    ...runsDirs.map((dir) => join(dir, "plans")),
  ];
  // Directories that hold credentials, other jobs or the orchestrator's config: never a cwd, binary or skills source.
  const strictlyPrivate = [...freehandHomes, ...configDirs, ...privateStateDirs];
  // Host temporary and socket directories (Python's `tempfile` order, then XDG_RUNTIME_DIR), both spellings each.
  const hostTempDirs = HOST_TEMP_ENV.map((name) => absoluteEnvPath(opts.env, name))
    .filter((path): path is string => path !== undefined && realOrResolved(path) !== SANDBOX_TMP);
  const runtimeDir = absoluteEnvPath(opts.env, "XDG_RUNTIME_DIR");
  const hostTempSpellings = hostTempDirs.flatMap(bothSpellings);
  const runtimeSpellings = runtimeDir !== undefined ? bothSpellings(runtimeDir) : [];
  const launcher = launcherPaths(realBinary, opts.env);

  // ----- Refusals -----
  if (realCwd === SANDBOX_TMP) {
    throw sandboxUnavailable("The working directory is /tmp itself; rebinding it would expose the host's /tmp (sockets included). Run from another directory.");
  }
  if (overlaps(SANDBOX_FREEHAND_HOME, realCwd)) {
    throw sandboxUnavailable(`The working directory overlaps ${SANDBOX_FREEHAND_HOME}, where the sandbox mounts the job's Freehand home. Run from another directory.`);
  }
  if (freehandHomes.some((dir) => containsPath(dir, realCwd))) {
    throw sandboxUnavailable("The working directory lies inside the Freehand home, which the readonly sandbox must hide. Run from another directory.");
  }
  // A rebind of such a working directory would restore a private directory, so it is refused before any mount is planned.
  if (configDirs.some((dir) => containsPath(dir, realCwd)) || privateStateDirs.some((dir) => containsPath(dir, realCwd))) {
    throw sandboxUnavailable("The working directory lies inside the agrmcp config or a private state directory (runs, plans, locks), which the readonly sandbox must hide. Run from another directory.");
  }
  if (stateDirs.includes(realCwd)) {
    throw sandboxUnavailable("The working directory is the agrmcp state directory itself, which the readonly sandbox must hide (only a worktree under it may be used). Run from another directory.");
  }
  if (hostTempSpellings.some((dir) => containsPath(realCwd, dir))) {
    throw sandboxUnavailable("The working directory is (or contains) the host temporary directory (TMPDIR, TEMP or TMP), which the readonly sandbox must hide. Run from another directory.");
  }
  if (runtimeSpellings.some((dir) => overlaps(dir, realCwd))) {
    throw sandboxUnavailable("The working directory overlaps XDG_RUNTIME_DIR (the host's sockets), which the readonly sandbox must hide. Run from another directory.");
  }
  if (runtimeSpellings.some((dir) => overlaps(dir, realBinary) || launcher.interpreterFiles.some((file) => containsPath(dir, file)))) {
    throw sandboxUnavailable("The Freehand binary (or its interpreter) lies inside XDG_RUNTIME_DIR, which the readonly sandbox must hide.");
  }
  if (freehandHomes.some((dir) => containsPath(dir, jobHome))) {
    throw sandboxUnavailable("The job's Freehand home lies inside the real Freehand home, which the readonly sandbox must hide.");
  }
  if (strictlyPrivate.some((dir) => containsPath(dir, realBinary))) {
    throw sandboxUnavailable("The Freehand binary lies inside a private directory (the Freehand home, the agrmcp config or a runs directory) that the readonly sandbox must hide.");
  }
  if (launcher.interpreterFiles.some((file) => strictlyPrivate.some((dir) => containsPath(dir, file)))) {
    throw sandboxUnavailable("The interpreter of the Freehand launcher lies inside a private directory (the Freehand home, the agrmcp config or a runs directory) that the readonly sandbox must hide.");
  }
  if (!isExistingDirectory(jobHome)) {
    throw sandboxUnavailable("The job's Freehand home does not exist, so the readonly sandbox cannot mount it.");
  }

  // ----- Phase 2: masks -----
  const tmpDirCandidates = [...hostTempDirs, ...(runtimeDir !== undefined ? [runtimeDir] : [])];
  const maskCandidates = [
    ...freehandHomes, ...configDirs, ...stateDirs, ...runsDirs, ...tmpDirCandidates, ...(opts.maskedExtraDirs ?? []),
  ].flatMap(existingDirectorySpellings);
  // Anything under /tmp is already hidden by the empty /tmp.
  const masks = outermostOnly(maskCandidates.filter((dir) => !containsPath(SANDBOX_TMP, dir)));
  const hiddenByPhase2 = (path: string) => containsPath(SANDBOX_TMP, path) || masks.some((dir) => containsPath(dir, path));
  const tempRoots = [...hostTempSpellings, ...runtimeSpellings];

  // ----- Phase 3: rebinds of what the masks hid -----
  const checkout = findGitCheckout(realCwd);
  // The git pointers are repository content: refused before either target is planned as a rebind or an allowed path.
  assertSafeGitPointerTargets(checkout, { strictlyPrivate, stateDirs, tempRoots, hiddenByMasks: hiddenByPhase2 });
  const rebindCandidates = [
    realCwd,
    ...(checkout ? [checkout.root, checkout.gitDir, checkout.commonDir] : []),
  ].filter((path): path is string => path !== undefined)
    // Never /tmp itself (or an ancestor of it), and never a directory that holds a Freehand home.
    .filter((path) => !containsPath(path, SANDBOX_TMP) && !freehandHomes.some((dir) => strictlyInside(path, dir) && path !== realCwd))
    .filter((path) => isExistingDirectory(path) && hiddenByPhase2(path));
  // A hidden launcher venv is restored whole (read-only) when it holds no private, temporary or socket directory root, so
  // its interpreter finds `pyvenv.cfg` and its packages; otherwise only the launcher and interpreter files are restored.
  const venvRebind = launcher.venvRoot !== undefined && hiddenByPhase2(launcher.venvRoot) && isExistingDirectory(launcher.venvRoot) &&
    !containsPath(launcher.venvRoot, SANDBOX_TMP) &&
    ![...strictlyPrivate, ...tempRoots, ...freehandHomes].some((dir) => containsPath(launcher.venvRoot!, dir))
    ? launcher.venvRoot : undefined;
  const rebinds = outermostOnly([...rebindCandidates, ...(venvRebind !== undefined ? [venvRebind] : [])]);
  const fileRebinds = [...new Set([realBinary, ...launcher.interpreterFiles])]
    .filter((file) => hiddenByPhase2(file) && !rebinds.some((dir) => containsPath(dir, file)));
  const launcherFiles = [realBinary, ...launcher.interpreterFiles];

  // ----- Phase 4: masks a rebind restored, and credential symlink targets -----
  const remaskCandidates = [...maskCandidates, ...[...strictlyPrivate, ...tmpDirCandidates].flatMap(existingDirectorySpellings)];
  const remasks = outermostOnly(remaskCandidates.filter((dir) =>
    rebinds.some((rebound) => strictlyInside(rebound, dir)) && !containsPath(dir, realCwd) &&
    !launcherFiles.some((file) => containsPath(dir, file))));
  const visibleInSandbox = (path: string) => {
    if (remasks.some((dir) => containsPath(dir, path))) return false;
    if (rebinds.some((dir) => containsPath(dir, path))) return true;
    return !hiddenByPhase2(path);
  };
  const escapedTargets = new Map<string, "file" | "dir">();
  // Every external target of a credential symlink, visible or not: the skills mount may never overlap one.
  const credentialTargets: string[] = [];
  for (const freehandHome of freehandHomes) {
    for (const name of FREEHAND_SECRET_FILES) {
      const link = join(freehandHome, name);
      try {
        if (!lstatSync(link).isSymbolicLink()) continue;
        const target = realpathSync(link);
        credentialTargets.push(target);
        if (!visibleInSandbox(target)) continue;
        escapedTargets.set(target, statSync(target).isDirectory() ? "dir" : "file");
      } catch {
        // Missing file or dangling link: nothing readable to hide.
      }
    }
  }
  if ([...escapedTargets.keys()].some((target) => launcherFiles.some((file) => containsPath(target, file)))) {
    throw sandboxUnavailable("The Freehand binary (or its interpreter) is a credential file of the Freehand home, which the readonly sandbox must hide.");
  }

  const skillsDir = validatedSkillsDir(
    opts.skillsSourceDir, freehandHomes, [...configDirs, ...stateDirs, ...runsDirs, ...privateStateDirs, ...tempRoots], credentialTargets);
  return {
    realCwd, realBinary, jobHome, homeDir: home,
    freehandHomes, configDirs, stateDirs, runsDirs, privateStateDirs, strictlyPrivate,
    hostTempDirs, ...(runtimeDir !== undefined ? { runtimeDir } : {}), tempRoots,
    launcher, launcherFiles, ...(checkout !== undefined ? { checkout } : {}),
    maskCandidates, masks, rebinds, fileRebinds, remasks,
    escapedTargets: [...escapedTargets].map(([path, kind]) => ({ path, kind })),
    credentialTargets,
    ...(skillsDir !== undefined ? { skillsDir } : {}),
  };
}

/**
 * The `bwrap` command line of a readonly Freehand run: the layers of {@link computeFreehandSandboxTopology} as mounts
 * (later mounts sit on top):
 * 1. read-only root, devices, proc, empty `/tmp`;
 * 2. a tmpfs over every mask;
 * 3. read-only rebinds of what 2 hid;
 * 4. tmpfs remasks, and `/dev/null` (or a tmpfs) over every escaped credential target;
 * 5. the job's Freehand home (writable), its read-only `config.json` and the validated skills;
 * 6. the namespaces, `--chdir` and the command.
 */
export function buildFreehandBwrapArgs(
  opts: FreehandBwrapInput,
): { command: string; args: string[]; sandboxFreehandHome: string; sandboxHome: string; cwd: string } {
  const bwrapPath = opts.bwrapPath ?? resolveBinary(BWRAP_BINARY);
  if (bwrapPath === undefined) {
    throw sandboxUnavailable("Bubblewrap (bwrap) was not found on PATH, so the Freehand readonly sandbox cannot start.");
  }
  const topology = computeFreehandSandboxTopology(opts);
  const args: string[] = [...BASE_ISOLATION_ARGS];
  for (const dir of topology.masks) args.push("--tmpfs", dir);
  for (const dir of topology.rebinds) args.push("--ro-bind", dir, dir);
  for (const file of topology.fileRebinds) args.push("--ro-bind", file, file);
  for (const dir of topology.remasks) args.push("--tmpfs", dir);
  for (const { path, kind } of topology.escapedTargets) {
    if (kind === "dir") args.push("--tmpfs", path);
    else args.push("--ro-bind", DEV_NULL, path);
  }
  args.push("--bind", topology.jobHome, SANDBOX_FREEHAND_HOME);
  args.push("--ro-bind", join(topology.jobHome, "config.json"), `${SANDBOX_FREEHAND_HOME}/config.json`);
  if (topology.skillsDir !== undefined) args.push("--ro-bind", topology.skillsDir, `${SANDBOX_FREEHAND_HOME}/skills`);
  args.push(...NAMESPACE_ARGS);
  args.push("--chdir", topology.realCwd);
  args.push("--", topology.realBinary, ...opts.freehandArgs);
  return { command: bwrapPath, args, sandboxFreehandHome: SANDBOX_FREEHAND_HOME, sandboxHome: SANDBOX_HOME, cwd: topology.realCwd };
}

// ---------------------------------------------------------------------------
// Cross-OS dispatch
// ---------------------------------------------------------------------------

/** The backends a native (non-WSL2) readonly run can use; WSL2 is probed and launched by `freehand-wsl.ts`. */
export type FreehandNativeSandboxKind = Exclude<FreehandSandboxKind, "wsl2">;

export interface FreehandSandboxProbeOptions {
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Discards cached verdicts (Linux backends) or bypasses them (Seatbelt) before probing. */
  refresh?: boolean;
  timeoutMs?: number;
  /** Linux only: `landlock` skips bubblewrap. Any other value keeps the default order (bubblewrap, then Landlock). */
  preferBackend?: FreehandNativeSandboxKind;
  /** macOS only: an alternative `sandbox-exec` path. */
  sandboxExecPath?: string;
  /** macOS only: replaces the command runner of the Seatbelt self-test (offline tests). */
  seatbeltExecRunner?: typeof execProbe;
}

const LINUX_BWRAP_DETAIL = "Linux bwrap";
const BWRAP_SKIPPED_REASON = "not tried: Landlock was preferred";

/**
 * Proves the native readonly sandbox of this host: Linux tries bubblewrap first and Landlock + seccomp second, macOS uses
 * Seatbelt, and native Windows has none (Freehand needs POSIX bash there; the WSL2 bridge has its own probe). Every
 * backend is verified by its own functional self-test, so `available` is never claimed from a binary merely being present.
 */
export async function probeFreehandSandbox(opts: FreehandSandboxProbeOptions): Promise<FreehandSandboxProbeResult> {
  const platform = opts.platform ?? process.platform;
  const timeout = opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};
  if (platform === "linux") {
    if (opts.refresh === true) {
      probeCache.clear();
      clearLandlockProbeCache();
    }
    let bwrapReason = BWRAP_SKIPPED_REASON;
    if (opts.preferBackend !== "landlock") {
      const bwrap = await probeFreehandBwrap({ binaryPath: opts.binaryPath, platform, ...timeout });
      if (bwrap.available) {
        return {
          available: true, backend: "bwrap", ...(bwrap.bwrapPath !== undefined ? { binaryPath: bwrap.bwrapPath } : {}), detail: LINUX_BWRAP_DETAIL,
        };
      }
      bwrapReason = bwrap.reason ?? "unavailable";
    }
    const landlock = await probeFreehandLandlock({
      binaryPath: opts.binaryPath, platform, ...timeout, ...(opts.env !== undefined ? { env: opts.env } : {}),
    });
    if (landlock.available) return landlock;
    return {
      available: false,
      reason: `Linux readonly sandbox unavailable: bwrap (${bwrapReason}); Landlock (${landlock.reason ?? "unavailable"}).`,
    };
  }
  if (platform === "darwin") {
    return probeFreehandSeatbelt({
      binaryPath: opts.binaryPath, platform, ...timeout,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.refresh !== undefined ? { refresh: opts.refresh } : {}),
      ...(opts.sandboxExecPath !== undefined ? { sandboxExecPath: opts.sandboxExecPath } : {}),
      ...(opts.seatbeltExecRunner !== undefined ? { execRunner: opts.seatbeltExecRunner } : {}),
    });
  }
  if (platform === "win32") {
    return { available: false, reason: "Native Windows sandbox is unavailable for Freehand 0.1.3; use WSL2." };
  }
  return { available: false, reason: `No readonly sandbox backend exists for platform ${platform}.` };
}

/** The input of a readonly Freehand run for any native backend, plus the backend-specific extras. */
export type FreehandReadonlyLaunchInput = FreehandBwrapInput & {
  /** macOS Seatbelt: the dedicated root that holds the job's private runtime directory. */
  privateRuntimeRoot?: string;
  /** macOS Seatbelt: an alternative `sandbox-exec` path. */
  sandboxExecPath?: string;
  /** macOS Seatbelt: keep outbound TCP to the local host open (only for an endpoint on the loopback interface). */
  allowLoopbackTcp?: boolean;
};

/** Builds the readonly launch of the chosen backend; every backend applies the same refusals and masks. */
export async function buildFreehandReadonlyLaunch(
  backend: FreehandNativeSandboxKind, input: FreehandReadonlyLaunchInput,
): Promise<FreehandReadonlyLaunch> {
  const { privateRuntimeRoot, sandboxExecPath, allowLoopbackTcp, ...shared } = input;
  switch (backend) {
    case "bwrap": {
      const launch = buildFreehandBwrapArgs(shared);
      return {
        backend: "bwrap", command: launch.command, args: launch.args,
        sandboxFreehandHome: launch.sandboxFreehandHome, sandboxHome: launch.sandboxHome, sandboxTmpDir: SANDBOX_TMP,
      };
    }
    case "landlock":
      return buildFreehandLandlockInvocation(shared);
    case "seatbelt":
      return buildFreehandSeatbeltInvocation({
        ...shared,
        ...(privateRuntimeRoot !== undefined ? { privateRuntimeRoot } : {}),
        ...(sandboxExecPath !== undefined ? { sandboxExecPath } : {}),
        allowLoopbackTcp: allowLoopbackTcp === true,
      });
    default:
      throw sandboxUnavailable(`Unknown Freehand readonly sandbox backend ${JSON.stringify(String(backend))}.`);
  }
}
