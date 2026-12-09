import { randomBytes } from "node:crypto";
import { MAX_MCP_ALLOWLIST_ENTRIES, MAX_MCP_ALLOWLIST_NAME_CHARS } from "../config/schema.js";
import type { RunMode, StructuredError } from "../types.js";

/**
 * Names under which this orchestrator registers itself as an MCP server (current, legacy and DSH plugin spellings).
 * Compared after `normalizedServerName`.
 */
const ORCHESTRATOR_SERVER_NAMES: ReadonlySet<string> = new Set([
  "orchestrator", "orchestrator-mcp", "mcp-orchestrator", "agent-router", "agent-router-mcp", "mcp-agent-router", "agrmcp",
  "mcp-agrmcp",
]);

/**
 * Strings in a server definition (command, arguments, URL) that point at this orchestrator: the package or repository
 * name, the `agrmcp` command (with or without a Windows launcher suffix), the legacy `orchestrator-mcp` command, or the
 * CLI entry point `dist/cli/main.js` / `dist/cli/mcp.js`.
 */
const ORCHESTRATOR_DEFINITION_PATTERNS: readonly RegExp[] = [
  /agent[-_]router[-_]mcp/i,
  // A package spec such as `agrmcp@latest` (npx, bunx, pnpm dlx) is the same command.
  /(?:^|[\\/\s"'])agrmcp(?:\.(?:cmd|exe|ps1|js))?(?:@[^\s"']*)?(?:$|[\s"'])/i,
  /(?:^|[\\/\s"'])orchestrator-mcp(?:\.(?:cmd|exe|ps1|js))?(?:@[^\s"']*)?(?:$|[\s"'])/i,
  /dist[\\/]+cli[\\/]+(?:main|mcp)\.js/i,
  // The legacy `orch mcp` command line written as one string (for example `command = "orch mcp"`).
  /(?:^|[\\/\s"'])orch(?:\.(?:cmd|exe|ps1|js))?\s+mcp(?:$|[\s"'])/i,
];

/** The legacy `orch` launcher (with an optional Windows suffix), compared against a path's last segment. */
const LEGACY_ORCH_COMMAND = /^orch(?:\.(?:cmd|exe|ps1|js))?$/i;
const LEGACY_MCP_SUBCOMMAND = "mcp";
const MAX_LEGACY_SCAN_TOKENS = 64;

function lastPathSegment(text: string): string {
  const parts = text.trim().replace(/^["']|["']$/g, "").split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/**
 * True when a structured definition (`{ command, args }`, or an array of layered definitions) runs the legacy `orch mcp`:
 * an `orch` launcher token followed directly by `mcp`, whether `orch` is the command (`command = "/usr/bin/orch",
 * args = ["mcp"]`) or an argument of a runner (`command = "npx", args = ["orch", "mcp"]`).
 */
function runsLegacyOrchMcp(definition: unknown, depth = 0): boolean {
  if (depth > MAX_DEFINITION_DEPTH) return false;
  if (Array.isArray(definition)) return definition.some((layer) => runsLegacyOrchMcp(layer, depth + 1));
  if (typeof definition !== "object" || definition === null) return false;
  const record = definition as Record<string, unknown>;
  const command = typeof record.command === "string" ? [record.command] : [];
  const args = Array.isArray(record.args) ? record.args.slice(0, MAX_LEGACY_SCAN_TOKENS) : [];
  const tokens = [...command, ...args];
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (typeof token !== "string" || typeof next !== "string") continue;
    if (LEGACY_ORCH_COMMAND.test(lastPathSegment(token)) && next.trim().toLowerCase() === LEGACY_MCP_SUBCOMMAND) return true;
  }
  return false;
}

/** Fields of a server definition that never name what runs (secrets live there); they are not inspected. */
const SKIPPED_DEFINITION_KEYS: ReadonlySet<string> = new Set(["env", "environment", "headers", "http_headers", "env_vars"]);
const MAX_DEFINITION_DEPTH = 6;
const MAX_DEFINITION_STRINGS = 256;

/** True for a definition field that only carries environment or headers: it is never inspected (secrets live there). */
export function isUninspectedDefinitionKey(key: string): boolean {
  return SKIPPED_DEFINITION_KEYS.has(key.toLowerCase());
}

/** Lower case, trimmed, with spaces, dots and underscores folded to `-`, so `Agent_Router` and `agent-router` compare equal. */
function normalizedServerName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s._]+/g, "-");
}

/** Every string value of a definition (bounded), except under keys that only carry environment or headers. */
function definitionStrings(value: unknown, found: string[] = [], depth = 0): { strings: string[]; incomplete: boolean } {
  if (depth > MAX_DEFINITION_DEPTH) return { strings: found, incomplete: value !== null && value !== undefined };
  if (typeof value === "string") {
    if (found.length >= MAX_DEFINITION_STRINGS) return { strings: found, incomplete: true };
    found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (definitionStrings(item, found, depth + 1).incomplete) return { strings: found, incomplete: true };
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (SKIPPED_DEFINITION_KEYS.has(key.toLowerCase())) continue;
      if (definitionStrings(child, found, depth + 1).incomplete) return { strings: found, incomplete: true };
    }
  }
  return { strings: found, incomplete: false };
}

/** True when `name` is one of the orchestrator's own server names (case, space, dot and underscore insensitive). */
export function isOrchestratorMcpServerName(name: string): boolean {
  return ORCHESTRATOR_SERVER_NAMES.has(normalizedServerName(name));
}

/**
 * True when an MCP server entry is this orchestrator — or its definition is too deep or large to inspect completely
 * (fail closed): by its name, or, for an alias such as `my-router`, by its definition (`command`, `args`, `url`, ...
 * referencing `agent-router-mcp`, `agrmcp`, `dist/cli/main.js` or `dist/cli/mcp.js`, or running the legacy `orch mcp`).
 * Such a server is never loaded by a
 * worker, whatever an allowlist or `inherit_mcp` says.
 */
export function isOrchestratorMcpServer(name: string, definition?: unknown): boolean {
  if (isOrchestratorMcpServerName(name)) return true;
  if (runsLegacyOrchMcp(definition)) return true;
  const inspected = definitionStrings(definition);
  if (inspected.incomplete) return true;
  return inspected.strings.some((text) => ORCHESTRATOR_DEFINITION_PATTERNS.some((pattern) => pattern.test(text)));
}

export function mcpPolicyViolation(message: string, details?: Record<string, unknown>): StructuredError {
  return { code: "SANDBOX_POLICY_VIOLATION", message, retryable: false, ...(details ? { details } : {}) };
}

function invalidAllowlist(message: string): StructuredError {
  return { code: "INVALID_INPUT", message, retryable: false };
}

/**
 * Trims and deduplicates an allowlist (first-seen order). An empty or overlong entry, or more than the maximum entries, is
 * INVALID_INPUT; a name of the orchestrator's own server is SANDBOX_POLICY_VIOLATION, since a worker may never load it.
 */
export function sanitizeMcpAllowlist(names: readonly string[], source = "mcp_allowlist"): string[] {
  const trimmed = names.map((name) => (typeof name === "string" ? name.trim() : ""));
  if (trimmed.some((name) => name.length === 0)) throw invalidAllowlist(`${source} must not contain empty or blank server names.`);
  if (trimmed.some((name) => name.length > MAX_MCP_ALLOWLIST_NAME_CHARS)) {
    throw invalidAllowlist(`${source} server names must be at most ${MAX_MCP_ALLOWLIST_NAME_CHARS} characters.`);
  }
  const unique = [...new Set(trimmed)];
  if (unique.length > MAX_MCP_ALLOWLIST_ENTRIES) throw invalidAllowlist(`${source} may hold at most ${MAX_MCP_ALLOWLIST_ENTRIES} server names.`);
  const orchestrator = unique.find(isOrchestratorMcpServerName);
  if (orchestrator !== undefined) {
    throw mcpPolicyViolation(
      `${source} names ${JSON.stringify(orchestrator)}, the agent-router orchestrator's own MCP server; a worker may never load it.`,
      { server: orchestrator },
    );
  }
  return unique;
}

/** What one CLI run may load: no MCP server, every configured server except the orchestrator, or only the named ones. */
export type McpRunPolicy =
  | { kind: "off" }
  | { kind: "inherit" }
  | { kind: "allowlist"; names: readonly string[] };

/**
 * The MCP policy an adapter enforces. A readonly run never loads MCP; `inheritMcp: false` (or an empty allowlist) switches
 * every server off; an allowlist narrows an inherited set to the named servers.
 */
export function mcpRunPolicy(input: { mode: RunMode; inheritMcp: boolean; mcpAllowlist?: readonly string[] }): McpRunPolicy {
  if (input.mode === "readonly" || !input.inheritMcp) return { kind: "off" };
  if (input.mcpAllowlist === undefined) return { kind: "inherit" };
  if (input.mcpAllowlist.length === 0) return { kind: "off" };
  return { kind: "allowlist", names: input.mcpAllowlist };
}

/** What the runner hands an adapter after resolving a run's request against its harness and defaults. */
export interface EffectiveMcpPolicy {
  inheritMcp: boolean;
  /** Present only when MCP is on and narrowed to the named servers (never empty). */
  mcpAllowlist?: string[];
}

export interface ResolveMcpPolicyInput {
  mode: RunMode;
  harnessId: string;
  /** `orch_run` `inherit_mcp`; may only switch MCP off or confirm what config already enables. */
  requestInheritMcp?: boolean;
  /** `orch_run` `mcp_allowlist`; may only narrow what config already enables. */
  requestAllowlist?: readonly string[];
  /** `harnesses.<id>.inherit_mcp`, else `defaults.inherit_mcp`. */
  configInheritMcp: boolean;
  /** `harnesses.<id>.mcp_allowlist`, else `defaults.mcp_allowlist`; narrows `configInheritMcp` when set. */
  configAllowlist?: readonly string[];
  /** Source of `configAllowlist` for messages, e.g. `harnesses.codex.mcp_allowlist`. */
  configAllowlistSource?: string;
  /** `defaults.allow_unsandboxed_write`; MCP servers run outside the CLI sandbox, so `false` forbids any of them. */
  allowUnsandboxedWrite: boolean;
}

const MCP_OFF: EffectiveMcpPolicy = { inheritMcp: false };

/**
 * Resolves a run's MCP policy so that a request can only tighten configuration, never widen it: `inherit_mcp: false` or
 * `mcp_allowlist: []` always switch MCP off, `inherit_mcp: true` needs config to enable MCP, and a request allowlist must be
 * a subset of the configured one (or narrow a configured inherit). A readonly run never loads MCP: config is forced off
 * there and an explicit request for MCP is refused. Effective MCP in a write run also needs `allow_unsandboxed_write`.
 * Every refusal is SANDBOX_POLICY_VIOLATION (a malformed list is INVALID_INPUT).
 */
export function resolveEffectiveMcpPolicy(input: ResolveMcpPolicyInput): EffectiveMcpPolicy {
  const requested = input.requestAllowlist === undefined ? undefined : sanitizeMcpAllowlist(input.requestAllowlist);
  if (input.mode === "readonly") {
    if (input.requestInheritMcp === true || (requested !== undefined && requested.length > 0)) {
      throw mcpPolicyViolation(
        "A readonly run never loads MCP servers, so inherit_mcp: true and a non-empty mcp_allowlist are refused. " +
        'Remove them, or use mode "write" on a harness whose config enables MCP.',
      );
    }
    return MCP_OFF;
  }
  if (input.requestInheritMcp === false) return MCP_OFF;
  if (input.requestInheritMcp === true && !input.configInheritMcp) {
    throw mcpPolicyViolation(
      `inherit_mcp: true cannot widen the configured MCP policy: harness ${JSON.stringify(input.harnessId)} has inherit_mcp = false. ` +
      "A run may only tighten it; remove inherit_mcp from the call.",
      { harness: input.harnessId },
    );
  }
  const effective = requested !== undefined ? requestedPolicy(input, requested) : configuredPolicy(input);
  if (effective.inheritMcp && !input.allowUnsandboxedWrite) {
    throw mcpPolicyViolation(
      "MCP servers run outside the CLI sandbox, and allow_unsandboxed_write = false forbids that in a write run. " +
      "Pass inherit_mcp: false (or mcp_allowlist: []), or have the owner allow unsandboxed writes.",
      { harness: input.harnessId },
    );
  }
  return effective;
}

function requestedPolicy(input: ResolveMcpPolicyInput, requested: readonly string[]): EffectiveMcpPolicy {
  if (requested.length === 0) return MCP_OFF;
  if (!input.configInheritMcp) {
    throw mcpPolicyViolation(
      `mcp_allowlist cannot widen the configured MCP policy: harness ${JSON.stringify(input.harnessId)} has inherit_mcp = false, ` +
      "so no MCP server is enabled to narrow. Remove mcp_allowlist from the call.",
      { harness: input.harnessId },
    );
  }
  if (input.configAllowlist !== undefined) {
    const outside = requested.filter((name) => !input.configAllowlist!.includes(name));
    if (outside.length > 0) {
      throw mcpPolicyViolation(
        `mcp_allowlist may only narrow ${input.configAllowlistSource ?? "the configured mcp_allowlist"}; it adds ` +
        `${outside.map((name) => JSON.stringify(name)).join(", ")}. Use a subset of the configured servers.`,
        { harness: input.harnessId, not_configured: outside },
      );
    }
  }
  return { inheritMcp: true, mcpAllowlist: [...requested] };
}

function configuredPolicy(input: ResolveMcpPolicyInput): EffectiveMcpPolicy {
  if (!input.configInheritMcp) return MCP_OFF;
  if (input.configAllowlist === undefined) return { inheritMcp: true };
  const names = sanitizeMcpAllowlist(input.configAllowlist, input.configAllowlistSource ?? "mcp_allowlist");
  return names.length === 0 ? MCP_OFF : { inheritMcp: true, mcpAllowlist: names };
}

/**
 * Why an adapter reads a CLI's MCP config, for its refusal messages: to switch every server off, to keep only an allowlist,
 * or, on a full inherit, to find the orchestrator itself. All three fail closed on a config that cannot be inspected.
 */
export type McpConfigPurpose = McpRunPolicy["kind"];

/** One MCP server a CLI's config defines: its name and, when known, its definition (command, args, url, ...). */
export interface ConfiguredMcpServer {
  name: string;
  /** The definition; an array holds every layer's definition of the same name (each is inspected for the orchestrator). */
  definition?: unknown;
}

const NO_MCP_SERVER_PREFIX = "__orch_none_";
const NO_MCP_SERVER_RANDOM_BYTES = 12;
const MAX_SENTINEL_ATTEMPTS = 8;

/**
 * A server name for "allow only this one" flags (`--allowed-mcp-server-names`) that loads no server at all: random per run
 * (`__orch_none_<24 hex>__`), so no configuration can define it in advance, and checked against `taken` (the configured
 * names the adapter could inspect) for good measure.
 */
export function noMcpServerSentinel(taken: Iterable<string> = []): string {
  const names = new Set(taken);
  for (let attempt = 0; attempt < MAX_SENTINEL_ATTEMPTS; attempt += 1) {
    const candidate = `${NO_MCP_SERVER_PREFIX}${randomBytes(NO_MCP_SERVER_RANDOM_BYTES).toString("hex")}__`;
    if (!names.has(candidate)) return candidate;
  }
  throw mcpPolicyViolation("Could not choose an MCP server name that no configured server uses, so MCP cannot be switched off for this run.");
}

/** True for a sentinel made by `noMcpServerSentinel`. */
export function isNoMcpServerSentinel(name: string): boolean {
  return /^__orch_none_[0-9a-f]{24}__$/.test(name);
}

export interface McpServerSelection {
  /** Servers the run keeps. */
  keep: string[];
  /** Servers the run must switch off. */
  disable: string[];
  /** Allowlisted names no configured server carries. */
  missing: string[];
}

/**
 * Splits configured servers into the ones a run keeps and the ones it must switch off. The orchestrator itself (by name or
 * definition) is always switched off. With an allowlist only the named servers are kept, and an allowlisted name whose
 * definition is the orchestrator refuses the run (SANDBOX_POLICY_VIOLATION) instead of being silently dropped.
 * `matches(allowed, server)` decides whether an allowlist entry names a server (a DSH plugin id carries an `mcp-` prefix).
 */
export function selectMcpServers(
  label: string,
  servers: readonly ConfiguredMcpServer[],
  allowlist: readonly string[] | undefined,
  matches: (allowed: string, server: string) => boolean = (allowed, server) => allowed === server,
): McpServerSelection {
  const keep: string[] = [];
  const disable: string[] = [];
  for (const server of servers) {
    const allowed = allowlist === undefined || allowlist.some((name) => matches(name, server.name));
    const orchestrator = isOrchestratorMcpServer(server.name, server.definition);
    if (allowed && orchestrator && allowlist !== undefined) {
      throw mcpPolicyViolation(
        `mcp_allowlist allows the ${label} MCP server ${JSON.stringify(server.name)}, which runs the agent-router orchestrator itself; ` +
        "a worker may never load it. Remove it from mcp_allowlist.",
        { server: server.name },
      );
    }
    if (allowed && !orchestrator) keep.push(server.name);
    else disable.push(server.name);
  }
  const missing = (allowlist ?? []).filter((name) => !servers.some((server) => matches(name, server.name)));
  return { keep, disable, missing };
}

/** Warning for allowlisted names the CLI's config does not define (they simply do not load). */
export function missingAllowlistWarning(label: string, missing: readonly string[]): string[] {
  if (missing.length === 0) return [];
  return [`mcp_allowlist names MCP server(s) the ${label} config does not define, so they are not loaded: ${missing.map((name) => JSON.stringify(name)).join(", ")}.`];
}

/**
 * Refuses a selective allowlist on a driver that cannot switch MCP servers off one by one: running it would load every
 * configured server (or none), not the allowlisted set. Called before anything is spawned.
 */
export function assertNoSelectiveMcpAllowlist(label: string, input: { mode: RunMode; inheritMcp: boolean; mcpAllowlist?: readonly string[] }): void {
  if (mcpRunPolicy(input).kind !== "allowlist") return;
  throw mcpPolicyViolation(
    `${label} cannot enforce a selective MCP allowlist (mcp_allowlist): it has no verified way to load only the named MCP servers. ` +
    "Remove mcp_allowlist for this harness or run, set inherit_mcp = false, or use a harness that supports it (codex, claude, opencode, dsh, gemini, freehand).",
  );
}
