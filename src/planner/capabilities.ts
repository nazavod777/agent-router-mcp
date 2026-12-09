import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
  adapterError, hasFreehandExtraArgs, hasWriteSandboxOverride, isWrapperHarness, wrapperReadonlyEnvelope,
} from "../adapters/probe-utils.js";
import { DRIVER_EXECUTION_ENVELOPES } from "../adapters/registry.js";
import type { HarnessConfig } from "../config/schema.js";
import { redactSecrets } from "../logging.js";
import { allowedRootsFromEnv, getEnvValue } from "../runtime/guard.js";
import type {
  AccessDenial,
  DriverKind,
  ExecutionEnvelope,
  HarnessHealth,
  RunMode,
  StructuredError,
  SubtaskRequirements,
} from "../types.js";

/** Most `external_read_paths` one subtask may declare. */
export const MAX_EXTERNAL_READ_PATHS = 16;
const MAX_PATH_CHARS = 4096;
const MAX_HINT_SAMPLES = 3;
const MAX_SAMPLE_CHARS = 80;
const MAX_PROMPT_SCAN_CHARS = 200_000;

type Locale = "en" | "ru";
/** Syntax family of a path: Windows (drive or UNC) or POSIX. Decides the path library and whether the file system may be consulted. */
type PathKind = "win" | "posix";

function tr(locale: Locale | undefined, en: string, ru: string): string {
  return locale === "ru" ? ru : en;
}

// ---------------------------------------------------------------------------------------------------------------------
// Envelope resolution
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The access envelope a run of `driver` in `mode` has. A probed health entry wins over the static table. A wrapper
 * harness (marked `custom`, or a binary other than the driver's own executable by bare name) is downgraded to unknown /
 * unverified in BOTH modes: the wrapper may drop or replace any flag the declared envelope relies on, and so is a
 * `freehand` harness with any `extra_args`. A sandboxed driver (`codex`/`dsh`) whose `extra_args` weaken write-mode
 * sandboxing is downgraded in write mode too.
 */
export function resolveExecutionEnvelope(
  driver: DriverKind,
  mode: RunMode,
  opts: { harness?: Pick<HarnessConfig, "binary" | "custom" | "extra_args">; health?: HarnessHealth } = {},
): ExecutionEnvelope | undefined {
  const declared = opts.health?.execution_envelopes?.[mode] ?? DRIVER_EXECUTION_ENVELOPES[driver]?.[mode];
  if (!declared) return undefined;
  const harness = opts.harness;
  // `harness.custom` and a non-stock binary both mean a wrapper (same rule as discovery and `doctor`); fail closed on it.
  if (harness !== undefined && isWrapperHarness(driver, harness)) return wrapperReadonlyEnvelope(declared);
  // Freehand extra_args are unverified flags in either mode (same rule as `resolveHarnessEnvelopes`), even when a probed
  // health entry was computed before they were added.
  if (driver === "freehand" && harness !== undefined && hasFreehandExtraArgs(harness.extra_args)) return wrapperReadonlyEnvelope(declared);
  if (mode === "write" && harness !== undefined && hasWriteSandboxOverride(driver, harness.extra_args)) {
    return {
      ...(declared.host_secrets_readable ? { host_secrets_readable: true } : {}),
      read_scope: "unknown",
      shell: "unknown",
      verified: "unverified",
    };
  }
  return { ...declared };
}

/**
 * Whether `envelope` can serve `req`. Fails closed: an `unknown` or `unsupported` scope, or an envelope that is only
 * declared (`verified: "unverified"`), never satisfies a hard requirement. `shell: "none"` states that no shell is
 * needed, so any envelope satisfies it.
 */
export function envelopeSatisfiesRequirements(
  envelope: ExecutionEnvelope,
  req: SubtaskRequirements | undefined,
): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const needsHost = req?.read_scope === "host_readable" || (req?.external_read_paths?.length ?? 0) > 0;
  const unverified = envelope.verified === "unverified";
  if (needsHost && (unverified || envelope.read_scope !== "host_readable")) missing.push("read_scope: host_readable");
  if (req?.read_scope === "cwd_only" && (unverified || envelope.read_scope !== "cwd_only")) missing.push("read_scope: cwd_only");
  if (req?.shell === "readonly" && (unverified || envelope.shell !== "readonly_sandboxed")) missing.push("shell: readonly");
  return { ok: missing.length === 0, missing };
}

// ---------------------------------------------------------------------------------------------------------------------
// Requirement normalization
// ---------------------------------------------------------------------------------------------------------------------

export interface NormalizeRequirementsOptions {
  /** Roots every external path must stay inside; defaults to `ORCH_ALLOWED_ROOTS` of `env`. */
  allowedRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  locale?: Locale;
  /**
   * Keep external paths that lie inside `cwd`. Set when the worker will run in a different checkout than `cwd` (an
   * isolated worktree, or an upstream worktree through `cwd_from`): there the source checkout is external to it.
   */
  keepPathsInsideCwd?: boolean;
}

export interface NormalizedRequirements {
  requires?: SubtaskRequirements;
  effectiveReadScope?: "cwd_only" | "host_readable";
  effectiveShell?: "none" | "readonly";
  warnings: string[];
  notes: string[];
}

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const UNC_ANY_SLASH = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/;
const UNC_BACKSLASH = /^\\\\[^\\/]+[\\/]+[^\\/]+/;
const TILDE_USER = /^~[^/\\]/;
const ENV_REFERENCE = /\$[A-Za-z_{]|%[A-Za-z_][A-Za-z0-9_()]*%/;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:\/\//;
const READ_SCOPE_VALUES: readonly string[] = ["cwd_only", "host_readable"];
const SHELL_VALUES: readonly string[] = ["none", "readonly"];

function invalidInput(message: string): StructuredError {
  return adapterError("INVALID_INPUT", message, false);
}

function classifyPath(value: string, platform: NodeJS.Platform): PathKind | undefined {
  if (DRIVE_PATH.test(value)) return "win";
  if (platform === "win32" ? UNC_ANY_SLASH.test(value) : UNC_BACKSLASH.test(value)) return "win";
  if (platform !== "win32" && value.startsWith("/")) return "posix";
  return undefined;
}

function libFor(kind: PathKind): typeof posix {
  return kind === "win" ? win32 : posix;
}

/** Drops trailing separators except the root's own. */
function stripTrailingSeparators(value: string, kind: PathKind): string {
  const lib = libFor(kind);
  const root = lib.parse(value).root;
  let result = value;
  while (result.length > root.length && (result.endsWith("/") || (kind === "win" && result.endsWith("\\")))) result = result.slice(0, -1);
  return result;
}

function normalizeLexically(value: string, kind: PathKind): string {
  return stripTrailingSeparators(libFor(kind).normalize(value), kind);
}

/** The file system is only consulted for paths of the host's own syntax: `C:\x` on Linux would be read as a relative name. */
function canConsultFileSystem(kind: PathKind): boolean {
  return kind === "win" ? process.platform === "win32" : process.platform !== "win32";
}

interface Canonical {
  path: string;
  /** True when the whole path exists and was resolved through symbolic links. */
  exists: boolean;
  /**
   * True when part of the path could not be verified: a permission or I/O error, a dangling symbolic link, or a
   * file system that is not the host's. A genuinely missing tail (`ENOENT`/`ENOTDIR` under a verified ancestor) is not unresolved.
   */
  unresolved: boolean;
  /** True when the host's file system was consulted; false for a path of another platform's syntax (checked lexically only). */
  consulted: boolean;
  /** The deepest verified existing prefix: the path itself when it exists, else the ancestor a missing tail hangs under. */
  ancestor: string;
}

/** Splits `path` (root removed) into components, dropping empty and `.` segments but keeping `..` for in-order resolution. */
function pathComponents(path: string, kind: PathKind): string[] {
  const rest = path.slice(libFor(kind).parse(path).root.length);
  return rest.split(kind === "win" ? /[\\/]+/ : /\/+/).filter((part) => part !== "" && part !== ".");
}

/**
 * Resolves `path` component by component, in file system order: each existing prefix goes through the native
 * `realpath` (the kernel resolves a link target that itself contains `..`; the JS walker would collapse it lexically) before
 * the next component (or `..`) is applied, so a `..` after a symbolic link steps out of the link's target, never out of
 * its lexical parent. The first component that does not exist ends the walk; the remainder is appended lexically
 * under the verified ancestor. A symlink loop is a hard error; a permission or I/O error, or a dangling link, leaves the
 * path `unresolved` so containment checks can fail closed.
 */
function canonicalize(path: string, kind: PathKind, label: string): Canonical {
  const lib = libFor(kind);
  if (!canConsultFileSystem(kind)) {
    const lexical = normalizeLexically(path, kind);
    return { path: lexical, exists: false, unresolved: false, consulted: false, ancestor: lexical };
  }
  let current = lib.parse(path).root;
  const missingTail: string[] = [];
  let hadMissing = false;
  let unresolved = false;
  for (const component of pathComponents(path, kind)) {
    if (missingTail.length > 0) {
      if (component === "..") missingTail.pop();
      else missingTail.push(component);
      continue;
    }
    if (component === "..") {
      current = lib.dirname(current);
      continue;
    }
    const candidate = lib.join(current, component);
    try {
      current = realpathSync.native(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw invalidInput(`${label} contains a symbolic link loop.`);
      if (code === "ENOENT" || code === "ENOTDIR") {
        // `ENOENT` or `ENOTDIR` on a link that exists is a dangling/broken symbolic link: its target cannot be vouched for.
        if (isDanglingLink(candidate)) unresolved = true;
        hadMissing = true;
        missingTail.push(component);
        continue;
      }
      // EACCES, EPERM, EIO, ENAMETOOLONG ...: the file system could not be consulted for this prefix.
      unresolved = true;
      hadMissing = true;
      missingTail.push(component);
    }
  }
  const resolved = missingTail.length > 0 ? lib.join(current, ...missingTail) : current;
  return {
    path: stripTrailingSeparators(resolved, kind), exists: !hadMissing && missingTail.length === 0, unresolved, consulted: true,
    ancestor: stripTrailingSeparators(current, kind),
  };
}

function isDanglingLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isInside(root: string, path: string, kind: PathKind): boolean {
  const lib = libFor(kind);
  const remainder = lib.relative(root, path);
  if (remainder === "") return true;
  return remainder !== ".." && !remainder.startsWith(`..${lib.sep}`) && !lib.isAbsolute(remainder);
}

interface PathContext {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
}

function homeDirectory(opts: NormalizeRequirementsOptions, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (opts.homeDir) return opts.homeDir;
  const profile = platform === "win32" ? getEnvValue(env, "USERPROFILE", platform) : undefined;
  return profile || homedir();
}

/** Joins `rest` under `home` WITHOUT collapsing `..`: the walk in `canonicalize` must apply it in file system order. */
function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  const rest = value.slice(2);
  if (DRIVE_PATH.test(home) || UNC_BACKSLASH.test(home)) return `${home.replace(/[\\/]+$/, "")}\\${rest}`;
  return `${home.replace(/\/+$/, "")}/${rest.replace(/\\/g, "/")}`;
}

function rejectEntry(index: number, value: string): void {
  const label = `external_read_paths[${index}]`;
  if (typeof value !== "string" || value.trim() === "") throw invalidInput(`${label} must be a non-empty path string.`);
  if (value.length > MAX_PATH_CHARS) throw invalidInput(`${label} is longer than ${MAX_PATH_CHARS} characters.`);
  if (value.includes("\0")) throw invalidInput(`${label} contains a NUL character.`);
  if (TILDE_USER.test(value)) throw invalidInput(`${label} uses a "~user" home reference, which is not supported; use "~/" or an absolute path.`);
  if (ENV_REFERENCE.test(value)) throw invalidInput(`${label} contains an environment variable reference; pass the resolved absolute path.`);
  if (URI_SCHEME.test(value)) throw invalidInput(`${label} is a URI, not a file system path.`);
}

function resolveEntry(index: number, raw: string, context: PathContext): { kind: PathKind; canonical: Canonical } {
  const label = `external_read_paths[${index}]`;
  rejectEntry(index, raw);
  const trimmed = raw.trim();
  const expanded = trimmed === "~" || /^~[\\/]/.test(trimmed) ? expandTilde(trimmed, context.home) : trimmed;
  if (expanded.length > MAX_PATH_CHARS) throw invalidInput(`${label} expands to more than ${MAX_PATH_CHARS} characters.`);
  const kind = classifyPath(expanded, context.platform);
  if (kind === undefined) throw invalidInput(`${label} must be an absolute path (POSIX, Windows drive, UNC, or starting with "~/"); relative paths are not accepted.`);
  const canonical = canonicalize(expanded, kind, label);
  if (canonical.path.length > MAX_PATH_CHARS) throw invalidInput(`${label} resolves to more than ${MAX_PATH_CHARS} characters.`);
  return { kind, canonical };
}

function pathKey(path: string, kind: PathKind): string {
  return kind === "win" ? path.toLowerCase() : path;
}

function resolveCwd(cwd: string, platform: NodeJS.Platform): { path: string; kind: PathKind } {
  const kind = classifyPath(cwd, platform) ?? (platform === "win32" ? "win" : "posix");
  // An absolute path is walked as given (a lexical `..` collapse could skip a symbolic link); only a relative one is anchored first.
  const absolute = classifyPath(cwd, platform) === undefined ? libFor(kind).resolve(cwd) : cwd;
  return { path: canonicalize(absolute, kind, "cwd").path, kind };
}

/**
 * An allowed root counts only once verified: on the host's own file system it must exist and resolve cleanly (a
 * nonexistent or unreadable root never matches lexically, since a later symlink could make it point anywhere). A root of
 * another platform's syntax can only be compared lexically.
 */
function resolveRoot(root: string, platform: NodeJS.Platform): { path: string; kind: PathKind; verified: boolean } {
  const kind = classifyPath(root, platform) ?? (platform === "win32" ? "win" : "posix");
  const absolute = classifyPath(root, platform) === undefined ? libFor(kind).resolve(root) : root;
  const hostKind: PathKind = process.platform === "win32" ? "win" : "posix";
  if (kind !== hostKind) {
    return { path: normalizeLexically(absolute, kind), kind, verified: true };
  }
  // Probe the original root path directly with native realpath: a missing segment cancelled by `..`, an inaccessible
  // component, or a nonexistent bare drive/UNC root must all fail closed (never match lexically).
  try {
    const resolved = realpathSync.native(absolute);
    return { path: stripTrailingSeparators(resolved, kind), kind, verified: true };
  } catch {
    return { path: normalizeLexically(absolute, kind), kind, verified: false };
  }
}

interface SensitiveLocation {
  label: string;
  path: string;
  /** Home and filesystem roots only count when the path is, or encloses, them: everything under `~` is not sensitive. */
  exactOrEnclosingOnly: boolean;
}

const SENSITIVE_HOME_SUBPATHS: readonly string[] = [".ssh", ".aws", ".gnupg", ".claude", ".codex", ".config/gh", ".kube", ".docker", ".netrc"];

function sensitiveLocations(kind: PathKind, sample: string, context: PathContext): SensitiveLocation[] {
  const lib = libFor(kind);
  const locations: SensitiveLocation[] = [];
  const add = (label: string, path: string, exactOrEnclosingOnly: boolean): void => {
    locations.push({ label, path: canonicalize(path, kind, label).path, exactOrEnclosingOnly });
  };
  locations.push({ label: kind === "win" ? "filesystem root" : "/", path: lib.parse(sample).root, exactOrEnclosingOnly: true });
  const homeKind = classifyPath(context.home, context.platform);
  if (homeKind === kind) {
    add("~", context.home, true);
    for (const sub of SENSITIVE_HOME_SUBPATHS) add(`~/${sub}`, lib.join(context.home, ...sub.split("/")), false);
  }
  if (kind === "posix") {
    add("/etc/shadow", "/etc/shadow", false);
    add("/etc/gshadow", "/etc/gshadow", false);
  }
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    const value = getEnvValue(context.env, name, context.platform)?.trim();
    if (value && classifyPath(value, context.platform) === kind) add(name, value, false);
  }
  return locations;
}

/** Labels of the sensitive host locations `path` is, lies inside, or encloses. */
function sensitiveMatches(path: string, kind: PathKind, context: PathContext): string[] {
  const matches: string[] = [];
  for (const location of sensitiveLocations(kind, path, context)) {
    const enclosing = isInside(path, location.path, kind);
    const inside = !location.exactOrEnclosingOnly && isInside(location.path, path, kind);
    if (enclosing || inside) matches.push(location.label);
  }
  return [...new Set(matches)];
}

/**
 * Validates and canonicalizes the access a subtask declares. Throws a `StructuredError` (`INVALID_INPUT` for malformed
 * input, `SANDBOX_POLICY_VIOLATION` for a path outside the allowed roots). Paths inside `cwd` are dropped (a worker
 * always reads them); sensitive locations only produce warnings that name the location, never the caller's path.
 */
export function normalizeRequirements(
  raw: SubtaskRequirements | undefined,
  cwd: string,
  opts: NormalizeRequirementsOptions = {},
): NormalizedRequirements {
  const warnings: string[] = [];
  const notes: string[] = [];
  if (raw === undefined || raw === null) return { warnings, notes };
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalidInput("requires must be an object.");
  if (raw.read_scope !== undefined && !READ_SCOPE_VALUES.includes(raw.read_scope)) {
    throw invalidInput('requires.read_scope must be "cwd_only" or "host_readable".');
  }
  if (raw.shell !== undefined && !SHELL_VALUES.includes(raw.shell)) throw invalidInput('requires.shell must be "none" or "readonly".');
  const rawPaths = raw.external_read_paths ?? [];
  if (!Array.isArray(rawPaths)) throw invalidInput("requires.external_read_paths must be an array of strings.");
  if (rawPaths.length > MAX_EXTERNAL_READ_PATHS) {
    throw invalidInput(`requires.external_read_paths accepts at most ${MAX_EXTERNAL_READ_PATHS} paths (got ${rawPaths.length}).`);
  }

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const locale = opts.locale;
  const context: PathContext = { platform, env, home: homeDirectory(opts, platform, env) };
  const resolvedCwd = resolveCwd(cwd, platform);

  const allowedRoots = opts.allowedRoots ?? allowedRootsFromEnv(env, platform);
  const external: Array<{ path: string; kind: PathKind; index: number; ancestor: string }> = [];
  const seen = new Set<string>();
  rawPaths.forEach((entry, index) => {
    const { kind, canonical } = resolveEntry(index, entry, context);
    // Containment cannot be vouched for when the file system refused to answer (permissions, I/O, dangling link). This is
    // judged before the path may be dropped as cwd-local: an unreadable link under `cwd` could lead anywhere.
    if (allowedRoots.length > 0 && canonical.unresolved && canonical.consulted) {
      throw adapterError("SANDBOX_POLICY_VIOLATION",
        `external_read_paths[${index}] could not be resolved to verify it stays inside the allowed roots (ORCH_ALLOWED_ROOTS); it cannot be granted to a worker.`, false);
    }
    if (!canonical.exists) {
      warnings.push(tr(locale,
        `external_read_paths[${index}] does not exist or could not be resolved on this host; the normalized path is kept as given.`,
        `external_read_paths[${index}] не существует или не может быть разрешён на этом хосте; сохранён нормализованный путь как есть.`));
    }
    if (opts.keepPathsInsideCwd !== true && kind === resolvedCwd.kind && isInside(resolvedCwd.path, canonical.path, kind)) {
      notes.push(tr(locale,
        `external_read_paths[${index}] is inside the working directory and was dropped (it is always readable).`,
        `external_read_paths[${index}] находится внутри рабочей директории и отброшен (она всегда доступна для чтения).`));
      return;
    }
    const key = pathKey(canonical.path, kind);
    if (seen.has(key)) return;
    seen.add(key);
    external.push({ path: canonical.path, kind, index, ancestor: canonical.ancestor });
  });

  if (allowedRoots.length > 0) {
    const roots = allowedRoots.map((root) => resolveRoot(root, platform)).filter((root) => root.verified);
    for (const entry of external) {
      // A missing tail is allowed only under a verified existing ancestor that is itself inside a verified root.
      const inside = roots.some((root) => root.kind === entry.kind
        && isInside(root.path, entry.path, entry.kind) && isInside(root.path, entry.ancestor, entry.kind));
      if (!inside) {
        throw adapterError("SANDBOX_POLICY_VIOLATION",
          `external_read_paths[${entry.index}] is outside the allowed roots (ORCH_ALLOWED_ROOTS) and cannot be granted to a worker.`, false);
      }
    }
  }

  for (const entry of external) {
    const sensitive = sensitiveMatches(entry.path, entry.kind, context);
    if (sensitive.length === 0) continue;
    warnings.push(tr(locale,
      `external_read_paths[${entry.index}] is or encloses a sensitive host location (${sensitive.join(", ")}); a host-readable worker can read credentials there. Grant it only if intended.`,
      `external_read_paths[${entry.index}] указывает на чувствительное место хоста или включает его (${sensitive.join(", ")}); воркер с доступом к хосту сможет прочитать там учётные данные. Разрешайте, только если это намеренно.`));
  }

  const paths = external.map((entry) => entry.path);
  const conflict = raw.read_scope === "cwd_only" && paths.length > 0;
  if (conflict) {
    warnings.push(tr(locale,
      'read_scope "cwd_only" conflicts with external_read_paths; the subtask is treated as "host_readable".',
      'read_scope "cwd_only" противоречит external_read_paths; подзадача считается "host_readable".'));
  }
  const effectiveReadScope = raw.read_scope === "host_readable" || paths.length > 0 ? "host_readable" : raw.read_scope === "cwd_only" ? "cwd_only" : undefined;
  const requires: SubtaskRequirements = {
    ...(raw.read_scope !== undefined ? { read_scope: conflict ? "host_readable" : raw.read_scope } : {}),
    ...(paths.length > 0 ? { external_read_paths: paths } : {}),
    ...(raw.shell !== undefined ? { shell: raw.shell } : {}),
  };
  return {
    ...(Object.keys(requires).length > 0 ? { requires } : {}),
    ...(effectiveReadScope ? { effectiveReadScope } : {}),
    ...(raw.shell !== undefined ? { effectiveShell: raw.shell } : {}),
    warnings,
    notes,
  };
}

/** Canonical equality of two already-normalized `SubtaskRequirements` objects. */
export function sameRequirements(first: SubtaskRequirements | undefined, second: SubtaskRequirements | undefined): boolean {
  const canonical = (value: SubtaskRequirements | undefined) => JSON.stringify(value === undefined ? null : {
    read_scope: value.read_scope, external_read_paths: value.external_read_paths, shell: value.shell,
  });
  return canonical(first) === canonical(second);
}

/**
 * Whether a caller's `requires` matches a saved plan subtask's `requires` after applying the same normalization the
 * planner used at preview time (deduping equivalent paths, `~/` expansion, dropping paths inside `cwd`, and `cwd_only`
 * conflict resolution). Malformed input still throws `INVALID_INPUT`.
 */
export function requirementsMatchSaved(
  caller: SubtaskRequirements,
  saved: SubtaskRequirements | undefined,
  cwd: string | undefined,
  opts: NormalizeRequirementsOptions = {},
): boolean {
  if (sameRequirements(caller, saved)) return true;
  if (!cwd?.trim()) return false;
  const normalized = normalizeRequirements(caller, cwd, { ...opts, allowedRoots: [] });
  return sameRequirements(normalized.requires, saved);
}

// ---------------------------------------------------------------------------------------------------------------------
// Prompt hints (warning only)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The envelope a prompt scan should assume once `requires` is routed and enforced: only a requirement that really
 * grants the access (`host_readable` or external paths for reads, `readonly` for the shell) silences that half of the
 * hints. `cwd_only` and `shell: "none"` restrict, so they leave the matching hint in place.
 */
export function envelopeCoveredByRequires(envelope: ExecutionEnvelope, requires: SubtaskRequirements | undefined): ExecutionEnvelope {
  const coversRead = requires?.read_scope === "host_readable" || (requires?.external_read_paths?.length ?? 0) > 0;
  const coversShell = requires?.shell === "readonly";
  return {
    ...envelope,
    ...(coversRead ? { read_scope: "host_readable" as const } : {}),
    ...(coversShell ? { shell: "readonly_sandboxed" as const } : {}),
  };
}

export interface PromptHintOptions {
  driver?: DriverKind;
  harness?: string;
  locale?: Locale;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Harnesses whose envelope would satisfy the missing access, named in the advice. */
  capableHarnesses?: readonly string[];
}

const URL_IN_PROMPT = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/\S+/gi;
const PATH_BOUNDARY = String.raw`(?<![\w.~:/\\@#$-])`;
const PATH_TAIL = String.raw`[^\s"'` + "`" + String.raw`<>|)\]]*`;
const TILDE_PATH = new RegExp(`${PATH_BOUNDARY}~[\\\\/]${PATH_TAIL}`, "g");
const POSIX_HOST_PATH = new RegExp(
  `${PATH_BOUNDARY}/(?:var|etc|tmp|home|Users|opt|proc|sys|run|root|Library|private|usr|srv|mnt|media|dev|boot|lib|bin|sbin)(?:/${PATH_TAIL})?(?![\\w-])`, "g");
const DRIVE_HOST_PATH = new RegExp(`(?<![\\w])[A-Za-z]:[\\\\/]${PATH_TAIL}`, "g");
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/** Diagnostic commands specific enough to recognize by name; they still count only where they read as an invocation. */
const BARE_SHELL_COMMAND = /(?<![\w./-])(?:journalctl|systemctl|dmesg|lsusb|lspci|nvidia-smi|kubectl)(?![\w-])/g;
/** Text right after a command that makes it read as an invocation: a flag, or a typical subcommand. */
const COMMAND_ARGUMENT = /^(?:[ \t]*[|>]|[ \t]+(?:-{1,2}[A-Za-z]|(?:status|start|stop|restart|reload|enable|disable|is-active|is-enabled|list-[\w-]+|show|cat|get|describe|logs|top|exec|apply|rollout)(?![\w-])))/;
/** Words right before a command that make it read as an action to take. */
const COMMAND_LEAD_VERB = new RegExp(
  `(?:^|[^\\p{L}\\p{N}_])(?:then|next|first|run|runs|running|execute|executes|executing|exec|invoke|launch|try|use|using|via|check|checks|checking|inspect|inspects|inspecting|call|calls|calling|запусти\\w*|выполни\\w*|вызови\\w*|используй\\w*|проверь\\w*)[ \\t]+(?:(?:the|a|an|sudo|command|then|и)[ \\t]+)*$`, "iu");
/** A negation among the last few words before a command: the prompt forbids or disclaims it, so it is no request. */
const COMMAND_NEGATION = /(?<![\p{L}\p{N}_])(?:not|never|without|no|don't|doesn't|didn't|won't|can't|cannot|avoid|instead of|rather than|нельзя|не|без)(?![\p{L}\p{N}_])/iu;
const NEGATION_WINDOW_WORDS = 5;
/** Bounded lookback window per command match so scanning a 100 KB single-line prompt stays strictly linear. */
const MAX_COMMAND_LOOKBACK_CHARS = 160;
/** Sentence or clause terminator: a negation in an earlier sentence does not cancel an invocation in the current one. */
const CLAUSE_BREAK = /[.!?;][ \t]+/;

/** Bounded current-clause prefix immediately preceding `index` (same line, after the last sentence/clause break). */
function commandClausePrefix(text: string, index: number): { before: string; clause: string; atLineStart: boolean } {
  const windowStart = Math.max(0, index - MAX_COMMAND_LOOKBACK_CHARS);
  const slice = text.slice(windowStart, index);
  const nlInSlice = slice.lastIndexOf("\n");
  const before = nlInSlice === -1 ? slice : slice.slice(nlInSlice + 1);
  const atLineStart = nlInSlice !== -1 || windowStart === 0;
  const parts = before.split(CLAUSE_BREAK);
  const clause = parts[parts.length - 1] ?? "";
  return { before, clause, atLineStart };
}

/** Whether a negation sits among the last few words before `index` in the same sentence/clause. */
function isNegatedInClause(clause: string): boolean {
  const words = clause.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  return COMMAND_NEGATION.test(words.slice(-NEGATION_WINDOW_WORDS).join(" "));
}

/** Whether the command at `index` of `text` reads as something to run, not as a passing or backtick-only mention. */
function readsAsInvocation(text: string, index: number, length: number): boolean {
  const { before, clause, atLineStart } = commandClausePrefix(text, index);
  if (isNegatedInClause(clause)) return false;
  const backtickOpened = /`[ \t]*$/.test(clause);
  const stripped = clause.replace(/`[ \t]*$/, "").replace(/(?:sudo[ \t]+)$/, "");
  // Standalone command on its own line (e.g., inside a shell block), but NOT a bare inline backtick mention at line start.
  if (atLineStart && before.replace(/(?:sudo[ \t]+)$/, "").trim() === "" && !backtickOpened) return true;
  if (/\$[ \t]+$/.test(stripped)) return true;
  if (COMMAND_LEAD_VERB.test(stripped)) return true;
  // For backticked commands like `` `git log --oneline` `` or `` `docker logs web` ``, inspect inside the backticks:
  // a bare backticked mention (`` `git status` ``) has nothing after it, whereas any argument/flag inside backticks is an invocation.
  const after = text.slice(index + length, index + length + 40);
  if (backtickOpened) {
    const closeTick = after.indexOf("`");
    if (closeTick !== -1) {
      const insideAfter = after.slice(0, closeTick);
      return /^[ \t]+\S/.test(insideAfter) || COMMAND_ARGUMENT.test(insideAfter);
    }
  }
  return COMMAND_ARGUMENT.test(after);
}
/** Commands that are also plain prose ("git status of the repo"); judged by the same invocation and negation rules as bare commands. */
const PHRASE_SHELL_COMMAND = /(?<![\w./-])(?:docker ps|docker logs|git log|git blame|git status|git diff|ip route|ss(?= -[a-z]))(?![\w-])/g;

function clipSample(text: string): string {
  const cleaned = redactSecrets(text.replace(TRAILING_PUNCTUATION, ""));
  return cleaned.length > MAX_SAMPLE_CHARS ? `${cleaned.slice(0, MAX_SAMPLE_CHARS)}...` : cleaned;
}

function outsideCwdLiterals(text: string, cwd: string, platform: NodeJS.Platform, home: string): string[] {
  const resolvedCwd = resolveCwdLexically(cwd, platform);
  const found: string[] = [];
  for (const pattern of [TILDE_PATH, POSIX_HOST_PATH, DRIVE_HOST_PATH]) {
    for (const match of text.matchAll(pattern)) {
      const literal = match[0].replace(TRAILING_PUNCTUATION, "");
      if (literal === "") continue;
      const expanded = literal.startsWith("~") ? expandTilde(literal, home) : literal;
      const kind = classifyPath(expanded, platform);
      if (kind === undefined) continue;
      const normalized = normalizeLexically(expanded, kind);
      if (kind === resolvedCwd.kind && isInside(resolvedCwd.path, normalized, kind)) continue;
      found.push(literal);
    }
  }
  return found;
}

/** Lexical only: a pure heuristic must not touch the file system. */
function resolveCwdLexically(cwd: string, platform: NodeJS.Platform): { path: string; kind: PathKind } {
  const kind = classifyPath(cwd, platform) ?? (platform === "win32" ? "win" : "posix");
  return { path: normalizeLexically(libFor(kind).resolve(cwd), kind), kind };
}

function shellCommandsIn(text: string): string[] {
  const commands: string[] = [];
  for (const match of text.matchAll(BARE_SHELL_COMMAND)) {
    if (readsAsInvocation(text, match.index ?? 0, match[0].length)) commands.push(match[0]);
  }
  for (const match of text.matchAll(PHRASE_SHELL_COMMAND)) {
    if (readsAsInvocation(text, match.index ?? 0, match[0].length)) commands.push(match[0]);
  }
  return commands;
}

function capableSuffix(capable: readonly string[] | undefined, locale: Locale | undefined): string {
  if (!capable || capable.length === 0) return "";
  return tr(locale, ` Capable harnesses: ${capable.join(", ")}.`, ` Подходящие харнессы: ${capable.join(", ")}.`);
}

/**
 * Warnings for prompt text that asks for more than `envelope` offers: host paths outside `cwd` for a cwd-only
 * harness, diagnostic shell commands for a harness without a shell. Pure and warning-only: it never blocks a run, and
 * it returns nothing when the envelope already covers the access.
 */
export function detectPromptAccessHints(
  texts: readonly string[],
  cwd: string,
  envelope: ExecutionEnvelope,
  opts: PromptHintOptions = {},
): string[] {
  const needsReadHint = envelope.read_scope === "cwd_only";
  const needsShellHint = envelope.shell === "none";
  if (!needsReadHint && !needsShellHint) return [];
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  const scanned = texts
    .map((text) => (typeof text === "string" ? text.slice(0, MAX_PROMPT_SCAN_CHARS) : ""))
    .map((text) => (text.includes("://") ? text.replace(URL_IN_PROMPT, " ") : text));
  const who = [opts.driver, opts.harness && opts.harness !== opts.driver ? `(${opts.harness})` : undefined].filter(Boolean).join(" ") || "this";
  const hints: string[] = [];

  if (needsReadHint) {
    const literals = [...new Set(scanned.flatMap((text) => outsideCwdLiterals(text, cwd, platform, home)))];
    if (literals.length > 0) {
      const samples = literals.slice(0, MAX_HINT_SAMPLES).map(clipSample).join(", ");
      hints.push(tr(opts.locale,
        `The prompt references paths outside the working directory (${samples}), but the ${who} readonly harness can only read inside it, so those reads will be denied. ` +
        'Set requires: { read_scope: "host_readable" } (or external_read_paths) to route to an OS-sandboxed readonly harness, ' +
        `or stage copies inside the working directory / pass excerpts via inputs.${capableSuffix(opts.capableHarnesses, opts.locale)}`,
        `Промпт ссылается на пути вне рабочей директории (${samples}), но readonly-харнесс ${who} читает только внутри неё, поэтому такие чтения будут отклонены. ` +
        'Задайте requires: { read_scope: "host_readable" } (или external_read_paths), чтобы выбрать readonly-харнесс с ОС-песочницей, ' +
        `либо скопируйте файлы внутрь рабочей директории / передайте выдержки через inputs.${capableSuffix(opts.capableHarnesses, opts.locale)}`));
    }
  }

  if (needsShellHint) {
    const commands = [...new Set(scanned.flatMap(shellCommandsIn))];
    if (commands.length > 0) {
      const samples = commands.slice(0, MAX_HINT_SAMPLES).join(", ");
      hints.push(tr(opts.locale,
        `The prompt asks to run diagnostic shell commands (${samples}), but the ${who} readonly harness has no shell. ` +
        'Set requires: { shell: "readonly" } to route to a harness with an OS-sandboxed readonly shell, ' +
        `or run the command yourself and pass its output via inputs.${capableSuffix(opts.capableHarnesses, opts.locale)}`,
        `Промпт просит выполнить диагностические shell-команды (${samples}), но у readonly-харнесса ${who} нет shell. ` +
        'Задайте requires: { shell: "readonly" }, чтобы выбрать харнесс с readonly-shell в ОС-песочнице, ' +
        `либо выполните команду сами и передайте вывод через inputs.${capableSuffix(opts.capableHarnesses, opts.locale)}`));
    }
  }
  return hints;
}

// ---------------------------------------------------------------------------------------------------------------------
// Access-denial remediation
// ---------------------------------------------------------------------------------------------------------------------

export interface RemediationOptions {
  harness?: string;
  capableReadHarnesses?: readonly string[];
  capableShellHarnesses?: readonly string[];
  locale?: Locale;
}

const SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell"]);
const WRITE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function totalCount(denials: readonly AccessDenial[]): number {
  return denials.reduce((sum, denial) => sum + denial.count, 0);
}

function firstTarget(denials: readonly AccessDenial[]): string | undefined {
  const target = denials.find((denial) => denial.sample_target)?.sample_target;
  return target === undefined ? undefined : clipSample(target);
}

/** Concise next-step advice for a run that had tool calls denied, or undefined when nothing was denied. */
export function buildAccessRemediation(denials: readonly AccessDenial[], opts: RemediationOptions = {}): string | undefined {
  if (denials.length === 0) return undefined;
  const locale = opts.locale;
  const who = opts.harness ? ` (${opts.harness})` : "";
  const parts: string[] = [];

  const outside = denials.filter((denial) => denial.kind === "outside_cwd");
  if (outside.length > 0) {
    const target = firstTarget(outside);
    const example = target ? tr(locale, `, e.g. ${target}`, `, например ${target}`) : "";
    parts.push(tr(locale,
      `The readonly harness${who} confines file tools to the working directory; ${totalCount(outside)} read(s) outside it were denied${example}. ` +
      'Set requires: { read_scope: "host_readable" } (or external_read_paths) to route to an OS-sandboxed readonly harness, ' +
      `or stage copies inside the working directory / pass excerpts via inputs.${capableSuffix(opts.capableReadHarnesses, locale)}`,
      `Readonly-харнесс${who} ограничивает файловые инструменты рабочей директорией; отклонено чтений вне неё: ${totalCount(outside)}${example}. ` +
      'Задайте requires: { read_scope: "host_readable" } (или external_read_paths), чтобы выбрать readonly-харнесс с ОС-песочницей, ' +
      `либо скопируйте файлы внутрь рабочей директории / передайте выдержки через inputs.${capableSuffix(opts.capableReadHarnesses, locale)}`));
  }

  const blocked = denials.filter((denial) => denial.kind === "tool_not_allowed");
  if (blocked.length > 0) {
    const tools = [...new Set(blocked.map((denial) => denial.tool))].join(", ");
    const advice: string[] = [];
    if (blocked.some((denial) => SHELL_TOOLS.has(denial.tool))) {
      advice.push(tr(locale,
        `for shell inspection set requires: { shell: "readonly" }${capableSuffix(opts.capableShellHarnesses, locale)}`,
        `для shell-диагностики задайте requires: { shell: "readonly" }${capableSuffix(opts.capableShellHarnesses, locale)}`));
    }
    if (blocked.some((denial) => WRITE_TOOLS.has(denial.tool))) {
      advice.push(tr(locale, 'use mode "write" if the task must change files', 'используйте mode "write", если задача должна менять файлы'));
    }
    if (advice.length === 0) advice.push(tr(locale, "give the subtask to a harness that offers these tools", "отдайте подзадачу харнессу, у которого есть эти инструменты"));
    parts.push(tr(locale,
      `${totalCount(blocked)} call(s) to tools not allowed in this run were denied (${tools}); ${advice.join("; ")}.`,
      `Отклонено вызовов инструментов, не разрешённых в этом запуске: ${totalCount(blocked)} (${tools}); ${advice.join("; ")}.`));
  }

  const other = denials.filter((denial) => denial.kind === "permission_denied");
  if (other.length > 0) {
    const tools = [...new Set(other.map((denial) => denial.tool))].join(", ");
    parts.push(tr(locale,
      `${totalCount(other)} tool call(s) were denied by the harness permission policy (${tools}); check the harness permission settings or route the subtask to another harness.`,
      `Политика разрешений харнесса отклонила вызовов инструментов: ${totalCount(other)} (${tools}); проверьте настройки разрешений харнесса или отдайте подзадачу другому харнессу.`));
  }
  return parts.join(" ");
}
