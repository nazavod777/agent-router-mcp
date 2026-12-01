import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { resolveLaunch, type LaunchCommand } from "../adapters/probe-utils.js";
import type { StructuredError } from "../types.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const GIT_LOCAL_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG", "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_GRAFT_FILE", "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE", "GIT_INTERNAL_SUPER_PREFIX", "GIT_NAMESPACE", "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY", "GIT_PREFIX", "GIT_QUARANTINE_PATH", "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE", "GIT_WORK_TREE",
];

/** Windows environment names are case-insensitive (`Path`, `PATH`, `Git_Dir`), but a copied environment is a plain case-sensitive object. */
function foldsCase(platform: NodeJS.Platform): boolean {
  return platform === "win32";
}

function envKeysFor(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string[] {
  if (!foldsCase(platform)) return Object.hasOwn(env, name) ? [name] : [];
  const upper = name.toUpperCase();
  return Object.keys(env).filter((key) => key.toUpperCase() === upper);
}

/** Value of `name`; on Windows the name matches regardless of case. An exact-case key wins over a differently-cased one. */
export function getEnvValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  const key = envKeysFor(env, name, platform)[0];
  return key === undefined ? undefined : env[key];
}

/** Removes `name` (on Windows: every spelling of it) from `env`. */
export function deleteEnvValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): void {
  for (const key of envKeysFor(env, name, platform)) delete env[key];
}

/** Sets `name` to `value`; on Windows an existing differently-cased spelling (`Path` for `PATH`) is replaced, never duplicated. */
export function setEnvValue(env: NodeJS.ProcessEnv, name: string, value: string, platform: NodeJS.Platform = process.platform): void {
  deleteEnvValue(env, name, platform);
  env[name] = value;
}

function parseDepth(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const depth = Number(value);
  return Number.isSafeInteger(depth) ? depth : undefined;
}

export function getCurrentOrchDepth(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): number {
  const depth = getEnvValue(env, "ORCH_DEPTH", platform);
  if (depth === undefined) return 0;
  return parseDepth(depth) ?? Number.MAX_SAFE_INTEGER;
}

/** ORCH_MAX_DEPTH can only tighten the configured limit, never raise it. */
export function effectiveMaxDepth(
  maxDepth: number, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): number {
  const envLimit = parseDepth(getEnvValue(env, "ORCH_MAX_DEPTH", platform));
  return envLimit === undefined ? maxDepth : Math.min(envLimit, maxDepth);
}

export function checkRecursionLimit(
  maxDepth: number, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): StructuredError | null {
  const currentDepth = getCurrentOrchDepth(env, platform);
  const limit = effectiveMaxDepth(maxDepth, env, platform);
  if (currentDepth < limit && currentDepth < Number.MAX_SAFE_INTEGER) return null;
  return {
    code: "RECURSION_BLOCKED",
    message: "Orchestration recursion limit reached or ORCH_DEPTH is invalid.",
    retryable: false,
    details: { current_depth: currentDepth, max_depth: limit },
  };
}

const JOB_CHAIN_SEPARATOR = ",";
const SAFE_CHAIN_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Ancestry of job IDs inherited from an outer orchestrator, with malformed tokens dropped. */
function inheritedJobChain(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  return (getEnvValue(env, "ORCH_JOB_CHAIN", platform) ?? "").split(JOB_CHAIN_SEPARATOR).filter((token) => SAFE_CHAIN_TOKEN.test(token));
}

/**
 * Environment of a job's CLI. `ORCH_JOB_ID` names this job; `ORCH_JOB_CHAIN` lists it after the jobs of every outer
 * orchestrator, so processes that escape a nested orchestrator can still be matched to the outer job. Repository-local
 * Git variables are removed so a hook-launched orchestrator cannot redirect Git away from a job's worktree.
 */
export function buildChildEnv(opts: {
  baseEnv?: NodeJS.ProcessEnv;
  nextDepth: number;
  jobId: string;
  extra?: Record<string, string>;
  /** Configured orchestration depth limit; the child inherits the tighter of it and its own ORCH_MAX_DEPTH. */
  maxDepth?: number;
  /** Test seam: platform whose environment-name rules apply (Windows names are case-insensitive); defaults to the running one. */
  platform?: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const baseEnv = opts.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const name of GIT_LOCAL_ENV) deleteEnvValue(env, name, platform);
  for (const [name, value] of Object.entries(opts.extra ?? {})) setEnvValue(env, name, value, platform);
  setEnvValue(env, "ORCH_DEPTH", String(opts.nextDepth), platform);
  setEnvValue(env, "ORCH_JOB_ID", opts.jobId, platform);
  setEnvValue(env, "ORCH_JOB_CHAIN", [...inheritedJobChain(baseEnv, platform), opts.jobId].join(JOB_CHAIN_SEPARATOR), platform);
  if (opts.maxDepth !== undefined) setEnvValue(env, "ORCH_MAX_DEPTH", String(effectiveMaxDepth(opts.maxDepth, baseEnv, platform)), platform);
  return env;
}

export interface ValidatedCwd {
  realCwd: string;
  isGitRepo: boolean;
  gitTopLevel?: string;
  gitCommonDir?: string;
  relativeCwd?: string;
  isDirty?: boolean;
}

export function isInsidePath(root: string, path: string): boolean {
  const remainder = relative(root, path);
  return remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
}

/** The null device Git reads as an empty config file. */
export const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const JOB_ID_ENV = "ORCH_JOB_ID";

/** `jobId` marks the Git process (and everything it spawns) as belonging to a job, so process-tree cleanup can find it. */
export function gitEnvironment(jobId?: string, platform: NodeJS.Platform = process.platform, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  setEnvValue(env, "LC_ALL", "C", platform);
  setEnvValue(env, "GIT_OPTIONAL_LOCKS", "0", platform);
  for (const name of GIT_LOCAL_ENV) deleteEnvValue(env, name, platform);
  if (jobId !== undefined) setEnvValue(env, JOB_ID_ENV, jobId, platform);
  return env;
}

/** Inherited variables that would make Git run a command of the caller's choosing to reach a remote. */
const GIT_REMOTE_COMMAND_ENV = ["GIT_SSH", "GIT_SSH_COMMAND"];

/**
 * Git environment that ignores the system and global config, so neither can add filters, hooks or other commands. It
 * also never talks to a remote: every transport protocol is refused (`GIT_ALLOW_PROTOCOL` empty), a partial clone's
 * promisor remote is never lazily fetched from (`GIT_NO_LAZY_FETCH`), and inherited SSH command overrides are dropped.
 */
export function isolatedGitEnvironment(
  jobId?: string, platform: NodeJS.Platform = process.platform, baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = gitEnvironment(jobId, platform, baseEnv);
  setEnvValue(env, "GIT_CONFIG_NOSYSTEM", "1", platform);
  setEnvValue(env, "GIT_CONFIG_GLOBAL", NULL_DEVICE, platform);
  setEnvValue(env, "GIT_ALLOW_PROTOCOL", "", platform);
  setEnvValue(env, "GIT_NO_LAZY_FETCH", "1", platform);
  for (const name of GIT_REMOTE_COMMAND_ENV) deleteEnvValue(env, name, platform);
  return env;
}

export function allowedRootsFromEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  return (getEnvValue(env, "ORCH_ALLOWED_ROOTS", platform) ?? "").split(delimiter).filter(Boolean);
}

const FILTER_KEY_PATTERN = "^filter\\..*\\.(smudge|process|clean)$";
const FILTER_KEY = /^filter\.(.+)\.(smudge|process|clean)$/;
export const MAX_FILTER_OVERRIDES = 256;
/**
 * Passed to every `git status` / `git diff` of the service: Git would otherwise descend into submodules and run the
 * filters configured in a submodule's own repository config, which `filterOverrides` (it lists only this repository) cannot blank.
 */
export const IGNORE_SUBMODULES = "--ignore-submodules=all";

/**
 * What to spawn for Git, for every service Git call. The binary is resolved through `resolveLaunch`, which skips relative
 * PATH entries (`.`, empty, `./bin`), so a `git` planted in a job's working directory can never run, and which replaces
 * a Windows npm-style `.cmd` shim by `node <script>` (a `.cmd` cannot be started without a shell). Throws an `ENOENT`
 * error when Git is not installed (callers treat that as "not a Git repository" where that is safe).
 */
export function gitLaunch(): LaunchCommand {
  let launch: LaunchCommand | undefined;
  try {
    launch = resolveLaunch("git");
  } catch (error) {
    const reason = (error as { message?: unknown }).message;
    throw new Error(typeof reason === "string" ? reason : "The git executable cannot be started.", { cause: error });
  }
  if (launch === undefined) {
    throw Object.assign(new Error("The git executable was not found in an absolute PATH directory."), { code: "ENOENT" });
  }
  return launch;
}

/** Absolute path of the program that runs Git (see `gitLaunch`). */
export function gitExecutable(): string {
  return gitLaunch().command;
}

/** Program and full argument list for one Git call: the launcher's own arguments come first. */
export function gitInvocation(args: readonly string[]): { command: string; args: string[] } {
  const launch = gitLaunch();
  return { command: launch.command, args: [...launch.prefixArgs, ...args] };
}

/** Thrown when a repository configures more filters than can be neutralized; running Git would execute the rest. */
export class TooManyGitFiltersError extends Error {
  constructor() {
    super(
      `The repository configures more than ${MAX_FILTER_OVERRIDES} Git filters (filter.<name>.smudge/process/clean), ` +
      "which cannot all be disabled safely. Remove the unneeded filters from the repository, included or worktree config.",
    );
    this.name = "TooManyGitFiltersError";
  }
}

/** Thrown for a filter whose name cannot be addressed by a `-c` override. */
export class UnblankableGitFilterError extends Error {
  constructor() {
    super('A Git filter name in the repository config contains "=", so the filter cannot be disabled safely. Rename or remove that filter.');
    this.name = "UnblankableGitFilterError";
  }
}

/**
 * `-c` overrides that blank every `smudge`, `process` and `clean` command Git is configured with and make the filters
 * optional, so a `.gitattributes` entry can never run a command while files are checked out or compared. The filters are
 * listed from the repository config (included files and worktree config too, through `--includes`) with the system and
 * global config ignored; the Git command the overrides are meant for must use the same isolated environment. More
 * filters than the safety cap is an error: leaving the rest active would run their commands.
 */
export async function filterOverrides(cwd: string, opts: { signal?: AbortSignal; jobId?: string } = {}): Promise<string[]> {
  let output: string;
  try {
    const git = gitInvocation(["-c", "core.fsmonitor=false", "config", "--includes", "--name-only", "--get-regexp", FILTER_KEY_PATTERN]);
    ({ stdout: output } = await execFileAsync(git.command, git.args, {
      cwd, env: isolatedGitEnvironment(opts.jobId), timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      signal: opts.signal, windowsHide: true,
    }));
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return []; // No such key configured.
    throw error;
  }
  const overrides: string[] = [];
  const names = new Set<string>();
  for (const line of output.split("\n")) {
    const key = line.trim();
    const match = FILTER_KEY.exec(key);
    if (!match) continue;
    // `-c name=value` splits at the FIRST "=", so a filter named "a=b" could not be blanked: refuse instead of leaving it active.
    if (match[1].includes("=")) throw new UnblankableGitFilterError();
    if (!names.has(match[1]) && names.size >= MAX_FILTER_OVERRIDES) throw new TooManyGitFiltersError();
    overrides.push("-c", `${key}=`);
    names.add(match[1]);
  }
  for (const name of names) overrides.push("-c", `filter.${name}.required=false`);
  return overrides;
}

/** Runs the resolved Git with every configured filter disabled, in the isolated environment the overrides were listed in. */
export async function runFilterFreeGit(
  cwd: string, args: string[], opts: { jobId?: string; signal?: AbortSignal; timeout: number; maxBuffer: number },
): Promise<Buffer> {
  const overrides = await filterOverrides(cwd, opts);
  const git = gitInvocation(["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${NULL_DEVICE}`, ...overrides, ...args]);
  const { stdout } = await execFileAsync(git.command, git.args, {
    cwd, env: isolatedGitEnvironment(opts.jobId), timeout: opts.timeout, killSignal: "SIGKILL", maxBuffer: opts.maxBuffer,
    signal: opts.signal, encoding: "buffer", windowsHide: true,
  });
  return stdout;
}

async function gitProbe(cwd: string, args: string[], jobId?: string): Promise<string> {
  const git = gitInvocation(["-c", "core.fsmonitor=false", ...args]);
  const { stdout } = await execFileAsync(git.command, git.args, {
    cwd,
    env: gitEnvironment(jobId),
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.replace(/\r?\n$/, "");
}

/** The dirty flag only adds a warning, so a slow or oversized `git status` leaves it unknown instead of failing validation. */
async function probeIsDirty(cwd: string, jobId?: string): Promise<boolean | undefined> {
  try {
    // `git status` rehashes files through their clean filter; a repository filter must never run from this probe.
    const status = await runFilterFreeGit(cwd, ["status", "--porcelain", "--untracked-files=normal", IGNORE_SUBMODULES], {
      jobId, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    });
    return status.length > 0;
  } catch {
    return undefined;
  }
}

async function assertInsideAllowedRoots(realCwd: string, allowedRoots: readonly string[]): Promise<void> {
  if (allowedRoots.length === 0) return;
  const roots = await Promise.allSettled(allowedRoots.map((root) => realpath(root)));
  if (!roots.some((root) => root.status === "fulfilled" && isInsidePath(root.value, realCwd))) {
    throw new Error("Working directory is outside the allowed roots.");
  }
}

function invalidCwd(error: unknown): StructuredError {
  return {
    code: "INVALID_CWD",
    message: error instanceof Error ? error.message : "Could not validate the working directory.",
    retryable: false,
  };
}

/**
 * Checks again, right before a CLI is spawned, a directory that was validated earlier (possibly before a long wait in
 * the queue): it must still be the same canonical directory, and (with `allowedRoots`) still inside them. A symbolic
 * link swapped in meanwhile makes the canonical path differ from the validated one.
 */
export async function revalidateCwd(validatedRealCwd: string, allowedRoots: readonly string[] = []): Promise<void> {
  try {
    const realCwd = await realpath(validatedRealCwd);
    if (realCwd !== validatedRealCwd) throw new Error("Working directory changed after it was validated.");
    if (!(await stat(realCwd)).isDirectory()) throw new Error("Working directory is not a directory.");
    await assertInsideAllowedRoots(realCwd, allowedRoots);
  } catch (error) {
    throw invalidCwd(error);
  }
}

/**
 * True when a Git probe failed because the directory is not (or no longer) a usable checkout: no Git binary entry, or a
 * Git exit 128 such as "not a git repository" or, on Git 2.56+, a broken `.git` gitfile. A "dubious ownership" refusal is
 * a security boundary and is never treated as "not a repository".
 */
function isNotUsableGitCheckout(error: unknown): boolean {
  const { code, stderr } = error as { code?: number | string; stderr?: string };
  return code === "ENOENT" || (code === 128 && !/dubious ownership/i.test(stderr ?? ""));
}

/** `jobId` marks every Git subprocess of the validation as part of that job (`ORCH_JOB_ID`), so process-tree cleanup finds it. */
export async function validateCwd(
  cwd: string, allowedRoots = allowedRootsFromEnv(process.env), jobId?: string,
): Promise<ValidatedCwd> {
  try {
    if (!cwd.trim()) throw new Error("Working directory is empty.");
    const realCwd = await realpath(cwd);
    if (!(await stat(realCwd)).isDirectory()) throw new Error("Working directory is not a directory.");

    await assertInsideAllowedRoots(realCwd, allowedRoots);

    let gitTopLevel: string;
    try {
      gitTopLevel = await realpath(await gitProbe(realCwd, ["rev-parse", "--show-toplevel"], jobId));
    } catch (error) {
      if (isNotUsableGitCheckout(error)) return { realCwd, isGitRepo: false };
      throw error;
    }

    const [commonDir, isDirty] = await Promise.all([
      gitProbe(realCwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], jobId),
      probeIsDirty(realCwd, jobId),
    ]);
    let gitCommonDir: string;
    try {
      gitCommonDir = await realpath(resolve(realCwd, commonDir));
    } catch (error) {
      if (isNotUsableGitCheckout(error)) return { realCwd, isGitRepo: false };
      throw error;
    }
    return {
      realCwd,
      isGitRepo: true,
      gitTopLevel,
      gitCommonDir,
      relativeCwd: relative(gitTopLevel, realCwd),
      isDirty,
    };
  } catch (error) {
    throw invalidCwd(error);
  }
}
