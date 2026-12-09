import { existsSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { redactSecrets } from "../logging.js";
import { ProgressTracker } from "../runtime/checkpoint.js";
import type { NormalizedActionEvent } from "../runtime/stuck-detector.js";
import type {
  EcosystemEnvelope, ExecutionEnvelope, HarnessHealth, LiveProgressStats, ProgressCheckpoint, RunMode, SecurityGuarantee, StructuredError,
  UsageStats,
} from "../types.js";
import type { HarnessConfig } from "../config/schema.js";
import {
  FREEHAND_BASE_ENV_ALLOWLIST,
  FREEHAND_UNROUTABLE_AUTH_HOST,
  freehandChatGptRouteProblem,
  inspectFreehandAuthOffline,
  prepareFreehandCredentials,
  readFreehandJsonFile,
  resolveFreehandEndpoint,
  resolveRealFreehandHome,
  stageCopilotStatus,
  type FreehandEndpointConfig,
  type PreparedFreehandCredentials,
} from "./freehand-credentials.js";
import { LANDLOCK_STDERR_PREFIX } from "./freehand-sandbox-landlock.js";
import {
  JOB_HOME_DIR_NAME, buildFreehandReadonlyLaunch, probeFreehandSandbox, sandboxUnavailable,
  type FreehandNativeSandboxKind, type FreehandSandboxProbeResult,
} from "./freehand-sandbox.js";
import { SEATBELT_RUNTIME_DIR_PREFIX, isSeatbeltSandboxDiagnostic } from "./freehand-sandbox-seatbelt.js";
import {
  buildFreehandWslInvocation, isWslAuthDiagnostic, isWslConfigDiagnostic, isWslSandboxDiagnostic, probeWslFreehand, type WslExecRunner,
} from "./freehand-wsl.js";
import {
  isOrchestratorMcpServer, isUninspectedDefinitionKey, mcpPolicyViolation, mcpRunPolicy, missingAllowlistWarning, selectMcpServers, type ConfiguredMcpServer,
} from "./mcp-policy.js";
import { BoundedMessages, versionAtLeast, withInlineSystemContext } from "./parsers.js";
import {
  BoundedText,
  DEFAULT_PROBE_TIMEOUT_MS,
  adapterError,
  asNumber,
  asString,
  classifiedFailure,
  degradedOrParseError,
  execProbe,
  exitedCleanly,
  hasFreehandExtraArgs,
  healthNow,
  isExplicitEffort,
  isFreehandManagedArg,
  isObject,
  isWrapperHarness,
  mapEffortWith,
  probeBinaryAndVersion,
  readOptionalConfigText,
  requireLaunch,
  resolveBinary,
  safeToolTarget,
  safeToolVariant,
  streamWarnings,
  tail,
  tryParseJson,
  writePrivateFile,
  type JsonObject,
} from "./probe-utils.js";
import {
  BoundedEventQueue,
  actionOutcomeSignature,
  type AdapterStreamParser,
  type AssistantTurnEvent,
  type BuildInvocationInput,
  type BuiltInvocation,
  type CliAdapter,
  type FinishParseInput,
  type ParsedAdapterResult,
  type StreamParserOptions,
} from "./types.js";

const LABEL = "Microsoft Freehand";
const MIN_FREEHAND_VERSION: [number, number, number] = [0, 1, 3];
const EVENT_SCHEMA_VERSION = 1;
const WINDOWS_UNSUPPORTED = "Microsoft Freehand requires POSIX bash (use WSL2 on Windows).";
export const FREEHAND_UNSANDBOXED_WRITE_WARNING =
  "Microsoft Freehand write mode runs without an OS filesystem sandbox (unsandboxed). Prefer isolation='worktree'.";
const READONLY_INSTRUCTION =
  "This is a read-only run: inspect and analyze only. Do not create, modify, delete, or move any file, and do not change any state.";

const MAX_USER_CONFIG_BYTES = 1024 * 1024;
const MAX_AGENTS_MD_BYTES = 64 * 1024;
const MAX_MCP_SERVERS = 64;
const MAX_USER_ENV_EXCLUDES = 64;
const MAX_ENV_EXCLUDE_CHARS = 256;
const MAX_GIT_ROOT_LEVELS = 64;
const PRIVATE_DIR_MODE = 0o700;
const MAX_LOG_FIELD_CHARS = 400;
const MAX_PENDING_TOOL_NAMES = 64;
const MAX_PENDING_TOOLS_PER_NAME = 256;
const MAX_DIAGNOSTIC_CHARS = 500;
const DEFAULT_TOOL_NAME = "bash";
const SHELL_ENV_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*", "FREEHAND_AUTH_BASE"];
const GOOGLE_ENV = ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG", "GOOGLE_CLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GCLOUD_PROJECT"];
/** Copilot tokens and the Copilot SDK interpreter Freehand starts its bridge with (`FREEHAND_COPILOT_PYTHON`). */
const COPILOT_ENV = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "FREEHAND_COPILOT_PYTHON"];
const READ_ONLY_FILE_MODE = 0o400;
/** Credential files of a Freehand home that a copied file may never be (or alias). */
const PRIVATE_CREDENTIAL_FILES: readonly string[] = ["auth.json", "config.json"];
/** Shortest MCP env/header value registered as a secret (shorter strings are flags or names, and would over-redact). */
const MIN_MCP_SECRET_CHARS = 8;
const MAX_MCP_SECRETS = 256;
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** Keys that would reach an object's prototype chain instead of naming an MCP server. */
const FORBIDDEN_SERVER_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SCHEMA_WARNINGS = 8;
const MAX_SANITIZED_LINE_CHARS = 8192;

const EFFORT_SYNONYMS: Record<string, string> = {
  off: "none",
  minimal: "low",
  "extra-high": "xhigh",
  "x-high": "xhigh",
  maximum: "max",
};

/**
 * The stock `[exit N, 1.2s]` footer at the end of a Bash tool result (N negative when a signal ended the command). It is the
 * command's real outcome, so it is judged before any other pattern: `[exit 0, ...]` is a success whatever the output says.
 */
const TOOL_EXIT_FOOTER = /\[exit\s+(-?\d+),\s*[\d.]+s\]\s*$/;
const TOOL_KILLED_FAILURE = /\[killed after [\d.]+s timeout\]\s*$/;
/**
 * A tool call Freehand refused or that crashed before (or instead of) running: the whole result is `<tool>: <reason>`, so
 * the patterns are anchored at its start. Only applied to a result without an exit footer (a command that ran has one).
 */
const TOOL_PRE_EXEC_FAILURE =
  /^[\w.-]+: (?:the tool call failed \(|arguments are not valid JSON|arguments must be a JSON object|missing or invalid argument\(s\)|timeout_s must be|blocked by hook:)|^unknown tool /;
/**
 * The job's credential lease: its sandboxed token refresh points at the disabled `disabled://` endpoint (or the legacy
 * `.invalid` host / discard port). Only ever matched for a run that holds a lease.
 */
const LEASE_UNREACHABLE_AUTH_BASE = new RegExp(
  `${FREEHAND_UNROUTABLE_AUTH_HOST.replace(/[.]/g, "\\.")}|unknown url type: disabled|freehand-refresh-disabled\\.invalid|127\\.0\\.0\\.1:9(?!\\d)`, "i");
/** Freehand's `AuthError` for a failed refresh; under a lease any of them means the lease expired. */
const TOKEN_REFRESH_FAILED = /token refresh failed \(/i;
/** bwrap prints its own setup failures as `bwrap: <reason>` at the start of a stderr line; a mention elsewhere is not one. */
const BWRAP_STDERR_LINE = /^[ \t]*bwrap:\s/im;
/** The Landlock launcher prints `agrmcp-landlock: <reason>` at the start of a stderr line and exits 125. */
const LANDLOCK_STDERR_LINE = new RegExp(`^[ \\t]*${LANDLOCK_STDERR_PREFIX}`, "m");
/** Hosts whose endpoint is on the loopback interface: only then may a macOS readonly run reach local TCP services. */
const LOOPBACK_API_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Which sandbox launcher reported that it could not start (bwrap, Landlock, Seatbelt or WSL2), judged from stderr start-of-
 * line prefixes. The Landlock prefix only counts for a failed exit (the launcher exits 125), so a successful run that merely
 * printed it is never misread.
 */
function failedSandboxLauncher(stderr: string, exitCode: number | null): string | undefined {
  if (isWslSandboxDiagnostic(stderr)) return "WSL2";
  if (exitCode !== 0 && LANDLOCK_STDERR_LINE.test(stderr)) return "Landlock";
  if (isSeatbeltSandboxDiagnostic(stderr)) return "Seatbelt";
  if (BWRAP_STDERR_LINE.test(stderr)) return "bwrap";
  return undefined;
}

/** True when the configured `api_base` names the local host (`localhost`, `127.0.0.1` or `[::1]`). */
function isLoopbackApiBase(apiBase: string | undefined): boolean {
  if (!apiBase) return false;
  try {
    return LOOPBACK_API_HOSTS.has(new URL(apiBase).hostname.toLowerCase());
  } catch {
    return false;
  }
}
/** Exit 2 wording that really names missing sign-in (Freehand `credentials_problem`); a bare "api key" mention is not enough. */
const EXIT_2_AUTH_PATTERN =
  /not signed in|run `?freehand login|no anthropic api key|credentials are unavailable|sign in again|auth\.json|gcloud auth application-default login/i;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function containsPath(parent: string, child: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function errorMessage(error: unknown): string {
  if (isObject(error) && typeof error.message === "string") return error.message;
  return error instanceof Error ? error.message : "unknown error";
}

function clipText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…[${text.length - maxChars} more chars]`;
}

function stringArray(value: unknown, maxEntries: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= maxChars).slice(0, maxEntries);
}

/** The flag name only: a value after `=` is never echoed. */
function flagName(arg: string): string {
  const equals = arg.indexOf("=");
  return equals < 0 ? arg : arg.slice(0, equals);
}

function assertSafeExtraArgs(extraArgs: readonly string[], mode: RunMode): void {
  const managed = extraArgs.find(isFreehandManagedArg);
  if (managed !== undefined) {
    throw adapterError("SANDBOX_POLICY_VIOLATION",
      `${LABEL} extra_args contains ${JSON.stringify(flagName(managed))}, a flag the orchestrator sets itself; remove it from extra_args.`, false);
  }
  // No unverified flag may reach a sandboxed readonly run: it could widen the tool set or move state outside the sandbox.
  if (mode === "readonly" && extraArgs.length > 0) {
    throw adapterError("SANDBOX_POLICY_VIOLATION",
      `${LABEL} readonly runs accept no extra_args (found ${JSON.stringify(flagName(extraArgs[0]))}): an unverified flag could weaken the sandbox.`, false);
  }
}

// ---------------------------------------------------------------------------
// User configuration (read-only; the worker only ever sees a generated copy)
// ---------------------------------------------------------------------------

async function readUserConfig(realFreehandHome: string, policyKind: "off" | "inherit" | "allowlist"): Promise<JsonObject> {
  const file = await readFreehandJsonFile(join(realFreehandHome, "config.json"), MAX_USER_CONFIG_BYTES);
  if (file.kind === "missing") return {};
  if (file.kind === "ok") return file.data;
  if (policyKind !== "off") {
    throw mcpPolicyViolation(
      `inherit_mcp is true, but the Freehand config cannot be inspected (${file.reason}), so an agent-router MCP server in it cannot be excluded. ` +
      "Repair the file or set inherit_mcp = false for this harness or run.",
    );
  }
  throw adapterError("CONFIG_INVALID", `The Freehand config cannot be used: ${file.reason}`, false);
}

function configuredMcpServers(userConfig: JsonObject): ConfiguredMcpServer[] {
  const table = userConfig.mcp_servers;
  if (table === undefined) return [];
  if (!isObject(table) || Object.keys(table).length > MAX_MCP_SERVERS) {
    throw mcpPolicyViolation(
      `inherit_mcp is true, but the Freehand config mcp_servers entry is not an object with at most ${MAX_MCP_SERVERS} servers, ` +
      "so an agent-router MCP server in it cannot be excluded. Repair it or set inherit_mcp = false for this harness or run.",
    );
  }
  return Object.entries(table).map(([name, definition]) => ({ name, definition }));
}

/**
 * The environment the Freehand child process starts with (and expands MCP `${VAR}` templates against, as Freehand's
 * `mcp.expand` does with `os.environ`): the job environment filtered by the adapter's allowlist (exact names, or a prefix
 * for a trailing `*`), plus the adapter's own overrides.
 */
function resolvedChildEnv(env: NodeJS.ProcessEnv, allowlist: readonly string[], overrides: Record<string, string>): NodeJS.ProcessEnv {
  const exact = new Set(allowlist.filter((name) => !name.endsWith("*")));
  const prefixes = allowlist.filter((name) => name.endsWith("*")).map((name) => name.slice(0, -1));
  const child: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix))) child[name] = value;
  }
  return { ...child, ...overrides };
}

/** A `${VAR}` template expanded as Freehand 0.1.3 `mcp.expand` does: an unset variable becomes the empty string. */
function expandMcpTemplate(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(ENV_REFERENCE, (_match, name: string) => env[name] ?? "");
}

/**
 * Every credential-like string an MCP server definition carries in its environment or headers: each literal value, each
 * `${VAR}` it references (resolved from the job environment and from the child environment), and the whole value expanded
 * against the child environment (`Bearer ${TOKEN}` registers the resolved `Bearer <token>`), each at least
 * {@link MIN_MCP_SECRET_CHARS} long. More than {@link MAX_MCP_SECRETS} values refuse the run (CONFIG_INVALID): a server
 * whose secrets were not all registered would leak them unredacted.
 */
function collectMcpSecrets(definition: JsonObject, env: NodeJS.ProcessEnv, childEnv: NodeJS.ProcessEnv, found: Set<string>): void {
  const add = (secret: string | undefined) => {
    if (secret === undefined || secret.length < MIN_MCP_SECRET_CHARS || found.has(secret)) return;
    if (found.size >= MAX_MCP_SECRETS) {
      throw adapterError("CONFIG_INVALID",
        `The selected Freehand MCP servers carry more than ${MAX_MCP_SECRETS} environment or header values, so not all of them can be ` +
        "registered for redaction. Reduce them, leave servers out of mcp_allowlist, or set inherit_mcp = false.", false);
    }
    found.add(secret);
  };
  const addValue = (value: string) => {
    add(value);
    for (const match of value.matchAll(ENV_REFERENCE)) {
      add(env[match[1]!]);
      add(childEnv[match[1]!]);
    }
    add(expandMcpTemplate(value, childEnv));
  };
  for (const [key, table] of Object.entries(definition)) {
    if (!isUninspectedDefinitionKey(key)) continue;
    if (typeof table === "string") addValue(table);
    else if (Array.isArray(table)) for (const item of table) { if (typeof item === "string") addValue(item); }
    else if (isObject(table)) for (const value of Object.values(table)) { if (typeof value === "string") addValue(value); }
  }
}

/** Python truthiness of a JSON value (Freehand reads `spec.get("command")`, `spec.get("args") or []`). */
function isPythonTruthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return true;
}

/**
 * Refuses (fail closed) a stdio MCP server whose launcher runs the orchestrator itself, judged on what Freehand 0.1.3
 * actually executes (`Popen([str(command), *map(str, args)], cwd=spec.cwd)`): the command is resolved the way `Popen` does
 * (a bare name on the child's PATH, a relative path against the server's `cwd`, else the job's working directory) and
 * canonicalized, then the canonical command and its arguments go through the orchestrator ownership matcher. A definition
 * whose command or arguments cannot be inspected, or whose command does not resolve, is refused as well.
 */
function assertNotOrchestratorLauncher(name: string, definition: JsonObject, jobCwd: string, childEnv: NodeJS.ProcessEnv): void {
  if (!isPythonTruthy(definition.command)) return; // A URL server: its URL was already inspected by the policy matcher.
  const refuse = (reason: string) => mcpPolicyViolation(
    `The Freehand MCP server ${JSON.stringify(name)} cannot be verified not to run the agent-router orchestrator (${reason}). ` +
    "Repair its definition, leave it out of mcp_allowlist, or set inherit_mcp = false.", { server: name });
  const command = definition.command;
  if (typeof command !== "string") throw refuse("its command is not a string");
  const rawArgs = definition.args;
  if (isPythonTruthy(rawArgs) && !Array.isArray(rawArgs)) throw refuse("its args are not a list");
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  if (!args.every((arg) => typeof arg === "string" || typeof arg === "number" || typeof arg === "boolean")) {
    throw refuse("its args are not plain strings");
  }
  const rawCwd = definition.cwd;
  if (isPythonTruthy(rawCwd) && typeof rawCwd !== "string") throw refuse("its cwd is not a string");
  const serverCwd = typeof rawCwd === "string" && rawCwd !== "" ? resolve(jobCwd, rawCwd) : jobCwd;
  const located = command.includes("/")
    ? resolveBinary(command, { baseDir: serverCwd })
    : resolveBinary(command, { pathEnv: childEnv.PATH ?? "" });
  if (located === undefined) throw refuse(`its command ${JSON.stringify(command).slice(0, 120)} does not resolve to an executable`);
  const canonical = realOrResolved(located);
  const argv = args.map(String);
  const candidates = [{ command: canonical, args: argv }, { command: located, args: argv }];
  if (candidates.some((candidate) => isOrchestratorMcpServer(name, candidate))) {
    throw mcpPolicyViolation(
      `The Freehand MCP server ${JSON.stringify(name)} launches the agent-router orchestrator itself (${JSON.stringify(canonical).slice(0, 160)}); ` +
      "a worker may never load it. Remove it from the Freehand config or mcp_allowlist, or set inherit_mcp = false.", { server: name });
  }
}

/**
 * The MCP servers a run loads: none in readonly or when MCP is off; otherwise the selected ones, each forced non-persistent.
 * The map has no prototype, a server name that would reach one (`__proto__`, ...) or a selected definition that is not an
 * object refuses the run, a stdio launcher that resolves to the orchestrator refuses it too, and every env/header secret of
 * a kept server (with its templates expanded against the child environment) is collected for redaction.
 */
function buildMcpServers(
  input: BuildInvocationInput, userConfig: JsonObject, warnings: string[], env: NodeJS.ProcessEnv, childEnv: NodeJS.ProcessEnv,
): { servers: Record<string, unknown>; secrets: string[] } {
  const policy = mcpRunPolicy(input);
  const kept = Object.create(null) as Record<string, unknown>;
  if (input.mode === "readonly" || policy.kind === "off") return { servers: kept, secrets: [] };
  const servers = configuredMcpServers(userConfig);
  const selection = selectMcpServers(LABEL, servers, policy.kind === "allowlist" ? policy.names : undefined);
  warnings.push(...missingAllowlistWarning(LABEL, selection.missing));
  const secrets = new Set<string>();
  for (const name of selection.keep) {
    if (FORBIDDEN_SERVER_NAMES.has(name)) {
      throw mcpPolicyViolation(`The Freehand config names an MCP server ${JSON.stringify(name)}, which is not a valid server name. Rename it or set inherit_mcp = false.`);
    }
    const definition = servers.find((server) => server.name === name)?.definition;
    if (!isObject(definition)) {
      throw mcpPolicyViolation(
        `The Freehand MCP server ${JSON.stringify(name)} is not defined by an object, so it cannot be made non-persistent. ` +
        "Repair it, leave it out of mcp_allowlist, or set inherit_mcp = false.",
      );
    }
    assertNotOrchestratorLauncher(name, definition, resolve(input.cwd), childEnv);
    collectMcpSecrets(definition, env, childEnv, secrets);
    Object.defineProperty(kept, name, { value: { ...definition, persistent: false }, enumerable: true, writable: true, configurable: true });
  }
  return { servers: kept, secrets: [...secrets] };
}

function findGitRoot(start: string): string | undefined {
  let dir = start;
  for (let level = 0; level < MAX_GIT_ROOT_LEVELS; level += 1) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** True when the user's own config already trusts the checkout the job was started for (its path, real path or git root). */
function userTrustsProject(userConfig: JsonObject, input: BuildInvocationInput): boolean {
  const projects = userConfig.projects;
  if (!isObject(projects)) return false;
  const start = resolve(input.sourceCwd ?? input.cwd);
  const bases = [...new Set([start, realOrResolved(start)])];
  const candidates = new Set<string>(bases);
  for (const base of bases) {
    const root = findGitRoot(base);
    if (root !== undefined) candidates.add(root);
  }
  return [...candidates].some((path) => Object.hasOwn(projects, path) && projects[path] === "trusted");
}

/**
 * The generated `projects` trust table: when the user's own config trusts the checkout, the job's working directory (path
 * and real path) and its git top level (path and real path) are trusted, so a run started in a subdirectory or a worktree
 * still finds the project's instructions the way Freehand would for the trusted project.
 */
function buildProjectsTrust(userConfig: JsonObject, input: BuildInvocationInput): Record<string, string> {
  const projects = Object.create(null) as Record<string, string>;
  if (!userTrustsProject(userConfig, input)) return projects;
  const cwd = resolve(input.cwd);
  const paths = new Set<string>([cwd, realOrResolved(cwd)]);
  for (const base of [...paths]) {
    const root = findGitRoot(base);
    if (root !== undefined) {
      paths.add(root);
      paths.add(realOrResolved(root));
    }
  }
  for (const path of paths) projects[path] = "trusted";
  return projects;
}

function buildGeneratedConfig(
  input: BuildInvocationInput, endpoint: FreehandEndpointConfig, userConfig: JsonObject, mcpServers: Record<string, unknown>,
): JsonObject {
  const userPolicy = isObject(userConfig.shell_environment_policy) ? userConfig.shell_environment_policy : {};
  const userExcludes = stringArray(userPolicy.exclude, MAX_USER_ENV_EXCLUDES, MAX_ENV_EXCLUDE_CHARS);
  const projects = buildProjectsTrust(userConfig, input);
  return {
    provider: endpoint.provider,
    auth: endpoint.authMode,
    ...(endpoint.apiBase ? { api_base: endpoint.apiBase } : {}),
    ...(endpoint.apiKeyEnv ? { api_key_env: endpoint.apiKeyEnv } : {}),
    mcp_servers: mcpServers,
    projects,
    shell_environment_policy: {
      inherit: "all",
      ignore_default_excludes: false,
      exclude: [...new Set([...SHELL_ENV_EXCLUDES, ...userExcludes])],
    },
  };
}

/** True when `path` is the same file (device and inode) as a credential file of any of the given Freehand homes. */
async function isPrivateCredentialFile(path: string, freehandHomes: readonly string[]): Promise<boolean> {
  const target = await stat(path);
  for (const home of freehandHomes) {
    for (const name of PRIVATE_CREDENTIAL_FILES) {
      try {
        const credential = await stat(join(home, name));
        if (credential.dev === target.dev && credential.ino === target.ino) return true;
      } catch {
        // Missing credential file: nothing to collide with.
      }
    }
  }
  return false;
}

/**
 * The user's AGENTS.md, copied only when it is a regular file of at most 64 KiB that is not a symbolic link, whose canonical
 * path stays `<real home>/AGENTS.md` and that is not (a hard link to) `auth.json` or `config.json` of the real Freehand home
 * or of the default `~/.freehand` (a custom `FREEHAND_HOME` may sit next to the default one). Returns the written path.
 */
async function copyAgentsFile(
  realFreehandHome: string, jobFreehandHome: string, warnings: string[], homeDir: string = homedir(),
): Promise<string | undefined> {
  const source = join(realFreehandHome, "AGENTS.md");
  const rejected = () => {
    warnings.push(
      `The Freehand AGENTS.md was not copied: it must be a regular file (not a symbolic link or a credential file) inside the Freehand home, ` +
      `of at most ${MAX_AGENTS_MD_BYTES / 1024} KiB.`);
    return undefined;
  };
  try {
    const info = await lstat(source);
    if (info.isSymbolicLink() || !info.isFile()) return rejected();
    const canonicalHome = await realpath(realFreehandHome);
    const canonicalSource = await realpath(source);
    if (canonicalSource !== join(canonicalHome, "AGENTS.md")) return rejected();
    if (PRIVATE_CREDENTIAL_FILES.includes(basename(canonicalSource))) return rejected();
    const defaultHome = join(homeDir, ".freehand");
    const homes = [...new Set([canonicalHome, realFreehandHome, defaultHome, realOrResolved(defaultHome)])];
    if (await isPrivateCredentialFile(canonicalSource, homes)) return rejected();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return rejected();
  }
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(source, MAX_AGENTS_MD_BYTES);
  } catch {
    return rejected();
  }
  return text === undefined ? undefined : writePrivateFile(jobFreehandHome, "AGENTS.md", text);
}

/**
 * The user's skills directory when it is a real directory that is exactly `<home>/skills` or lies wholly outside every
 * Freehand home (a symlink to a separate skills folder), so it never exposes `auth.json`, `config.json` or `mcp`.
 */
async function resolveSkillsSource(realFreehandHome: string, homeDir: string): Promise<string | undefined> {
  try {
    const skills = await realpath(join(realFreehandHome, "skills"));
    if (!(await stat(skills)).isDirectory()) return undefined;
    const homes = [...new Set([
      resolve(realFreehandHome), realOrResolved(realFreehandHome), join(homeDir, ".freehand"), realOrResolved(join(homeDir, ".freehand")),
    ])];
    for (const home of homes) {
      if (skills === join(home, "skills")) continue;
      if (containsPath(skills, home) || containsPath(home, skills)) return undefined;
    }
    return skills;
  } catch {
    return undefined;
  }
}

function resolveEndpoint(harness: HarnessConfig, userConfig: JsonObject): FreehandEndpointConfig {
  return resolveFreehandEndpoint({
    provider: harness.default_upstream_provider,
    apiBase: harness.api_base,
    apiKeyEnv: harness.api_key_env,
    authMode: harness.auth_mode,
  }, userConfig);
}

/**
 * Creates the job's private Freehand home (with an empty `home` for the synthetic `HOME`) and writes the leased
 * credentials, the generated config, the copied AGENTS.md and, in write mode, the skills link. The caller removes the
 * whole directory when this (or anything after it) fails.
 */
async function prepareJobFreehandHome(opts: {
  input: BuildInvocationInput;
  jobFhHome: string;
  endpoint: FreehandEndpointConfig;
  realHome: string;
  userConfig: JsonObject;
  mcpServers: Record<string, unknown>;
  skillsSource: string | undefined;
  binaryPath: string;
  env: NodeJS.ProcessEnv;
  warnings: string[];
}): Promise<{ creds: PreparedFreehandCredentials }> {
  const { input, jobFhHome, endpoint, realHome, warnings } = opts;
  // The caller removed any earlier entry at this path, so this creates a fresh directory (and the job directory if needed).
  await mkdir(jobFhHome, { mode: PRIVATE_DIR_MODE, recursive: true });
  await chmod(jobFhHome, PRIVATE_DIR_MODE);
  await mkdir(join(jobFhHome, JOB_HOME_DIR_NAME), { mode: PRIVATE_DIR_MODE });

  const creds = await prepareFreehandCredentials({
    endpoint, realFreehandHome: realHome, binaryPath: opts.binaryPath, env: opts.env, leaseSeed: input.jobDir,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.expectedRunSec !== undefined ? { expectedRunSec: input.expectedRunSec } : {}),
  });
  warnings.push(...creds.warnings);
  await writePrivateFile(jobFhHome, "auth.json", JSON.stringify(creds.authJson, null, 2));

  const generated = buildGeneratedConfig(input, endpoint, opts.userConfig, opts.mcpServers);
  const configPath = await writePrivateFile(jobFhHome, "config.json", JSON.stringify(generated, null, 2));
  await copyAgentsFile(realHome, jobFhHome, warnings);
  // Freehand's Copilot readiness check reads this status file from its home (display metadata only, no credential).
  if (endpoint.provider === "copilot") await stageCopilotStatus(realHome, jobFhHome);
  if (input.mode === "write") {
    if (opts.skillsSource !== undefined) await symlink(opts.skillsSource, join(jobFhHome, "skills"), "dir");
    // Defense in depth for the unsandboxed run: the worker cannot rewrite its own config in place. Cleanup still works, since
    // removing a file needs write access to its (0700) directory, not to the file.
    await chmod(configPath, READ_ONLY_FILE_MODE);
  }
  return { creds };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const UPGRADED_READONLY_ENVELOPE: ExecutionEnvelope = {
  read_scope: "host_readable", shell: "readonly_sandboxed", host_secrets_readable: true, verified: "flags",
};

/** Test seams of the adapter; every field defaults to the live host (`process.platform`, the real runners and paths). */
export interface FreehandAdapterOptions {
  platform?: NodeJS.Platform;
  /** Linux: `landlock` skips bubblewrap. */
  preferSandboxBackend?: FreehandNativeSandboxKind;
  /** Windows: replaces the `wsl.exe` runner of the WSL2 probe. */
  wslExecRunner?: WslExecRunner;
  /** macOS: replaces the command runner of the Seatbelt self-test. */
  seatbeltExecRunner?: typeof execProbe;
  /** macOS: an alternative `sandbox-exec` path. */
  sandboxExecPath?: string;
}

/** Where a macOS run's private runtime directories live, outside the orchestrator state the profile denies. */
function seatbeltRuntimeRoot(): string {
  return join(realOrResolved(tmpdir()), `${SEATBELT_RUNTIME_DIR_PREFIX}root`);
}

/**
 * Makes sure the (shared, predictable) Seatbelt runtime root is a real directory owned by this user, creating it `0700` when
 * absent, before anything inside it is removed or created: another account must never be able to pre-create it (or plant
 * a symbolic link there) to capture the job's credentials or redirect the cleanup of a leftover job directory.
 */
async function ensureOwnedSeatbeltRoot(root: string): Promise<void> {
  const refuse = () => sandboxUnavailable(
    "The macOS Seatbelt runtime directory is not a private directory owned by this user, so the readonly sandbox cannot start.");
  try {
    await mkdir(root, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw refuse();
  }
  const info = await lstat(root);
  const uid = process.getuid?.();
  if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) throw refuse();
  await chmod(root, PRIVATE_DIR_MODE);
}

export class FreehandAdapter implements CliAdapter {
  readonly driver = "freehand" as const;

  constructor(private readonly options: FreehandAdapterOptions = {}) {}

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  /** The readonly OS sandbox (bubblewrap, Landlock, Seatbelt or WSL2) is verified by `probe()`, so nothing is claimed here before that. */
  readonly dynamicReadonlySandbox = true;
  readonly securityGuarantees: Record<RunMode, SecurityGuarantee> = {
    readonly: "unsandboxed",
    write: "unsandboxed",
  };
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unsupported", shell: "none", verified: "flags" },
    write: { read_scope: "host_readable", shell: "unsandboxed", host_secrets_readable: true, verified: "flags" },
  };
  /** The generated config has no hooks; MCP is off in readonly and limited to the selected, non-persistent servers in write. */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "native", skills: "native", native_subagents: "always_off", mcp_isolation: "enforced" },
    write: { instructions: "native", skills: "native", native_subagents: "always_off", mcp_isolation: "selective_allowlist" },
  };

  mapEffort(effort: string): string {
    return mapEffortWith(EFFORT_SYNONYMS, effort);
  }

  /** Strictly offline: no `freehand check`, no `freehand models`, no token refresh. */
  async probe(harnessId: string, harness: HarnessConfig, options: { timeoutMs?: number; refresh?: boolean } = {}): Promise<HarnessHealth> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const base = { harnessId, harness, driver: this.driver, securityGuarantees: this.securityGuarantees, executionEnvelopes: this.executionEnvelopes };
    const platform = this.platform;
    if (platform === "win32") return this.probeWindows(base, harness, options);
    const binary = await probeBinaryAndVersion(base, timeoutMs);
    if (binary.health) return binary.health;
    const binaryPath = binary.binaryPath;
    if (!binaryPath) return healthNow(base, { installed: false, note: `Binary ${JSON.stringify(harness.binary)} was not found on PATH (CLI_NOT_FOUND).` });

    const notes: string[] = [];
    // Only a parsed version of at least 0.1.3 is verified: an older or an unparsable one never gets the sandbox upgrade.
    const versionCheck = versionAtLeast(binary.version, MIN_FREEHAND_VERSION);
    const versionVerified = binary.version !== undefined && versionCheck === true;
    const belowMinimum = versionCheck === false;
    if (belowMinimum) {
      notes.push(`Freehand ${binary.version} is older than 0.1.3; upgrade with \`freehand update\`.`);
    }
    const env = process.env;
    const realHome = resolveRealFreehandHome(env);
    const userFile = await readFreehandJsonFile(join(realHome, "config.json"), MAX_USER_CONFIG_BYTES);
    const invalidConfig = userFile.kind === "invalid";
    if (userFile.kind === "invalid") notes.push(userFile.reason);
    let endpoint: FreehandEndpointConfig;
    try {
      endpoint = resolveEndpoint(harness, userFile.kind === "ok" ? userFile.data : {});
    } catch (error) {
      // An unknown provider or auth value (or an invalid combination) in config.json: readiness is never claimed from it.
      return healthNow(base, {
        installed: true, binary_path: binaryPath, ...(binary.version ? { version: binary.version } : {}),
        ...(versionCheck !== undefined ? { version_supported: versionCheck } : {}),
        auth_status: "unknown",
        note: [...notes, errorMessage(error), "The readonly sandbox stays unverified until the Freehand configuration is repaired."].join(" "),
      });
    }
    const auth = await inspectFreehandAuthOffline({ endpoint, realFreehandHome: realHome, env, binaryPath });
    if (auth.note) notes.push(auth.note);
    // A malformed config.json makes the endpoint a guess, so readiness is never claimed from it.
    const authStatus = invalidConfig ? "unknown" : auth.status;

    const wrapper = isWrapperHarness("freehand", harness);
    const extraArgs = hasFreehandExtraArgs(harness.extra_args);
    // A wrapper binary stays unverified: nothing proves it keeps the sandbox flags, so it is not even self-tested; neither
    // is a configuration that cannot be upgraded anyway.
    const upgradable = !wrapper && !extraArgs && versionVerified && !invalidConfig;
    const sandboxProbe: FreehandSandboxProbeResult | undefined = upgradable
      ? await probeFreehandSandbox({
        binaryPath, env, platform, timeoutMs,
        ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
        ...(this.options.preferSandboxBackend !== undefined ? { preferBackend: this.options.preferSandboxBackend } : {}),
        ...(this.options.sandboxExecPath !== undefined ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
        ...(this.options.seatbeltExecRunner !== undefined ? { seatbeltExecRunner: this.options.seatbeltExecRunner } : {}),
      })
      : undefined;
    let verified = base;
    if (upgradable && sandboxProbe?.available) {
      verified = this.withUpgradedReadonly(base);
      notes.push(`Readonly sandbox: ${sandboxProbe.detail ?? sandboxProbe.backend ?? "verified"}.`);
    } else if (wrapper) {
      notes.push("A wrapper binary keeps the readonly sandbox unverified.");
    } else if (extraArgs) {
      notes.push("extra_args keep the readonly sandbox unverified.");
    } else if (!versionVerified) {
      notes.push(belowMinimum
        ? "The readonly sandbox is only verified for Freehand 0.1.3 or newer."
        : "The readonly sandbox stays unverified: the Freehand version could not be determined (0.1.3 or newer is required).");
    } else if (invalidConfig) {
      notes.push("The readonly sandbox stays unverified until the Freehand config.json is repaired.");
    } else if (sandboxProbe?.reason) {
      notes.push(sandboxProbe.reason);
    }
    return healthNow(verified, {
      installed: true,
      binary_path: binaryPath,
      ...(binary.version ? { version: binary.version } : {}),
      ...(versionCheck !== undefined ? { version_supported: versionCheck } : {}),
      auth_status: authStatus,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    });
  }

  /** The health base with the readonly guarantee and envelope upgraded to a verified OS sandbox. */
  private withUpgradedReadonly<T extends { securityGuarantees: Record<RunMode, SecurityGuarantee>; executionEnvelopes?: Record<RunMode, ExecutionEnvelope> }>(
    base: T,
  ): T {
    return {
      ...base,
      securityGuarantees: { ...this.securityGuarantees, readonly: "os_sandbox" },
      executionEnvelopes: { ...this.executionEnvelopes, readonly: { ...UPGRADED_READONLY_ENVELOPE } },
    };
  }

  /**
   * Windows: Freehand needs POSIX bash, so a stock binary runs inside WSL2 and is judged from the offline WSL2 probe (the
   * distribution's own Freehand, login state and Linux sandbox). A wrapper binary is not bridged and stays unsupported.
   */
  private async probeWindows(
    base: Parameters<typeof healthNow>[0], harness: HarnessConfig, options: { timeoutMs?: number; refresh?: boolean },
  ): Promise<HarnessHealth> {
    if (isWrapperHarness("freehand", harness)) {
      const binaryPath = resolveBinary(harness.binary);
      return healthNow(base, {
        installed: Boolean(binaryPath),
        ...(binaryPath ? { binary_path: binaryPath } : {}),
        auth_status: "unknown",
        note: "Freehand 0.1.3 requires POSIX bash (use WSL2 on Windows).",
      });
    }
    let endpoint: FreehandEndpointConfig;
    try {
      endpoint = resolveEndpoint(harness, {});
    } catch (error) {
      return healthNow(base, { installed: false, auth_status: "unknown", note: `${errorMessage(error)} The WSL2 bridge stays unverified until the harness configuration is repaired.` });
    }
    const wsl = await probeWslFreehand({
      endpoint, env: process.env, platform: "win32",
      ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(this.options.wslExecRunner ? { execRunner: this.options.wslExecRunner } : {}),
    });
    if (!wsl.wslAvailable || !wsl.freehandInstalled) {
      return healthNow(base, { installed: false, auth_status: "unknown", note: wsl.diagnostic });
    }
    const hasExtraArgs = hasFreehandExtraArgs(harness.extra_args);
    const upgraded = wsl.versionSupported && wsl.sandbox.available && !hasExtraArgs;
    const notes = [wsl.sandbox.detail ?? wsl.diagnostic];
    if (wsl.authDetail) notes.push(wsl.authDetail);
    if (hasExtraArgs) notes.push("extra_args keep the readonly sandbox unverified.");
    return healthNow(upgraded ? this.withUpgradedReadonly(base) : base, {
      installed: true,
      ...(wsl.freehandVersion ? { version: wsl.freehandVersion } : {}),
      version_supported: wsl.versionSupported,
      auth_status: wsl.authStatus,
      note: notes.join(" "),
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    const platform = this.platform;
    const windows = platform === "win32";
    // A wrapper binary is never bridged through WSL2: nothing proves it keeps the managed flags.
    if (windows && isWrapperHarness("freehand", input.harness)) throw adapterError("HARNESS_UNAVAILABLE", WINDOWS_UNSUPPORTED, false);
    const extraArgs = input.harness.extra_args ?? [];
    assertSafeExtraArgs(extraArgs, input.mode);
    const nativeEffort = this.mapEffort(input.effort);
    // On Windows Freehand lives inside WSL2, so there is no host binary to resolve.
    const launch = windows ? undefined : requireLaunch(input.harness.binary);
    const binaryPath = launch?.command ?? input.harness.binary;
    const env = input.env ?? process.env;
    const realHome = resolveRealFreehandHome(env);
    const policy = mcpRunPolicy(input);
    const userConfig = await readUserConfig(realHome, policy.kind);
    const endpoint = resolveEndpoint(input.harness, userConfig);
    if (endpoint.provider === "openai-chat" && !endpoint.apiBase) {
      throw adapterError("CONFIG_INVALID", "Freehand openai-chat requires api_base.", false);
    }
    const chatGptProblem = freehandChatGptRouteProblem(endpoint);
    if (chatGptProblem !== undefined) throw adapterError("CONFIG_INVALID", chatGptProblem, false);

    const envAllowlist = [...new Set([
      ...FREEHAND_BASE_ENV_ALLOWLIST,
      ...(endpoint.authMode === "google" ? GOOGLE_ENV : []),
      ...(endpoint.provider === "copilot" ? COPILOT_ENV : []),
    ])];

    // Every policy check runs before anything is written, so a refused run never leaves a credential or config file behind.
    const warnings: string[] = [];
    const childEnv = resolvedChildEnv(env, envAllowlist, { PYTHONDONTWRITEBYTECODE: "1" });
    const mcp = buildMcpServers(input, userConfig, warnings, env, childEnv);
    const freehandArgs = [
      "--provider", endpoint.provider,
      ...(endpoint.apiBase ? ["--api-base", endpoint.apiBase] : []),
      ...(endpoint.apiKeyEnv ? ["--api-key-env", endpoint.apiKeyEnv] : []),
      "--model", input.model.cli_model,
      ...(isExplicitEffort(nativeEffort) ? ["--effort", nativeEffort] : []),
      "-p", "-", "--json",
      ...extraArgs,
    ];
    if (launch === undefined) {
      return this.buildWindowsInvocation({ input, endpoint, env, freehandArgs, mcp, warnings, nativeEffort });
    }
    const skillsSource = await resolveSkillsSource(realHome, homedir());

    // Fail before any credential is touched: a host without the sandbox must not cost a token refresh.
    let sandboxBackend: FreehandNativeSandboxKind | undefined;
    if (input.mode === "readonly") {
      const sandboxProbe = await probeFreehandSandbox({
        binaryPath, env, platform,
        ...(this.options.preferSandboxBackend !== undefined ? { preferBackend: this.options.preferSandboxBackend } : {}),
        ...(this.options.sandboxExecPath !== undefined ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
        ...(this.options.seatbeltExecRunner !== undefined ? { seatbeltExecRunner: this.options.seatbeltExecRunner } : {}),
      });
      if (!sandboxProbe.available) throw sandboxUnavailable(sandboxProbe.reason ?? "Freehand readonly sandbox is unavailable.");
      if (sandboxProbe.backend !== "bwrap" && sandboxProbe.backend !== "landlock" && sandboxProbe.backend !== "seatbelt") {
        throw sandboxUnavailable("Freehand readonly sandbox probe did not report a usable native backend.");
      }
      sandboxBackend = sandboxProbe.backend;
    }
    const stdin = withInlineSystemContext(input.prompt, input.systemContext, input.mode === "readonly" ? READONLY_INSTRUCTION : undefined).text;

    // A macOS run keeps its scoped home in a private runtime directory outside the orchestrator state, which the profile
    // denies as a whole; every other run keeps it inside the job directory.
    const seatbeltRoot = sandboxBackend === "seatbelt" ? seatbeltRuntimeRoot() : undefined;
    const jobRuntimeDir = seatbeltRoot !== undefined ? join(seatbeltRoot, basename(input.jobDir)) : undefined;
    const jobFhHome = jobRuntimeDir !== undefined ? join(jobRuntimeDir, "fh-home") : join(input.jobDir, "fh-home");
    // The directory the runner (or a failed build) removes: the whole private runtime directory, or just the scoped home.
    const jobScratchDir = jobRuntimeDir ?? jobFhHome;
    // Nothing is removed inside the shared Seatbelt root until it is verified to be this user's own real directory.
    if (seatbeltRoot !== undefined) await ensureOwnedSeatbeltRoot(seatbeltRoot);
    // A leftover from an earlier build (or anything planted at this path) is replaced by a fresh private directory.
    await rm(jobScratchDir, { recursive: true, force: true });
    try {
      if (jobRuntimeDir !== undefined) await mkdir(jobRuntimeDir, { mode: PRIVATE_DIR_MODE });
      const job = await prepareJobFreehandHome({
        input, jobFhHome, endpoint, realHome, userConfig, mcpServers: mcp.servers, skillsSource, binaryPath, env, warnings,
      });
      let command: string;
      let args: string[];
      let homeOverrides: Record<string, string>;
      let extraTempDirs: string[] = [];
      if (input.mode === "readonly" && sandboxBackend !== undefined) {
        const sandbox = await buildFreehandReadonlyLaunch(sandboxBackend, {
          binaryPath,
          freehandArgs,
          cwd: input.cwd,
          jobFreehandHome: jobFhHome,
          realFreehandHome: realHome,
          env,
          runsDir: dirname(input.jobDir),
          ...(skillsSource !== undefined ? { skillsSourceDir: skillsSource } : {}),
          ...(seatbeltRoot !== undefined ? { privateRuntimeRoot: seatbeltRoot } : {}),
          ...(this.options.sandboxExecPath !== undefined ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
          // Seatbelt denies local TCP unless the configured endpoint itself is on the loopback interface.
          ...(isLoopbackApiBase(endpoint.apiBase) ? { allowLoopbackTcp: true } : {}),
        });
        command = sandbox.command;
        args = sandbox.args;
        homeOverrides = {
          FREEHAND_HOME: sandbox.sandboxFreehandHome, HOME: sandbox.sandboxHome, TMPDIR: sandbox.sandboxTmpDir, ...sandbox.extraEnv,
        };
        extraTempDirs = sandbox.extraTempDirs ?? [];
      } else {
        warnings.push(FREEHAND_UNSANDBOXED_WRITE_WARNING);
        command = launch.command;
        args = [...launch.prefixArgs, ...freehandArgs];
        homeOverrides = { FREEHAND_HOME: jobFhHome, HOME: join(jobFhHome, JOB_HOME_DIR_NAME) };
      }

      return {
        command,
        args,
        stdin,
        envOverrides: { ...job.creds.envOverrides, ...homeOverrides, PYTHONDONTWRITEBYTECODE: "1" },
        envAllowlist,
        secrets: [...new Set([...job.creds.secrets, ...mcp.secrets])],
        outputMode: "streaming",
        // The whole scoped home (credentials included) is removed recursively by the runner after the run.
        tempFiles: [],
        tempDirs: [jobScratchDir, ...extraTempDirs],
        sandboxLauncher: input.mode === "readonly",
        usesChatGptLease: job.creds.usesChatGptOAuth,
        warnings,
        nativeEffort,
      };
    } catch (error) {
      await rm(jobScratchDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * One Freehand run inside WSL2: the distribution's own Freehand, credentials and Linux sandbox do the work, and the host
   * only starts `wsl.exe` with a framed stdin payload. Every policy check already ran, so a refusal here writes nothing.
   */
  private async buildWindowsInvocation(opts: {
    input: BuildInvocationInput;
    endpoint: FreehandEndpointConfig;
    env: NodeJS.ProcessEnv;
    freehandArgs: string[];
    mcp: { servers: Record<string, unknown>; secrets: string[] };
    warnings: string[];
    nativeEffort: string;
  }): Promise<BuiltInvocation> {
    const { input, endpoint, env, freehandArgs, mcp, warnings, nativeEffort } = opts;
    const wsl = await probeWslFreehand({
      endpoint, env, platform: "win32",
      ...(this.options.wslExecRunner ? { execRunner: this.options.wslExecRunner } : {}),
    });
    if (!wsl.wslAvailable || !wsl.freehandInstalled || !wsl.versionSupported) {
      throw adapterError("HARNESS_UNAVAILABLE", wsl.diagnostic, false);
    }
    if (input.mode === "readonly" && !wsl.sandbox.available) throw sandboxUnavailable(wsl.sandbox.reason ?? wsl.diagnostic);
    if (wsl.distro === undefined || wsl.freehandPath === undefined) {
      throw adapterError("HARNESS_UNAVAILABLE", wsl.diagnostic, false);
    }
    const invocation = buildFreehandWslInvocation({
      distro: wsl.distro,
      ...(wsl.wslSandboxKind !== undefined ? { wslSandboxKind: wsl.wslSandboxKind } : {}),
      mode: input.mode,
      cwd: input.cwd,
      freehandPath: wsl.freehandPath,
      // The probe-verified paths: the same wsl.exe, Freehand home and bubblewrap the probe checked run the job.
      ...(wsl.sandbox.binaryPath !== undefined ? { wslBinary: wsl.sandbox.binaryPath } : {}),
      ...(wsl.freehandHome !== undefined ? { freehandHome: wsl.freehandHome } : {}),
      ...(wsl.wslBwrapPath !== undefined ? { wslBwrapPath: wsl.wslBwrapPath } : {}),
      freehandArgs,
      endpoint,
      mcpServers: mcp.servers,
      jobId: input.jobDir,
      prompt: withInlineSystemContext(input.prompt, input.systemContext, input.mode === "readonly" ? READONLY_INSTRUCTION : undefined).text,
      env,
      ...(input.expectedRunSec !== undefined ? { expectedRunSec: input.expectedRunSec } : {}),
      platform: "win32",
    });
    return {
      command: invocation.command,
      args: invocation.args,
      stdin: invocation.stdinPayload,
      // Never forward host WSLENV variables into WSL2; credentials are staged inside WSL ext4.
      envOverrides: { WSLENV: "" },
      secrets: mcp.secrets,
      outputMode: "streaming",
      tempFiles: [],
      tempDirs: [],
      sandboxLauncher: invocation.sandboxLauncher,
      usesChatGptLease: invocation.usesChatGptLease,
      warnings: [...warnings, ...invocation.warnings],
      nativeEffort,
    };
  }

  createStreamParser(options?: StreamParserOptions): AdapterStreamParser {
    return new FreehandStreamParser(options?.extraSecrets, options?.usesChatGptLease === true);
  }
}

// ---------------------------------------------------------------------------
// Stream parser
// ---------------------------------------------------------------------------

interface PendingTool {
  callId: string;
  target?: string;
  variant?: string;
}

export class FreehandStreamParser implements AdapterStreamParser {
  private readonly tracker: ProgressTracker;
  private readonly streamedText = new BoundedText();
  private readonly diagnostics = new BoundedMessages();
  private readonly actionEvents = new BoundedEventQueue<NormalizedActionEvent>();
  private readonly assistantTurns = new BoundedEventQueue<AssistantTurnEvent>();
  private readonly pendingTools = new Map<string, PendingTool[]>();
  private readonly schemaWarnings = new Set<string>();
  private structuredEvents = 0;
  private toolSeq = 0;
  private currentTurnTextLength = 0;
  private currentTurnHadToolCall = false;
  private resultStatus?: string;
  private resultSummary?: string;
  private usage?: UsageStats;

  /** `usesChatGptLease`: the run holds a per-job ChatGPT lease, so any failed token refresh means that lease expired. */
  constructor(private readonly extraSecrets: string[] = [], private readonly usesChatGptLease = false) {
    this.tracker = new ProgressTracker(extraSecrets);
  }

  private redact(text: string): string {
    return redactSecrets(text, this.extraSecrets);
  }

  pushLine(line: string): void {
    if (!line.trim()) return;
    const event = tryParseJson(line);
    if (!isObject(event) || typeof event.type !== "string") return;
    this.structuredEvents += 1;
    switch (event.type) {
      case "session":
        this.onSession(event);
        break;
      case "model_call":
        this.finishTurn();
        this.tracker.noteActivity();
        break;
      case "text": {
        const delta = asString(event.delta);
        if (delta) {
          this.streamedText.append(delta);
          this.tracker.appendText(delta);
          this.currentTurnTextLength += delta.length;
        }
        break;
      }
      case "reasoning":
        if (asString(event.delta)) this.tracker.noteActivity();
        break;
      case "tool_start":
        this.onToolStart(event);
        break;
      case "tool_end":
        this.onToolEnd(event);
        break;
      case "retry":
      case "transport_fallback":
      case "compaction_failed":
        // Diagnostics only: a retry loop is not progress, so none of these counts as activity.
        this.noteDiagnostic(event);
        break;
      case "compaction_start":
      case "compaction":
        this.tracker.noteActivity();
        break;
      case "result":
        this.onResult(event);
        break;
      default:
        break;
    }
  }

  private onSession(event: JsonObject): void {
    if (event.schema !== undefined && event.schema !== EVENT_SCHEMA_VERSION && this.schemaWarnings.size < MAX_SCHEMA_WARNINGS) {
      this.schemaWarnings.add(`${LABEL} reported event schema ${JSON.stringify(event.schema).slice(0, 32)}; this adapter understands schema ${EVENT_SCHEMA_VERSION}, so progress and results may be incomplete.`);
    }
    this.tracker.setSessionId(asString(event.id));
  }

  /** Closes the turn in progress (when it had text or a tool call) and starts a fresh one. */
  private finishTurn(): void {
    if (this.currentTurnTextLength > 0 || this.currentTurnHadToolCall) {
      this.assistantTurns.push({ textLength: this.currentTurnTextLength, hadToolCall: this.currentTurnHadToolCall });
      this.tracker.noteTurn();
    }
    this.currentTurnTextLength = 0;
    this.currentTurnHadToolCall = false;
  }

  private onToolStart(event: JsonObject): void {
    const name = asString(event.name) ?? DEFAULT_TOOL_NAME;
    const target = safeToolTarget(event.args, this.extraSecrets);
    const variant = safeToolVariant(event.args);
    const callId = `fh-${++this.toolSeq}`;
    const queue = this.pendingTools.get(name) ?? [];
    if (!this.pendingTools.has(name) && this.pendingTools.size >= MAX_PENDING_TOOL_NAMES) {
      this.pendingTools.delete(this.pendingTools.keys().next().value!);
    }
    queue.push({ callId, ...(target !== undefined ? { target } : {}), ...(variant !== undefined ? { variant } : {}) });
    if (queue.length > MAX_PENDING_TOOLS_PER_NAME) queue.shift();
    this.pendingTools.set(name, queue);
    this.currentTurnHadToolCall = true;
    this.tracker.recordToolStart(name, target, callId, variant);
  }

  private onToolEnd(event: JsonObject): void {
    const name = asString(event.name) ?? DEFAULT_TOOL_NAME;
    const queue = this.pendingTools.get(name);
    const entry = queue?.shift();
    if (queue !== undefined && queue.length === 0) this.pendingTools.delete(name);
    const result = asString(event.result) ?? "";
    const exitFooter = TOOL_EXIT_FOOTER.exec(result);
    const failed = exitFooter !== null
      ? Number(exitFooter[1]) !== 0
      : TOOL_KILLED_FAILURE.test(result) || TOOL_PRE_EXEC_FAILURE.test(result);
    // Without a matching start (a dropped or reordered line) the tracker still closes the latest open step of that tool.
    this.tracker.recordToolEnd(entry?.callId ?? name, !failed);
    const status = failed ? "error" : "ok";
    this.actionEvents.push({
      tool: name,
      ...(entry?.target !== undefined ? { target: entry.target } : {}),
      ...(entry?.variant !== undefined ? { variant: entry.variant } : {}),
      outcomeStatus: status,
      outcomeSignature: actionOutcomeSignature(status, result, (text) => this.redact(text)),
    });
  }

  private noteDiagnostic(event: JsonObject): void {
    const detail = asString(event.message) ?? asString(event.error) ?? asString(event.reason);
    const text = `${String(event.type)}${detail ? `: ${detail}` : ""}`;
    this.diagnostics.push(clipText(this.redact(text), MAX_DIAGNOSTIC_CHARS));
  }

  private onResult(event: JsonObject): void {
    this.resultStatus = asString(event.status);
    this.resultSummary = asString(event.summary);
    if (!isObject(event.usage)) return;
    const nonNegative = (value: unknown): number | undefined => {
      const number = asNumber(value);
      return number !== undefined && number >= 0 ? number : undefined;
    };
    const usage: UsageStats = {};
    const input = nonNegative(event.usage.input_tokens);
    const output = nonNegative(event.usage.output_tokens);
    const cached = nonNegative(event.usage.cached_tokens);
    const cost = nonNegative(event.usage.cost_usd);
    if (input !== undefined) usage.input_tokens = input;
    if (output !== undefined) usage.output_tokens = output;
    if (cached !== undefined) usage.cached_input_tokens = cached;
    if (cost !== undefined) usage.cost_usd = cost;
    if (Object.keys(usage).length > 0) this.usage = usage;
  }

  /**
   * Bulky tool output and commands are redacted and clipped so `stdout.log` stays small and secret-free; any line still
   * longer than {@link MAX_SANITIZED_LINE_CHARS} is redacted whole and then replaced by a bounded JSON stub.
   */
  sanitizeLogLine(line: string): string {
    const event = tryParseJson(line);
    let sanitized = line;
    if (isObject(event)) {
      const clip = (text: string): string => clipText(this.redact(text), MAX_LOG_FIELD_CHARS);
      if (event.type === "tool_end" && typeof event.result === "string" && event.result.length > MAX_LOG_FIELD_CHARS) {
        sanitized = JSON.stringify({ ...event, result: clip(event.result) });
      } else if (event.type === "tool_start" && isObject(event.args) && typeof event.args.command === "string" && event.args.command.length > MAX_LOG_FIELD_CHARS) {
        sanitized = JSON.stringify({ ...event, args: { ...event.args, command: clip(event.args.command) } });
      }
    }
    if (sanitized.length <= MAX_SANITIZED_LINE_CHARS) return sanitized;
    const type = isObject(event) && typeof event.type === "string" ? event.type.slice(0, 64) : undefined;
    return this.oversizedLineStub(this.redact(sanitized), type);
  }

  /** A JSON stub of an already redacted oversized line, whose escaped preview is shrunk until the stub fits the bound. */
  private oversizedLineStub(redacted: string, type: string | undefined): string {
    let previewChars = MAX_SANITIZED_LINE_CHARS / 2;
    for (;;) {
      const stub = JSON.stringify({
        ...(type !== undefined ? { type } : {}),
        truncated: true,
        original_chars: redacted.length,
        preview: redacted.slice(0, previewChars),
      });
      if (stub.length <= MAX_SANITIZED_LINE_CHARS || previewChars === 0) return stub;
      previewChars = Math.floor(previewChars / 2);
    }
  }

  drainActionEvents(): NormalizedActionEvent[] {
    return this.actionEvents.drain();
  }

  drainAssistantTurns(): AssistantTurnEvent[] {
    return this.assistantTurns.drain();
  }

  checkpoint(): ProgressCheckpoint {
    return this.tracker.snapshot();
  }

  progressEvents(): number {
    return this.tracker.events();
  }

  liveProgress(): LiveProgressStats {
    return this.tracker.liveStats();
  }

  finish(input: FinishParseInput): ParsedAdapterResult {
    this.finishTurn();
    const warnings = [...streamWarnings(input), ...this.schemaWarnings];
    const summary = this.resultSummary || this.streamedText.text();
    const usage = this.usage;
    const extra = { ...(usage ? { usage } : {}), warnings, summary };
    const finishedCleanly = this.resultStatus === "done" && exitedCleanly(input);
    if (finishedCleanly) {
      return { ok: true, summary: this.redact(summary), ...(usage ? { usage } : {}), ...(warnings.length ? { warnings } : {}) };
    }
    const secrets = input.extraSecrets ? [...input.extraSecrets] : undefined;
    const failure = (error: StructuredError): ParsedAdapterResult => ({
      ok: false, summary: redactSecrets(summary, secrets), error, ...(usage ? { usage } : {}), ...(warnings.length ? { warnings } : {}),
    });
    const evidence = `${input.stderrTail}\n${this.resultSummary ?? ""}`;
    const stderrDetail = tail(input.stderrTail.replace(/\s+/g, " ").trim(), 300);
    const errorContext = { stderrTail: input.stderrTail, ...(secrets ? { extraSecrets: secrets } : {}) };

    // The WSL2 supervisor names the class of its own failure (and exits 125); neither a credential nor a configuration problem
    // is a sandbox one.
    const failedExit = input.exitCode !== 0;
    if (failedExit && isWslAuthDiagnostic(input.stderrTail)) {
      const error = adapterError("AUTH_REQUIRED",
        `${LABEL} inside WSL2 has no usable credentials: ${stderrDetail}`, false, errorContext);
      error.failure_scope = "harness";
      return failure(error);
    }
    if (failedExit && isWslConfigDiagnostic(input.stderrTail)) {
      const error = adapterError("CONFIG_INVALID",
        `${LABEL} inside WSL2 refused the run configuration: ${stderrDetail}`, false, errorContext);
      error.failure_scope = "job";
      return failure(error);
    }
    const failedSandbox = failedSandboxLauncher(input.stderrTail, input.exitCode);
    if (failedSandbox !== undefined) {
      const error = adapterError("SANDBOX_UNAVAILABLE",
        `${LABEL} could not start its OS sandbox (${failedSandbox}): ${tail(input.stderrTail.replace(/\s+/g, " ").trim(), 300)}`, false,
        { stderrTail: input.stderrTail, ...(secrets ? { extraSecrets: secrets } : {}) });
      error.failure_scope = "harness";
      return failure(error);
    }
    // Lease expiry is only ever judged for a run that holds a ChatGPT lease: without one, a refresh failure or a connection
    // error (even to 127.0.0.1:9) is an ordinary provider failure, classified below.
    if (this.usesChatGptLease && (LEASE_UNREACHABLE_AUTH_BASE.test(evidence) || TOKEN_REFRESH_FAILED.test(evidence))) {
      const error = adapterError("AUTH_REQUIRED",
        "The ChatGPT credential lease of this job expired before the run finished (a worker cannot refresh it). Retry the job to get a fresh lease.", true,
        { stderrTail: input.stderrTail, ...(secrets ? { extraSecrets: secrets } : {}) });
      error.failure_scope = "job";
      return failure(error);
    }
    if (this.resultStatus === "stopped_usage_limit") {
      const error = adapterError("QUOTA_EXCEEDED",
        `${LABEL} stopped because the usage limit was reached${this.resultSummary ? `: ${tail(this.resultSummary, 300)}` : "."}`, true,
        { stderrTail: input.stderrTail, ...(secrets ? { extraSecrets: secrets } : {}) });
      error.failure_scope = "harness";
      return failure(error);
    }
    const reported = this.resultSummary || this.diagnostics.values().join("\n") || undefined;
    // Exit 2 is Freehand's usage/credentials exit; judged before the result status, which may be a generic "error".
    if (input.exitCode === 2) {
      const fallback = EXIT_2_AUTH_PATTERN.test(evidence) ? "AUTH_REQUIRED" : "CONFIG_INVALID";
      return classifiedFailure(LABEL, input, reported, fallback, extra);
    }
    // "error" and every other status except "done" (a "done" run that did not exit cleanly is judged by its exit below).
    if (this.resultStatus !== undefined && this.resultStatus !== "done") {
      return classifiedFailure(LABEL, input, reported, "NON_ZERO_EXIT", extra);
    }
    if (!exitedCleanly(input)) return classifiedFailure(LABEL, input, reported, "NON_ZERO_EXIT", extra);
    // Exit 0 without a `result` event: the stream was cut or Freehand changed its output.
    return degradedOrParseError(LABEL, input, this.streamedText.text(), this.structuredEvents === 0 ? "no JSON events" : "no result event", {
      allowStdoutErrorClassification: false,
    });
  }
}
