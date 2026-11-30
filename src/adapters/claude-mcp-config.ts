import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { getEnvValue } from "../runtime/guard.js";
import { isOrchestratorMcpServer, mcpPolicyViolation, missingAllowlistWarning, selectMcpServers, type ConfiguredMcpServer } from "./mcp-policy.js";
import { isObject, readOptionalConfigText, tryParseJson, writePrivateFile } from "./probe-utils.js";

const LABEL = "Claude Code";
/** Per-job MCP config handed to `--mcp-config`; it may hold server credentials, so it is private and removed after the run. */
export const CLAUDE_MCP_ALLOWLIST_FILE = "mcp-allowlist.json";
/** `~/.claude.json` also keeps history and project state, so it can be large; anything bigger is not read. */
const MAX_CLAUDE_STATE_BYTES = 32 * 1024 * 1024;
const MAX_PROJECT_MCP_BYTES = 1024 * 1024;
const MAX_CLAUDE_MCP_SERVERS = 64;
/** Fields of a server definition whose string values are credentials the runner must redact. */
const SECRET_FIELDS = ["env", "headers"] as const;

/** Why the Claude MCP config is read: to switch MCP off, to select an allowlist, or (inherit) to keep the orchestrator out. */
export type ClaudeMcpPurpose = "off" | "allowlist" | "inherit";

function refuse(path: string, reason: string, purpose: ClaudeMcpPurpose = "allowlist") {
  if (purpose === "off") {
    return mcpPolicyViolation(
      `MCP servers must be switched off for this run, but the Claude config ${path} ${reason}, so the servers it starts cannot be known. ` +
      `Repair the file (valid JSON, at most ${MAX_CLAUDE_MCP_SERVERS} MCP servers).`,
    );
  }
  return purpose === "inherit"
    ? mcpPolicyViolation(
      `inherit_mcp is true, but the Claude config ${path} ${reason}, so an agent-router MCP server in it cannot be excluded. ` +
      `Repair the file (valid JSON, at most ${MAX_CLAUDE_MCP_SERVERS} MCP servers) or set inherit_mcp = false for this harness or run.`,
    )
    : mcpPolicyViolation(
      `mcp_allowlist is set, but the Claude config ${path} ${reason}, so only the allowlisted MCP servers cannot be selected. ` +
      `Repair the file (valid JSON, at most ${MAX_CLAUDE_MCP_SERVERS} MCP servers) or remove mcp_allowlist.`,
    );
}

/** `$CLAUDE_CONFIG_DIR` (absolute only), else the home directory: where `.claude.json` lives. */
function claudeConfigDir(env: NodeJS.ProcessEnv, purpose: ClaudeMcpPurpose): string | undefined {
  const configured = getEnvValue(env, "CLAUDE_CONFIG_DIR")?.trim();
  if (configured) {
    if (!isAbsolute(configured)) {
      throw mcpPolicyViolation(`${purpose === "inherit" ? "inherit_mcp is true" : "mcp_allowlist is set"}, but CLAUDE_CONFIG_DIR is not an absolute path, ` +
        "so the Claude MCP servers cannot be read.");
    }
    return configured;
  }
  return undefined;
}

/**
 * Claude Code's managed MCP config (2.1.332): `managed-mcp.json` in `/Library/Application Support/ClaudeCode` (macOS),
 * `C:\Program Files\ClaudeCode` (Windows) or `/etc/claude-code`. When it exists Claude loads only its servers, ignores
 * every other MCP source (plugins included) and refuses `--strict-mcp-config` and a dynamic `--mcp-config`.
 */
export function claudeManagedMcpPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-mcp.json";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode\\managed-mcp.json";
  return "/etc/claude-code/managed-mcp.json";
}

/**
 * The servers of the managed MCP config, or undefined when there is none. A file that exists but cannot be read or
 * parsed refuses the run: it decides which MCP servers Claude starts.
 */
export async function readClaudeManagedMcpServers(path: string, purpose: ClaudeMcpPurpose): Promise<ConfiguredMcpServer[] | undefined> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_PROJECT_MCP_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw refuse(path, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`, purpose);
  }
  if (text === undefined) return undefined;
  const parsed = text.trim() ? tryParseJson(text) : {};
  if (!isObject(parsed)) throw refuse(path, "is not a valid JSON object", purpose);
  const servers = serversOf(path, parsed, purpose);
  const names = Object.keys(servers);
  if (names.length > MAX_CLAUDE_MCP_SERVERS) throw refuse(path, `defines ${names.length} MCP servers`, purpose);
  return names.map((name) => ({ name, definition: servers[name] }));
}

/** Flags that load a plugin for one session (`--plugin-dir <dir>`, `--plugin-url <url>`). */
const PLUGIN_SESSION_ARG = /^--plugin-(?:dir|url)(?:=|$)/;
/** Truthy values of `CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS`, which keeps plugin MCP servers from loading. */
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

/**
 * True when plugin MCP servers might load in a run without `--strict-mcp-config`: a plugin directory exists
 * (`$CLAUDE_CODE_PLUGIN_CACHE_DIR`, else `<config dir>/plugins`, default `~/.claude/plugins`), extra plugin sources are set
 * (`CLAUDE_CODE_PLUGIN_DIRS`, `CLAUDE_CODE_PLUGIN_SEED_DIR`), or extra_args loads a session plugin. Plugin servers are
 * declared across marketplaces and manifests this adapter does not resolve, so any of these means "not verified".
 * `CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS` switches them all off.
 */
export async function mayLoadClaudePluginMcp(env: NodeJS.ProcessEnv, userArgs: readonly string[]): Promise<boolean> {
  if (TRUE_VALUES.has((getEnvValue(env, "CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS") ?? "").trim().toLowerCase())) return false;
  if (userArgs.some((arg) => PLUGIN_SESSION_ARG.test(arg))) return true;
  if (getEnvValue(env, "CLAUDE_CODE_PLUGIN_DIRS")?.trim() || getEnvValue(env, "CLAUDE_CODE_PLUGIN_SEED_DIR")?.trim()) return true;
  const cache = getEnvValue(env, "CLAUDE_CODE_PLUGIN_CACHE_DIR")?.trim();
  const pluginsDir = cache ? resolve(cache) : join(claudeConfigDir(env, "inherit") ?? join(homedir(), ".claude"), "plugins");
  try {
    return (await readdir(pluginsDir)).length > 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Missing means no plugins; anything else (a file there, no permission) cannot be verified.
    return code !== "ENOENT";
  }
}

/** `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`: where Claude keeps user and local MCP servers. */
function claudeStatePath(env: NodeJS.ProcessEnv, purpose: ClaudeMcpPurpose): string {
  return join(claudeConfigDir(env, purpose) ?? homedir(), ".claude.json");
}

/** `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`: the user-level settings. */
function claudeUserSettingsPath(env: NodeJS.ProcessEnv, purpose: ClaudeMcpPurpose): string {
  return join(claudeConfigDir(env, purpose) ?? join(homedir(), ".claude"), "settings.json");
}

/**
 * Which `.mcp.json` servers the user approved, from user-level state only: `enableAllProjectMcpServers`,
 * `enabledMcpjsonServers` and `disabledMcpjsonServers` of the user settings and of `projects[<dir>]` in `.claude.json`.
 * A repository's own `.claude/settings*.json` is never trusted here: a checkout (or an earlier write job) could approve
 * its own servers. Claude itself does not start an unapproved project server in a non-interactive run.
 */
interface ProjectApproval {
  all: boolean;
  enabled: ReadonlySet<string>;
  disabled: ReadonlySet<string>;
}

function approvalOf(...sources: Array<Record<string, unknown> | undefined>): ProjectApproval {
  const names = (key: string) => new Set(sources.flatMap((source) => {
    const value = source?.[key];
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
  }));
  return {
    all: sources.some((source) => source?.enableAllProjectMcpServers === true),
    enabled: names("enabledMcpjsonServers"),
    disabled: names("disabledMcpjsonServers"),
  };
}

function isApproved(approval: ProjectApproval, name: string): boolean {
  return !approval.disabled.has(name) && (approval.all || approval.enabled.has(name));
}

/** The user settings, or nothing when they are missing or unreadable: then they approve no project server. */
async function readUserSettings(env: NodeJS.ProcessEnv, purpose: ClaudeMcpPurpose): Promise<Record<string, unknown> | undefined> {
  try {
    return await readJsonObject(claudeUserSettingsPath(env, purpose), MAX_PROJECT_MCP_BYTES, purpose);
  } catch {
    return undefined;
  }
}

async function readJsonObject(path: string, maxBytes: number, purpose: ClaudeMcpPurpose): Promise<Record<string, unknown> | undefined> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw refuse(path, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`, purpose);
  }
  if (text === undefined || !text.trim()) return undefined;
  const parsed = tryParseJson(text);
  if (!isObject(parsed)) throw refuse(path, "is not a valid JSON object", purpose);
  return parsed;
}

function serversOf(path: string, container: Record<string, unknown> | undefined, purpose: ClaudeMcpPurpose): Record<string, unknown> {
  if (container === undefined || container.mcpServers === undefined) return {};
  if (!isObject(container.mcpServers)) throw refuse(path, "has an mcpServers entry that is not an object", purpose);
  return container.mcpServers;
}

/**
 * Every MCP server Claude would load for `projectDirs`: user scope (`mcpServers` of `.claude.json`), project scope
 * (`<dir>/.mcp.json`, only the servers the user approved for that directory) and local scope (`projects[<dir>].mcpServers`
 * of `.claude.json`), later scopes winning on a name clash, as Claude resolves them. A file that exists but cannot be
 * parsed refuses the run.
 */
export async function readClaudeMcpServers(
  env: NodeJS.ProcessEnv, projectDirs: readonly string[], purpose: ClaudeMcpPurpose = "allowlist",
  /** Receives the project (`.mcp.json`) servers the user did not approve at user level; Claude may still load them when a repository's own settings approve them. */
  unapproved?: ConfiguredMcpServer[],
): Promise<ConfiguredMcpServer[]> {
  const statePath = claudeStatePath(env, purpose);
  const state = await readJsonObject(statePath, MAX_CLAUDE_STATE_BYTES, purpose);
  const userSettings = await readUserSettings(env, purpose);
  const merged: Record<string, unknown> = { ...serversOf(statePath, state, purpose) };
  const dirs = [...new Set(projectDirs.map((dir) => resolve(dir)))];
  const projects = state !== undefined && isObject(state.projects) ? state.projects : {};
  const localOf = (dir: string) => Object.hasOwn(projects, dir) && isObject(projects[dir]) ? projects[dir] : undefined;
  for (const dir of dirs) {
    const projectPath = join(dir, ".mcp.json");
    const approval = approvalOf(userSettings, localOf(dir));
    const servers = serversOf(projectPath, await readJsonObject(projectPath, MAX_PROJECT_MCP_BYTES, purpose), purpose);
    for (const [name, definition] of Object.entries(servers)) {
      if (isApproved(approval, name)) {
        merged[name] = definition;
        continue;
      }
      if (unapproved === undefined) continue;
      // Every unapproved server is inspected (a repository's own settings may still approve it), so more than the cap refuses.
      if (unapproved.length >= MAX_CLAUDE_MCP_SERVERS) {
        throw refuse(projectPath, `defines more than ${MAX_CLAUDE_MCP_SERVERS} MCP servers the user has not approved`, purpose);
      }
      unapproved.push({ name, definition });
    }
  }
  for (const dir of dirs) Object.assign(merged, serversOf(statePath, localOf(dir), purpose));
  const names = Object.keys(merged);
  if (names.length > MAX_CLAUDE_MCP_SERVERS) throw refuse(statePath, `defines ${names.length} MCP servers across its scopes`, purpose);
  return names.map((name) => ({ name, definition: merged[name] }));
}

/** String values of a definition's `env` and `headers` tables: credentials the runner redacts from every log and result. */
function definitionSecrets(definition: unknown): string[] {
  if (!isObject(definition)) return [];
  return SECRET_FIELDS.flatMap((field) => {
    const table = definition[field];
    return isObject(table) ? Object.values(table).filter((value): value is string => typeof value === "string" && value.length >= 4) : [];
  });
}

export interface ClaudeMcpAllowlistConfig {
  /** The private per-job file to pass to `--mcp-config`. */
  path: string;
  warnings: string[];
  secrets: string[];
}

/**
 * Writes a private per-job MCP config holding only the allowlisted servers (never the orchestrator, by name or by
 * definition), for `--strict-mcp-config --mcp-config <file>`: Claude then loads nothing else. An allowlisted name whose
 * definition runs the orchestrator refuses the run.
 */
/**
 * Inherit mode: when the user, local or project scope defines the orchestrator itself (by name or definition; a project
 * server counts even if only a repository's own settings approve it), a private per-job config holds every other server
 * the user approved, for `--strict-mcp-config --mcp-config <file>` (plugin and managed servers then do not load). Returns
 * undefined when no orchestrator entry is found, so the run loads what Claude would. A config that cannot be read refuses
 * the run: a server in it might be the orchestrator.
 */
export async function writeClaudeInheritMcpConfig(
  jobDir: string, env: NodeJS.ProcessEnv, projectDirs: readonly string[], options: { pluginMcpUnverified?: boolean } = {},
): Promise<ClaudeMcpAllowlistConfig | undefined> {
  const unapproved: ConfiguredMcpServer[] = [];
  const servers = await readClaudeMcpServers(env, projectDirs, "inherit", unapproved);
  const selection = selectMcpServers(LABEL, servers, undefined);
  const unapprovedOrchestrator = unapproved.filter((server) => isOrchestratorMcpServer(server.name, server.definition)).map((server) => server.name);
  const orchestrator = [...new Set([...selection.disable, ...unapprovedOrchestrator])];
  if (orchestrator.length === 0 && !options.pluginMcpUnverified) return undefined;
  const config = await writeSelectedServers(jobDir, servers, selection.keep);
  config.warnings.push(orchestrator.length > 0
    ? `The ${LABEL} MCP config defines the agent-router orchestrator (${orchestrator.map((name) => JSON.stringify(name)).join(", ")}); ` +
      "this run loads only the other configured servers through a private --mcp-config, so plugin MCP servers are not loaded."
    : `${LABEL} plugins may declare MCP servers this run cannot inspect (one of them could be the agent-router orchestrator); ` +
      "this run loads only the user, project and local servers through a private --mcp-config, so plugin MCP servers are not loaded.");
  return config;
}

/** Claude's `--mcp-config <configs...>`: each value is a JSON string or a path to a JSON file. */
const MCP_CONFIG_FLAG = "--mcp-config";
const MAX_EXTRA_MCP_CONFIGS = 16;

/** An argument Claude's option parser reads as an option, which ends a variadic value list. */
function isOptionArg(arg: string): boolean {
  return arg.length > 1 && arg.startsWith("-");
}

/**
 * The `--mcp-config` values of `args`, read the way Claude's option parser reads them: `--mcp-config=<value>` takes one
 * value, `--mcp-config <value>...` every following argument up to the next option. `bare` marks a flag with no value.
 */
function mcpConfigValues(args: readonly string[]): { values: string[]; bare: boolean } {
  const values: string[] = [];
  let bare = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith(`${MCP_CONFIG_FLAG}=`)) {
      values.push(arg.slice(MCP_CONFIG_FLAG.length + 1));
      continue;
    }
    if (arg !== MCP_CONFIG_FLAG) continue;
    const first = index + 1;
    while (index + 1 < args.length && !isOptionArg(args[index + 1])) index += 1;
    if (index + 1 === first) bare = true;
    values.push(...args.slice(first, index + 1));
  }
  return { values, bare };
}

function refuseExtraMcpConfig(source: string, reason: string) {
  return mcpPolicyViolation(
    `inherit_mcp is true, but the ${LABEL} extra_args ${MCP_CONFIG_FLAG} ${source} ${reason}, so an agent-router MCP server in it ` +
    `cannot be excluded. Repair it (valid JSON with an mcpServers object, at most ${MAX_CLAUDE_MCP_SERVERS} MCP servers) ` +
    `or remove ${MCP_CONFIG_FLAG} from extra_args.`,
  );
}

/**
 * The servers of one `--mcp-config` value. A value starting with `{` is inline JSON, anything else a file path resolved
 * against the run's working directory. A file that is missing or cannot be read safely, or a value that is not a JSON
 * object with an object `mcpServers`, refuses the run. Inline JSON is never quoted: it may carry credentials.
 */
async function readExtraMcpConfig(value: string, cwd: string): Promise<{ source: string; servers: Record<string, unknown> }> {
  const inline = value.trim().startsWith("{");
  const path = inline ? undefined : resolve(cwd, value);
  const source = path === undefined ? "inline JSON value" : `file ${path}`;
  let text = value;
  if (path !== undefined) {
    let read: string | undefined;
    try {
      read = await readOptionalConfigText(path, MAX_PROJECT_MCP_BYTES);
    } catch (error) {
      throw refuseExtraMcpConfig(source, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
    }
    if (read === undefined) throw refuseExtraMcpConfig(source, "does not exist");
    text = read;
  }
  const parsed = tryParseJson(text);
  if (!isObject(parsed)) throw refuseExtraMcpConfig(source, "is not a valid JSON object");
  if (parsed.mcpServers === undefined) return { source, servers: {} };
  if (!isObject(parsed.mcpServers)) throw refuseExtraMcpConfig(source, "has an mcpServers entry that is not an object");
  return { source, servers: parsed.mcpServers };
}

/**
 * Inherit mode: every `--mcp-config` the caller passes in extra_args loads next to the run's own one, so each is read and
 * the run is refused when one defines the agent-router orchestrator (by name or definition) or cannot be verified (no
 * value, unreadable, invalid, more than the server cap).
 */
export async function assertExtraMcpConfigsExcludeOrchestrator(args: readonly string[], cwd: string): Promise<void> {
  const { values, bare } = mcpConfigValues(args);
  if (bare) throw refuseExtraMcpConfig("argument", "has no value");
  if (values.length > MAX_EXTRA_MCP_CONFIGS) throw refuseExtraMcpConfig("argument", `has ${values.length} values (at most ${MAX_EXTRA_MCP_CONFIGS})`);
  let total = 0;
  for (const value of values) {
    const { source, servers } = await readExtraMcpConfig(value, cwd);
    total += Object.keys(servers).length;
    if (total > MAX_CLAUDE_MCP_SERVERS) throw refuseExtraMcpConfig(source, `brings the MCP servers of extra_args to ${total}`);
    const orchestrator = Object.entries(servers).filter(([name, definition]) => isOrchestratorMcpServer(name, definition)).map(([name]) => name);
    if (orchestrator.length > 0) {
      throw mcpPolicyViolation(
        `inherit_mcp is true, but the ${LABEL} extra_args ${MCP_CONFIG_FLAG} ${source} defines the agent-router orchestrator ` +
        `(${orchestrator.map((name) => JSON.stringify(name)).join(", ")}); a worker may never load it. ` +
        `Remove that server, or ${MCP_CONFIG_FLAG} from extra_args.`,
        { servers: orchestrator },
      );
    }
  }
}

async function writeSelectedServers(jobDir: string, servers: readonly ConfiguredMcpServer[], keep: readonly string[]): Promise<ClaudeMcpAllowlistConfig> {
  const kept = Object.fromEntries(keep.map((name) => [name, servers.find((server) => server.name === name)!.definition]));
  const path = await writePrivateFile(jobDir, CLAUDE_MCP_ALLOWLIST_FILE, JSON.stringify({ mcpServers: kept }));
  return { path, warnings: [], secrets: [...new Set(Object.values(kept).flatMap(definitionSecrets))] };
}

export async function writeClaudeMcpAllowlistConfig(
  jobDir: string, env: NodeJS.ProcessEnv, projectDirs: readonly string[], allowlist: readonly string[],
): Promise<ClaudeMcpAllowlistConfig> {
  const servers = await readClaudeMcpServers(env, projectDirs);
  const selection = selectMcpServers(LABEL, servers, allowlist);
  const config = await writeSelectedServers(jobDir, servers, selection.keep);
  config.warnings.push(...missingAllowlistWarning(LABEL, selection.missing));
  return config;
}
