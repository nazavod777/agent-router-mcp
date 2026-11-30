import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { HarnessConfig } from "../config/schema.js";
import { DRIVER_METADATA } from "../drivers.js";
import { getEnvValue } from "../runtime/guard.js";
import { nodeToValue, parseJsonc } from "../cli/jsonc-edit.js";
import type { EcosystemEnvelope, ExecutionEnvelope, RunMode, UsageStats } from "../types.js";
import {
  assertNoSelectiveMcpAllowlist, isOrchestratorMcpServerName, isUninspectedDefinitionKey, mcpPolicyViolation, mcpRunPolicy, missingAllowlistWarning, noMcpServerSentinel,
  selectMcpServers, type ConfiguredMcpServer, type McpConfigPurpose,
} from "./mcp-policy.js";
import { assertSandboxExtraArgs, createJsonResultParser, extractClaudeLikeResult, extractContentText, isNonResultEvent, withInlineSystemContext } from "./parsers.js";
import { adapterError, asNumber, asString, compactUsage, healthNow, isObject, probeBinaryAndVersion, readOptionalConfigText, requireLaunch, tryParseJson } from "./probe-utils.js";
import type { AdapterStreamParser, BuildInvocationInput, BuiltInvocation, CliAdapter } from "./types.js";

const AUTH_ENV = {
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA"],
  qwen: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY", "QWEN_API_KEY"],
};
const MAX_SETTINGS_BYTES = 1024 * 1024;
/** Env switches whose value says "off" (`GOOGLE_GENAI_USE_VERTEXAI=false`) do not configure anything. */
const OFF_VALUES = new Set(["false", "0", "no", "off"]);

/** A key counts only with a real value: an empty or blank string (or an "off" switch) is not a credential. */
function hasAuthEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const value = getEnvValue(env, key)?.trim();
  if (!value) return false;
  return !(key.startsWith("GOOGLE_GENAI_USE_") && OFF_VALUES.has(value.toLowerCase()));
}

/** `$GEMINI_CLI_HOME` (a relative home is resolved against `cwd`), else the home directory: where `.gemini/` lives. */
function geminiHome(env: NodeJS.ProcessEnv, cwd: string): string {
  const configured = getEnvValue(env, "GEMINI_CLI_HOME")?.trim();
  return configured ? (isAbsolute(configured) ? configured : resolve(cwd, configured)) : homedir();
}

/** `$GEMINI_CLI_HOME/.gemini/settings.json`, else `~/.gemini/settings.json`. */
function geminiSettingsPath(env: NodeJS.ProcessEnv, cwd: string): string {
  return join(geminiHome(env, cwd), ".gemini", "settings.json");
}

/**
 * The system settings file (Gemini CLI 0.55.1 `getSystemSettingsPath`): `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, else
 * `/Library/Application Support/GeminiCli/settings.json` (macOS), `C:\ProgramData\gemini-cli\settings.json` (Windows) or
 * `/etc/gemini-cli/settings.json`. It is merged last, so it wins over every other layer. Gemini opens a relative path from
 * its own working directory, which is the worker's `cwd`, never this process's.
 */
function geminiSystemSettingsPath(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform): string {
  const configured = getEnvValue(env, "GEMINI_CLI_SYSTEM_SETTINGS_PATH")?.trim();
  if (configured) return resolve(cwd, configured);
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}

/**
 * The system defaults file: `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` (a relative path resolved against the worker's `cwd`), else
 * `system-defaults.json` next to the system settings.
 */
function geminiSystemDefaultsPath(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform): string {
  const configured = getEnvValue(env, "GEMINI_CLI_SYSTEM_DEFAULTS_PATH")?.trim();
  return configured ? resolve(cwd, configured) : join(dirname(geminiSystemSettingsPath(env, cwd, platform)), "system-defaults.json");
}

/** Gemini settings files can be large only by mistake; anything bigger is not read for MCP selection. */
const MAX_MCP_SETTINGS_BYTES = 1024 * 1024;

function refuseGeminiSettings(path: string, reason: string, purpose: McpConfigPurpose) {
  if (purpose === "off") {
    return mcpPolicyViolation(
      `This run must load no MCP server (readonly, inherit_mcp = false or an empty mcp_allowlist), but the Gemini settings file ${path} ` +
      `${reason}, so the MCP server names it defines cannot be verified. Repair the file (valid JSON or JSONC).`,
    );
  }
  return purpose === "inherit"
    ? mcpPolicyViolation(
      `inherit_mcp is true, but the Gemini settings file ${path} ${reason}, so an agent-router MCP server in it cannot be excluded. ` +
      "Repair the file (valid JSON or JSONC) or set inherit_mcp = false for this harness or run.",
    )
    : mcpPolicyViolation(
      `mcp_allowlist is set, but the Gemini settings file ${path} ${reason}, so the allowlisted MCP servers cannot be checked. ` +
      "Repair the file (valid JSON or JSONC) or remove mcp_allowlist.",
    );
}

const MAX_GEMINI_EXTENSIONS = 64;
const MAX_GEMINI_MCP_SERVERS = 64;
const EXTENSION_MANIFEST = "gemini-extension.json";
/** A linked extension (`gemini extensions link`) keeps only this record; its manifest lives in the linked `source` folder. */
const EXTENSION_INSTALL_RECORD = ".gemini-extension-install.json";

/** One JSON(C) object file: undefined when missing or blank; anything that exists but cannot be inspected refuses the run. */
async function readGeminiJsonObject(path: string, refuse: (path: string, reason: string) => never): Promise<Record<string, unknown> | undefined> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_MCP_SETTINGS_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    refuse(path, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined || !text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = nodeToValue(parseJsonc(text));
  } catch {
    refuse(path, "is not valid JSON or JSONC");
  }
  if (!isObject(parsed)) refuse(path, "is not a JSON object");
  return parsed as Record<string, unknown>;
}

function mcpServersOf(path: string, document: Record<string, unknown> | undefined, refuse: (path: string, reason: string) => never): Record<string, unknown> {
  if (document === undefined || document.mcpServers === undefined) return {};
  if (!isObject(document.mcpServers)) refuse(path, "has an mcpServers entry that is not an object");
  return document.mcpServers as Record<string, unknown>;
}

/** Gemini CLI's `$VAR` / `${VAR}` reference in a settings string (0.55.1 `resolveEnvVarsInString`). */
const ENV_REFERENCE = /\$(?:(\w+)|\{([^}]+)\})/g;
/** An extension manifest's own placeholders (`${extensionPath}`, `${workspacePath}`, `${/}`, `${pathSeparator}`). */
const EXTENSION_PLACEHOLDER = /\$\{(extensionPath|workspacePath|\/|pathSeparator)\}/g;
const MAX_SUBSTITUTION_DEPTH = 6;

/**
 * A server definition as Gemini runs it: extension placeholders filled (`placeholders`), then every `$VAR` / `${VAR}` replaced
 * from the worker environment, so an alias such as `"command": "${ROUTER_BIN}"` is inspected by what it really starts.
 * A reference to a variable the worker environment does not define refuses the run: Gemini may still fill it from a `.env`
 * file it loads itself. Fields that only carry environment or headers are left untouched (they are never inspected).
 */
function substituteDefinition(
  value: unknown, env: NodeJS.ProcessEnv, placeholders: Readonly<Record<string, string>>, unresolved: (reference: string) => never, depth = 0,
): unknown {
  if (depth > MAX_SUBSTITUTION_DEPTH) return value;
  if (typeof value === "string") {
    const filled = value.replace(EXTENSION_PLACEHOLDER, (match, key: string) => placeholders[key] ?? match);
    return filled.replace(ENV_REFERENCE, (match, bare: string | undefined, braced: string | undefined) => {
      const resolved = getEnvValue(env, bare ?? braced!);
      return resolved ?? unresolved(match);
    });
  }
  if (Array.isArray(value)) return value.map((item) => substituteDefinition(item, env, placeholders, unresolved, depth + 1));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
      isUninspectedDefinitionKey(key) ? child : substituteDefinition(child, env, placeholders, unresolved, depth + 1)]));
  }
  return value;
}

/** Every server of one layer with its definition substituted (see `substituteDefinition`). */
function substituteServers(
  path: string, servers: Record<string, unknown>, env: NodeJS.ProcessEnv, placeholders: Readonly<Record<string, string>>,
  refuse: (path: string, reason: string) => never,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).map(([name, definition]) => [name, substituteDefinition(definition, env, placeholders,
    (reference) => refuse(path, `defines the MCP server ${JSON.stringify(name)} with ${reference}, which the worker environment does not ` +
      "define (Gemini could fill it from a .env file), so what that server runs cannot be verified"))]));
}

/**
 * The `source` folder of a linked extension (`gemini extensions link`), whose manifest Gemini CLI 0.55.1 loads instead of
 * any manifest in the extension's own folder (`loadInstallMetadata`: `type: "link"` makes `source` the effective path).
 * Undefined for an extension that is not linked (no record, or another install type). A record that exists but cannot be
 * read, is not strict JSON (Gemini reads it with `JSON.parse`) or names no absolute source refuses the run: whether the
 * extension is linked, and so which manifest loads, cannot be verified.
 */
async function linkedExtensionSource(recordPath: string, refuse: (path: string, reason: string) => never): Promise<string | undefined> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(recordPath, MAX_MCP_SETTINGS_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    refuse(recordPath, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined || !text.trim()) return undefined;
  const record = tryParseJson(text);
  if (!isObject(record)) refuse(recordPath, "is not a JSON object");
  const { type, source } = record as Record<string, unknown>;
  if (type !== "link") return undefined;
  if (typeof source !== "string" || !isAbsolute(source)) refuse(recordPath, "does not name an absolute source folder for the linked extension");
  return source as string;
}

/**
 * A symlinked extension folder loads whatever its target holds, so it is read through the link. A dangling link, or one to
 * a file, is skipped as Gemini skips it; a target that exists but cannot be inspected refuses the run.
 */
async function isExtensionFolder(extensionDir: string, refuse: (path: string, reason: string) => never): Promise<boolean> {
  try {
    return (await stat(extensionDir)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    refuse(extensionDir, `is a link whose target could not be inspected (${error instanceof Error ? error.message : "unknown error"})`);
  }
}

/**
 * The MCP servers of every installed extension (`<home>/.gemini/extensions/<name>/gemini-extension.json`, or for a linked
 * extension the manifest of its `source`, which wins over a local copy), whether enabled or not: an extension switched on
 * later, or by `-e`, loads them. A linked extension whose source manifest is missing or cannot be read refuses the run.
 */
async function readExtensionMcpServers(
  env: NodeJS.ProcessEnv, cwd: string, refuse: (path: string, reason: string) => never, substitute: boolean,
): Promise<Array<Record<string, unknown>>> {
  const dir = join(geminiHome(env, cwd), ".gemini", "extensions");
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    refuse(dir, `could not be listed (${error instanceof Error ? error.message : "unknown error"})`);
  }
  const extensions = entries!.filter((entry) => entry.isDirectory() || entry.isSymbolicLink());
  if (extensions.length > MAX_GEMINI_EXTENSIONS) refuse(dir, `holds ${extensions.length} extensions; at most ${MAX_GEMINI_EXTENSIONS} can be inspected`);
  const found: Array<Record<string, unknown>> = [];
  for (const entry of extensions) {
    const extensionDir = join(dir, entry.name);
    if (entry.isSymbolicLink() && !(await isExtensionFolder(extensionDir, refuse))) continue;
    const source = await linkedExtensionSource(join(extensionDir, EXTENSION_INSTALL_RECORD), refuse);
    const manifestPath = join(source ?? extensionDir, EXTENSION_MANIFEST);
    const manifest = await readGeminiJsonObject(manifestPath, refuse);
    if (source !== undefined && manifest === undefined) {
      refuse(manifestPath, `is missing or empty, so the MCP servers of the linked extension ${JSON.stringify(entry.name)} cannot be verified`);
    }
    const servers = mcpServersOf(manifestPath, manifest, refuse);
    const placeholders = { extensionPath: source ?? extensionDir, workspacePath: resolve(cwd), "/": sep, pathSeparator: sep };
    // Gemini CLI 0.55.1 resolves extension variables using extension-scoped settings/keychain/.env with higher precedence
    // than the worker environment; passing an empty env refuses any non-placeholder `$VAR`/`${VAR}` whose effective value
    // cannot be established from the static manifest alone.
    found.push(substitute ? substituteServers(manifestPath, servers, {}, placeholders, refuse) : servers);
  }
  return found;
}

/**
 * The MCP servers Gemini CLI composes (0.55.1): the settings layers system defaults, user (`~/.gemini/settings.json`),
 * workspace (`<cwd>/.gemini/settings.json`, read even when Gemini would skip it as untrusted) and system settings, merged
 * by server name with the later layer replacing the whole entry, plus the servers of every installed extension. Each
 * server's definition lists every layer's and extension's definition of that name, effective one first, so no layer can
 * hide an orchestrator alias behind another (an extension's fields can still fill in a settings entry). A layer that exists
 * but cannot be read, listed or parsed refuses the run, as do more than `MAX_GEMINI_MCP_SERVERS` servers. Except with MCP
 * off, definitions are returned after Gemini's `$VAR` substitution (see `substituteDefinition`).
 */
export async function readGeminiMcpServers(
  env: NodeJS.ProcessEnv, cwd: string, purpose: McpConfigPurpose = "allowlist", platform: NodeJS.Platform = process.platform,
): Promise<ConfiguredMcpServer[]> {
  const refuse = (path: string, reason: string): never => { throw refuseGeminiSettings(path, reason, purpose); };
  const layers = [
    geminiSystemDefaultsPath(env, cwd, platform),
    geminiSettingsPath(env, cwd),
    join(resolve(cwd), ".gemini", "settings.json"),
    geminiSystemSettingsPath(env, cwd, platform),
  ];
  // Definitions only matter when servers may load (inherit, allowlist); a run with MCP off needs the names alone.
  const substitute = purpose !== "off";
  const settings: Array<Record<string, unknown>> = [];
  for (const path of [...new Set(layers)]) {
    const servers = mcpServersOf(path, await readGeminiJsonObject(path, refuse), refuse);
    settings.push(substitute ? substituteServers(path, servers, env, {}, refuse) : servers);
  }
  const extensions = await readExtensionMcpServers(env, cwd, refuse, substitute);
  const definitions = new Map<string, unknown[]>();
  // Effective order: the latest settings layer first, then earlier layers, then extensions.
  for (const servers of [...settings.reverse(), ...extensions]) {
    for (const [name, definition] of Object.entries(servers)) definitions.set(name, [...definitions.get(name) ?? [], definition]);
  }
  if (definitions.size > MAX_GEMINI_MCP_SERVERS) refuse(layers[layers.length - 1], `and the other layers define ${definitions.size} MCP servers`);
  return [...definitions].map(([name, each]) => ({ name, definition: each.length === 1 ? each[0] : each }));
}

/**
 * `--allowed-mcp-server-names` values for an allowlisted Gemini run: the allowlisted names, minus the orchestrator. The
 * flag takes one comma-separated value (verified against Gemini CLI 0.55.1: `nargs: 1`, comma-coerced), so a name with a
 * comma cannot be expressed and refuses the run, as does an allowlisted name whose definition runs the orchestrator.
 */
async function geminiAllowedMcpServers(input: BuildInvocationInput, names: readonly string[], warnings: string[]): Promise<string> {
  const withComma = names.find((name) => name.includes(","));
  if (withComma !== undefined) {
    throw mcpPolicyViolation(`mcp_allowlist names ${JSON.stringify(withComma)}, but Gemini CLI cannot allow an MCP server whose name contains a comma.`);
  }
  const servers = await readGeminiMcpServers(input.env ?? process.env, input.cwd);
  const selection = selectMcpServers(DRIVER_METADATA.gemini.label, servers, names);
  warnings.push(...missingAllowlistWarning(DRIVER_METADATA.gemini.label, selection.missing));
  // Only servers whose definition was inspected (settings layers and installed extensions) are passed: a name none of
  // them defines could be the orchestrator under another name. An empty list would mean "every server", hence a per-run sentinel name
  // that no inspected server carries.
  const allowed = selection.keep.filter((name) => !isOrchestratorMcpServerName(name));
  return allowed.length > 0 ? allowed.join(",") : noMcpServerSentinel(servers.map((server) => server.name));
}

/** Gemini's allowlist flag in both spellings its parser accepts (kebab and camel case), bare or `=` form. */
const MCP_SERVER_NAMES_ARG = /^--(?:allowed-mcp-server-names|allowedMcpServerNames)(?:=|$)/;

/**
 * Inherit mode: when a settings layer or an extension defines the orchestrator itself (by name or definition), the run
 * allows only the other inspected servers; otherwise nothing is narrowed. Settings that cannot
 * be read refuse the run: a server in them might be the orchestrator.
 */
async function geminiInheritedMcpServers(input: BuildInvocationInput, extra: readonly string[], warnings: string[]): Promise<string | undefined> {
  const label = DRIVER_METADATA.gemini.label;
  const servers = await readGeminiMcpServers(input.env ?? process.env, input.cwd, "inherit");
  const selection = selectMcpServers(label, servers, undefined);
  if (selection.disable.length === 0) return undefined;
  if (extra.some((arg) => MCP_SERVER_NAMES_ARG.test(arg))) {
    throw mcpPolicyViolation(
      `${label} settings define the agent-router orchestrator as an MCP server, and extra_args passes --allowed-mcp-server-names, ` +
      "which would add to the list that keeps it off. Remove the flag from extra_args.",
    );
  }
  const expressible = selection.keep.filter((name) => !name.includes(","));
  warnings.push(`${label} settings define the agent-router orchestrator as an MCP server (${selection.disable.map((name) => JSON.stringify(name)).join(", ")}); ` +
    "this run allows only the other servers of the settings layers and installed extensions" +
    (expressible.length < selection.keep.length ? " and servers whose name contains a comma are skipped." : "."));
  return expressible.length > 0 ? expressible.join(",") : noMcpServerSentinel(servers.map((server) => server.name));
}

/**
 * The flag accumulates over repeats, so a second `--allowed-mcp-server-names` in extra_args would widen a run whose MCP
 * servers this adapter chooses (all off, or an allowlist). Only a full inherit leaves the choice to the user's flags.
 */
function assertNoMcpServerNamesArg(label: string, input: BuildInvocationInput, extra: readonly string[]): void {
  if (mcpRunPolicy(input).kind === "inherit") return;
  const arg = extra.find((candidate) => MCP_SERVER_NAMES_ARG.test(candidate));
  if (arg === undefined) return;
  throw mcpPolicyViolation(
    `${label} extra_args contains ${JSON.stringify(arg)}, which would allow MCP servers this run must keep off. ` +
    "Remove it; use mcp_allowlist or inherit_mcp to choose the servers.",
  );
}

export async function hasGeminiAuthSetting(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<boolean> {
  let file;
  try {
    file = await open(geminiSettingsPath(env, cwd), constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) return false;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer);
    const settings = tryParseJson(buffer.toString("utf8", 0, bytesRead));
    return isObject(settings) && isObject(settings.security) && isObject(settings.security.auth)
      && Boolean(asString(settings.security.auth.selectedType));
  } catch {
    return false;
  } finally {
    await file?.close();
  }
}

/** Message plus the structured `status` (e.g. UNAVAILABLE) and `code` (e.g. 503) so the failure classifiers see them. */
function describeGeminiError(error: unknown): string | undefined {
  if (!isObject(error)) return asString(error);
  const message = asString(error.message);
  const status = asString(error.status);
  const code = typeof error.code === "number" || typeof error.code === "string" ? String(error.code) : undefined;
  const details = [status ? `status: ${status}` : undefined, code ? `code: ${code}` : undefined].filter(Boolean).join(", ");
  if (!details) return message;
  return message ? `${message} (${details})` : details;
}

function extractResult(value: unknown) {
  if (isNonResultEvent(value)) return undefined;
  if (!isObject(value) || !("response" in value || "error" in value || "stats" in value)) return extractClaudeLikeResult(value);
  const usage: UsageStats = {};
  if (isObject(value.stats) && isObject(value.stats.models)) {
    for (const model of Object.values(value.stats.models)) {
      if (!isObject(model) || !isObject(model.tokens)) continue;
      const tokens = model.tokens;
      const input = asNumber(tokens.input) ?? asNumber(tokens.prompt);
      const output = asNumber(tokens.output) ?? asNumber(tokens.candidates);
      const cached = asNumber(tokens.cached);
      if (input !== undefined) usage.input_tokens = (usage.input_tokens ?? 0) + input;
      if (output !== undefined) usage.output_tokens = (usage.output_tokens ?? 0) + output;
      if (cached !== undefined) usage.cached_input_tokens = (usage.cached_input_tokens ?? 0) + cached;
    }
  }
  const fallback = extractClaudeLikeResult(value);
  return {
    text: extractContentText(value.response) || fallback?.text,
    usage: compactUsage(usage) ?? fallback?.usage,
    isError: Boolean(value.error) || fallback?.isError,
    errorMessage: describeGeminiError(value.error) ?? fallback?.errorMessage,
  };
}

abstract class GeminiFamilyAdapter implements CliAdapter {
  abstract readonly driver: "gemini" | "qwen";
  readonly securityGuarantees = { readonly: "tool_allowlist", write: "unsandboxed" } as const;
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unknown", shell: "none", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  };
  abstract readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope>;

  mapEffort(_effort: string): string { return "default"; }

  async probe(harnessId: string, harness: HarnessConfig, { timeoutMs = DRIVER_METADATA[this.driver].probeTimeoutMs } = {}) {
    const base = { harnessId, harness, driver: this.driver, securityGuarantees: this.securityGuarantees, executionEnvelopes: this.executionEnvelopes };
    const binary = await probeBinaryAndVersion(base, timeoutMs);
    if (binary.health) return binary.health;
    const configured = AUTH_ENV[this.driver].some((key) => hasAuthEnv(process.env, key))
      || (this.driver === "gemini" && await hasGeminiAuthSetting());
    return healthNow(base, {
      installed: true, binary_path: binary.binaryPath, version: binary.version, auth_status: configured ? "ready" : "unknown",
      ...(!configured ? { note: `Use ${this.driver} interactively to configure authentication or set a supported API key.` } : {}),
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    const gemini = this.driver === "gemini";
    const label = DRIVER_METADATA[this.driver].label;
    const readonly = input.mode === "readonly";
    const args = ["-m", input.model.cli_model, "-o", "json"];
    const warnings: string[] = [];
    const extra = input.harness.extra_args ?? [];
    if (!["default", "medium"].includes(input.effort.trim().toLowerCase())) {
      warnings.push(`${label} ignores --effort and uses the model default.`);
    }
    assertSandboxExtraArgs(label, extra, {
      mode: input.mode,
      allowUnsandboxedWrite: input.allowUnsandboxedWrite,
      readonlyForbidden: /^(--approval-mode|-y|--yolo|--allowed-tools|--allowed-mcp-server-names|--allowedMcpServerNames)(=|$)/,
      writeForbidden: /^(--approval-mode|-y|--yolo)(=|$)/,
    });
    assertNoMcpServerNamesArg(label, input, extra);
    const launch = requireLaunch(input.harness.binary);
    if (readonly) {
      args.push("--approval-mode", "plan");
    } else {
      args.push("--approval-mode", input.harness.write_permission_mode ?? (gemini ? "auto_edit" : "auto-edit"));
      warnings.push(`${label} write mode runs without an OS filesystem sandbox (unsandboxed). Prefer isolation='worktree'.`);
    }
    // Trusting the workspace is only needed for write mode; a readonly run must not widen what the CLI loads from the folder.
    if (gemini && !readonly) args.push("--skip-trust");
    // Readonly never loads MCP, whatever inherit_mcp or an allowlist says.
    const policy = mcpRunPolicy(input);
    if (policy.kind === "off") {
      // A random per-run name, so even a configured server literally named like an old fixed placeholder cannot load. It is
      // also checked against every server name the layers define, so those names must be verified: a layer or extension
      // that exists but cannot be read or parsed refuses the run (a missing file defines no server).
      const taken = gemini ? await readGeminiMcpServers(input.env ?? process.env, input.cwd, "off") : [];
      args.push("--allowed-mcp-server-names", noMcpServerSentinel(taken.map((server) => server.name)));
      if (gemini) args.push("-e", "none");
    } else if (policy.kind === "allowlist") {
      if (!gemini) assertNoSelectiveMcpAllowlist(label, input);
      args.push("--allowed-mcp-server-names", await geminiAllowedMcpServers(input, policy.names, warnings));
    } else if (gemini) {
      const narrowed = await geminiInheritedMcpServers(input, extra, warnings);
      if (narrowed !== undefined) args.push("--allowed-mcp-server-names", narrowed);
    }
    args.push(...extra, "-p", " ");
    return {
      command: launch.command, args: [...launch.prefixArgs, ...args],
      stdin: withInlineSystemContext(input.prompt, input.systemContext).text,
      tempFiles: [], warnings, nativeEffort: this.mapEffort(input.effort),
    };
  }

  createStreamParser(): AdapterStreamParser {
    const label = DRIVER_METADATA[this.driver].label;
    const parser = createJsonResultParser({ label, extract: extractResult, isAuthExitCode: (code) => code === 41 });
    return {
      pushLine: parser.pushLine,
      finish(input) {
        const result = parser.finish(input);
        // Exit 41 is authoritative even when provider prose matches a different (possibly retryable) classifier.
        if (input.exitCode === 41 && result.error) {
          const original = result.error;
          const alreadyAuth = original.code === "AUTH_REQUIRED";
          const forced = adapterError("AUTH_REQUIRED",
            alreadyAuth ? original.message : `${label} requires authentication (exit code 41): ${original.message}`, false, {
              details: original.details, stderrTail: original.stderr_tail ?? input.stderrTail,
            });
          forced.failure_scope = "harness";
          // Keep the provider's original diagnostics so the caller can read them verbatim.
          const rawError = original.raw_error ?? original.message;
          if (rawError) forced.raw_error = rawError;
          result.error = forced;
        }
        return result;
      },
    };
  }
}

export class GeminiAdapter extends GeminiFamilyAdapter {
  readonly driver = "gemini" as const;
  /**
   * GEMINI.md loads as usual. Skills are `unknown` in both modes: a run with MCP off passes `-e none`, which drops the
   * skills of extensions, while built-in, user and workspace skills follow settings only (`skills.enabled`), never a flag
   * of this invocation (verified against Gemini CLI 0.55.1). Readonly: `--allowed-mcp-server-names <random sentinel>`
   * keeps every MCP server off. Write: `--allowed-mcp-server-names` carries the allowlist. No flag bounds native subagents.
   */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "enforced" },
    write: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "selective_allowlist" },
  };
}

export class QwenAdapter extends GeminiFamilyAdapter {
  readonly driver = "qwen" as const;
  /** Qwen gets `--allowed-mcp-server-names <random sentinel>` (all MCP off) but no `-e none`; a selective allowlist is refused. */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "enforced" },
    write: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "enforced" },
  };
}
