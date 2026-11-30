import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml, stringify } from "yaml";
import type { HarnessConfig } from "../config/schema.js";
import { redactSecrets } from "../logging.js";
import { ProgressTracker } from "../runtime/checkpoint.js";
import { getEnvValue } from "../runtime/guard.js";
import type { EcosystemEnvelope, ExecutionEnvelope, HarnessHealth, LiveProgressStats, ProgressCheckpoint, RunMode, SecurityGuarantee, UsageStats } from "../types.js";
import {
  isOrchestratorMcpServerName, missingAllowlistWarning, mcpPolicyViolation, mcpRunPolicy, selectMcpServers, type ConfiguredMcpServer,
  type McpConfigPurpose,
} from "./mcp-policy.js";
import { BoundedMessages, assertSandboxExtraArgs } from "./parsers.js";
import {
  BoundedLines,
  BoundedText,
  DEFAULT_PROBE_TIMEOUT_MS,
  DSH_FORBIDDEN_SANDBOX_ARGS as FORBIDDEN_SANDBOX_ARGS,
  asNumber,
  adapterError,
  asString,
  classifiedFailure,
  degradedOrParseError,
  execProbe,
  exitedCleanly,
  healthNow,
  isObject,
  isExplicitEffort,
  mapEffortWith,
  probeBinaryAndVersion,
  readOptionalConfigText,
  requireLaunch,
  safeDetailLabel,
  safeToolTarget,
  safeToolVariant,
  streamWarnings,
  tryParseJson,
  writePrivateFile,
  type JsonObject,
} from "./probe-utils.js";
import type {
  AdapterStreamParser,
  BuildInvocationInput,
  BuiltInvocation,
  CliAdapter,
  FinishParseInput,
  ParsedAdapterResult,
  StreamParserOptions,
} from "./types.js";

const LABEL = "DeepSeek Harness";
const PATCH_FILE = "dsh-patch.yml";
const DEFAULT_PROFILE = "headless";
const DEFAULT_UPSTREAM_PROVIDER = "deepseek-official";
const COMPLETED_REASON = "completed";
/**
 * A user patch or profile switch could undo the sandbox and approval settings of the profile; the flags are refused in
 * readonly mode always and in write mode unless unsandboxed writes are allowed.
 */
/** DSH keeps its home-level patch layer here; its `mcp-*` plugin entries are the user's MCP servers. */
const HOME_PATCH_FILE = "cordis.patch.yml";
const MAX_HOME_PATCH_BYTES = 1024 * 1024;
const MCP_PLUGIN_ID = /^mcp-[A-Za-z0-9._-]{1,100}$/;
const MAX_DISABLED_MCP_PLUGINS = 64;
const PROFILE_ARG = /^--profile(?:=|$)/;
const PATCH_ARG = /^--patch(?:=|$)/;
/** The root entry list of a profile directory (`profiles/<name>/cordis.yml`), composed before its patch layers. */
const PROFILE_ROOT_FILE = "cordis.yml";
const PROFILE_MANIFEST_FILE = "package.json";
const MAX_PACKAGE_MANIFEST_BYTES = 256 * 1024;
const MAX_PROFILE_BUNDLES = 32;
const MAX_BUNDLE_PATCH_FILES = 16;
const MAX_USER_PATCH_FILES = 16;
const MAX_ANCESTOR_DIRS = 64;
const MAX_NPM_PACKAGE_NAME_CHARS = 214;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
/** The DSH CLI package; its directory is the installation anchor DSH resolves every profile bundle from first. */
const DSH_PACKAGE_NAME = "@deepseek-ai/dsh";
/** Directories searched above the resolved binary for the DSH package manifest (`lib/bin.js` sits one level down). */
const MAX_INSTALL_SEARCH_LEVELS = 8;
/** The program of the DSH package when its manifest declares no `bin` (dsh 0.2.2-rc.1 declares `"dsh": "lib/bin.js"`). */
const DSH_DEFAULT_BIN = "lib/bin.js";
/** A launcher script next to an npm prefix is a small text file; anything bigger (an interpreter binary) is not read. */
const MAX_LAUNCHER_BYTES = 64 * 1024;
/**
 * When the installation cannot be found from the binary (a launcher script that composes its path at run time), DSH
 * itself composes the bundle layers: `dsh --profile <p> --dump-default-config` prints the profile tree without its user
 * layer or `--patch` overlays (dsh 0.2.2-rc.1), i.e. exactly the bundles the real run loads.
 */
const DUMP_DEFAULT_CONFIG_ARG = "--dump-default-config";
const DUMP_TIMEOUT_MS = 15_000;
const MAX_DUMP_BYTES = 4 * 1024 * 1024;
/** The profiles DSH creates from a template on first use, with their bundles (dsh 0.2.2-rc.1 `PROFILE_TEMPLATES`). */
const PROFILE_TEMPLATE_BUNDLES: Readonly<Record<string, readonly string[]>> = {
  acp: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app"],
  web: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
  headless: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"],
  sdk: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app"],
  "sdk-minimal": ["@deepseek-ai/dsh-sdk-minimal"],
};
/** DSH patch files may carry `!!js` expressions; they are kept as plain values and never evaluated or reported. */
const YAML_OPTIONS = { maxAliasCount: 0, logLevel: "error" } as const;
/**
 * Built-in MCP plugins, switched off whenever MCP is not inherited, whatever the home patch holds. `mcp-orchestrator` is
 * switched off in every run: a worker never loads the orchestrator itself.
 */
const BUILTIN_MCP_PLUGINS = ["mcp-resources", "mcp-orchestrator"] as const;
const EFFORT_SYNONYMS: Record<string, string> = {
  minimal: "low",
  "extra-high": "xhigh",
  "x-high": "xhigh",
  maximum: "max",
};

/** Reads one step's usage; DSH reports camelCase, older/other builds may use snake_case. */
function readUsage(usage: JsonObject): UsageStats | undefined {
  const input = asNumber(usage.inputTokens) ?? asNumber(usage.input_tokens);
  const output = asNumber(usage.outputTokens) ?? asNumber(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const cached = asNumber(usage.cacheReadTokens) ?? asNumber(usage.cached_input_tokens) ?? asNumber(usage.cache_read_tokens);
  const cost = asNumber(usage.costUsd) ?? asNumber(usage.cost_usd);
  return {
    input_tokens: input,
    output_tokens: output,
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    ...(cost !== undefined ? { cost_usd: cost } : {}),
  };
}

interface FinalEvent {
  text: string;
  /** undefined: field absent (version drift); null: no terminal turn. */
  reasonKind: string | null | undefined;
  reasonMessage?: string;
}

function readFinal(event: JsonObject): FinalEvent {
  const nested = isObject(event.final) ? event.final : event;
  const text = asString(nested.text) ?? asString(event.text) ?? "";
  const reason = "reason" in nested ? nested.reason : event.reason;
  if (reason === undefined) return { text, reasonKind: undefined };
  if (reason === null) return { text, reasonKind: null };
  if (typeof reason === "string") return { text, reasonKind: reason };
  if (!isObject(reason)) return { text, reasonKind: undefined };
  const error = isObject(reason.error) ? reason.error : undefined;
  const code = error ? asString(error.code) : undefined;
  const message = error ? asString(error.message) : asString(reason.message);
  return {
    text,
    reasonKind: asString(reason.kind) ?? null,
    reasonMessage: [code, message].filter(Boolean).join(": ") || undefined,
  };
}

/** Call id of a tool event; DSH builds name it `id`, `toolCallId`, `callId` or `tool_use_id`. */
function toolCallIdOf(event: JsonObject): string | undefined {
  return asString(event.id) ?? asString(event.toolCallId) ?? asString(event.callId) ?? asString(event.tool_use_id);
}

const TOOL_START_TYPES: ReadonlySet<string> = new Set(["tool_call", "tool_start", "tool_use"]);
const TOOL_END_TYPES: ReadonlySet<string> = new Set(["tool_result", "tool_end"]);

class DshStreamParser implements AdapterStreamParser {
  private readonly tracker: ProgressTracker;
  private readonly rawText = new BoundedLines();
  private structuredEvents = 0;
  private final?: FinalEvent;
  private readonly errors = new BoundedMessages();
  private readonly streamedText = new BoundedText();
  private usageTotal?: UsageStats;
  private usageComplete = true;

  constructor(private readonly extraSecrets: string[] = []) {
    this.tracker = new ProgressTracker(extraSecrets);
  }

  pushLine(line: string): void {
    if (!line.trim()) {
      if (this.rawText.length) this.rawText.push(line);
      return;
    }
    const event = tryParseJson(line);
    if (!isObject(event) || typeof event.type !== "string") {
      this.rawText.push(line);
      return;
    }
    this.structuredEvents += 1;
    const phase = asString(event.phase);
    if (event.type === "final" || event.type === "completed") {
      this.final = readFinal(event);
    } else if (event.type === "error") {
      this.errors.push(asString(event.message) ?? (isObject(event.error) ? asString(event.error.message) : undefined) ?? "unknown error");
    } else if (event.type === "text") {
      const text = asString(event.text);
      if (text) {
        this.streamedText.append(text);
        this.tracker.appendText(text);
      }
    } else if (event.type === "step_end" || (event.type === "status" && phase === "step_end")) {
      this.recordStepUsage(event.usage);
      this.tracker.noteTurn();
    } else if (event.type === "session") {
      this.tracker.setSessionId(asString(event.sessionId) ?? asString(event.session_id));
    } else if (TOOL_START_TYPES.has(event.type)) {
      const id = toolCallIdOf(event);
      const input = event.input ?? event.args ?? event.arguments;
      this.tracker.recordToolStart(asString(event.name) ?? asString(event.tool) ?? asString(event.toolName) ?? "tool",
        safeToolTarget(input, this.extraSecrets), id, safeToolVariant(input));
    } else if (TOOL_END_TYPES.has(event.type)) {
      const id = toolCallIdOf(event)
        ?? asString(event.name) ?? asString(event.tool) ?? asString(event.toolName);
      if (id) this.tracker.recordToolEnd(id, event.isError !== true && event.is_error !== true && asString(event.status) !== "error");
    }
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

  private recordStepUsage(raw: unknown): void {
    const step = isObject(raw) ? readUsage(raw) : undefined;
    if (!step) {
      // DSH omits usage for a step whose total is unknowable.
      this.usageComplete = false;
      return;
    }
    const total = this.usageTotal ?? {};
    this.usageTotal = {
      input_tokens: (total.input_tokens ?? 0) + (step.input_tokens ?? 0),
      output_tokens: (total.output_tokens ?? 0) + (step.output_tokens ?? 0),
      ...(step.cached_input_tokens !== undefined || total.cached_input_tokens !== undefined
        ? { cached_input_tokens: (total.cached_input_tokens ?? 0) + (step.cached_input_tokens ?? 0) }
        : {}),
      ...(step.cost_usd !== undefined || total.cost_usd !== undefined
        ? { cost_usd: (total.cost_usd ?? 0) + (step.cost_usd ?? 0) }
        : {}),
    };
  }

  private usage(): UsageStats {
    if (!this.usageTotal) return { incomplete: true };
    return this.usageComplete ? this.usageTotal : { ...this.usageTotal, incomplete: true };
  }

  finish(input: FinishParseInput): ParsedAdapterResult {
    const warnings = streamWarnings(input);
    const final = this.final;
    const summary = final?.text || this.streamedText.text();

    if (this.errors.length > 0) {
      return classifiedFailure(LABEL, input, this.errors.values().join("\n"), "NON_ZERO_EXIT", {
        usage: this.usage(),
        warnings,
        summary,
      });
    }

    if (final) {
      const failedReason = final.reasonKind === null || (final.reasonKind !== undefined && final.reasonKind !== COMPLETED_REASON);
      if (failedReason || !exitedCleanly(input)) {
        const kind = final.reasonKind ?? "none";
        const message = final.reasonMessage ?? `run ended with reason ${JSON.stringify(kind)}`;
        return classifiedFailure(LABEL, input, message, "NON_ZERO_EXIT", {
          usage: this.usage(),
          warnings,
          summary,
          details: { reason_kind: safeDetailLabel(kind) },
        });
      }
      return { ok: true, summary: redactSecrets(summary), usage: this.usage(), ...(warnings.length ? { warnings } : {}) };
    }

    if (!exitedCleanly(input)) {
      return classifiedFailure(LABEL, input, this.rawText.text().trim() || undefined, "NON_ZERO_EXIT", { warnings, summary });
    }
    if (this.structuredEvents === 0) return degradedOrParseError(LABEL, input, this.rawText.text(), "no JSONL events");
    return degradedOrParseError(LABEL, input, this.streamedText.text(), "no final event");
  }
}

/** Standard DSH patch ids that switch native subagents on; all of them go off together for policy "off". */
const SUBAGENT_PATCH_IDS = ["tool-subagent", "subagent", "subagent-spawn-in-process"] as const;

/**
 * Patch entries that only ever lower the native subagent limits of this job. A depth patch is written only for a
 * plugin whose own discovered depth exceeds the limit, so no plugin is ever raised (e.g. from 1 to 2).
 */
function nativeSubagentPatches(control: BuildInvocationInput["nativeSubagents"]): Array<Record<string, unknown>> {
  if (!control) return [];
  if (control.policy === "off") return SUBAGENT_PATCH_IDS.map((id) => ({ id, disabled: true }));
  const discovered = control.discoveredPluginDepths ?? {};
  return SUBAGENT_PATCH_IDS
    .filter((id) => discovered[id] !== undefined && discovered[id] > control.maxDepth)
    .map((id) => ({ id, config: { maxDepth: control.maxDepth } }));
}

/** Specifier fields through which a DSH plugin entry names the package it loads. */
const PLUGIN_SPECIFIER_FIELDS = ["name", "plugin", "use", "package", "module"] as const;
const MCP_CLIENT_PACKAGE = "@deepseek-ai/dsh-mcp-client";
const MCP_SPECIFIER = /dsh-mcp|mcp-client/i;
const MAX_PLUGIN_ID_CHARS = 128;
/** Keys under which a patch or profile document nests further plugin lists. */
const NESTED_PLUGIN_LIST_KEYS = ["insert", "plugins", "patches", "patch"] as const;
const MAX_PLUGIN_NESTING = 8;
/**
 * DSH's native Include plugin (dsh-app-boot 0.2.2-rc.1): a row that loads another entry-list file (`config.path`, with its
 * own `config.patches` and `config.initial`). An included file has its own patch target index, so the run's root `--patch`
 * can never switch off a plugin inside it.
 */
const NATIVE_INCLUDE_NAMES: ReadonlySet<string> = new Set(["cordis:include", "@deepseek-ai/cordis-plugin-include"]);
const INCLUDE_FILE_TYPES: ReadonlySet<string> = new Set([".yml", ".yaml", ".json"]);
const MAX_INCLUDE_NESTING = 4;
const MAX_INCLUDE_FILES = 32;
/** Profile names that are plain, non-reserved file names; anything else is never joined into a path. */
const SAFE_PROFILE_FILE = /^(?!(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/i;

/**
 * How DSH applies a plugin list (cordis-plugin-include `applyPatches`): `entries` are composed into the tree and indexed
 * by id for later patches (data layers, inserted lists, the `config` list of a `group: true` entry); `patches` are applied
 * to that index by id, and what a non-insert patch puts under `config` is assigned as is, never indexed. `dump` is the
 * composed tree of `--dump-default-config`: its top-level entries come from data layers or inserts (always indexed), but
 * it does not record which layer put a nested entry (a group's `config` child) there, and a group config replacement
 * patch DSH never indexes may have; everything below its top level is recorded in `PluginScan.unindexed`.
 */
type PluginListKind = "entries" | "patches" | "dump";

/** Where one scanned list sits: how DSH applies it, where its MCP plugins are recorded, and whether DSH indexes it. */
interface PluginList {
  kind: PluginListKind;
  into: Map<string, unknown[]>;
  /** False inside a `config` list DSH never indexes: the run's patch cannot reach anything there. */
  indexed: boolean;
}

/** A native Include row met by a scan, and whether it sits where DSH indexes it (so a later patch can retarget it by id). */
interface IncludeRow {
  row: Record<string, unknown>;
  indexed: boolean;
}

/** What one scan of a DSH document reports: MCP plugin entries by id, and the native Include rows it meets. */
interface PluginScan {
  /** Where the MCP plugins of a `config` list DSH never indexes are recorded. */
  unindexed: Map<string, unknown[]>;
  limit: number;
  /** Distinct MCP plugin ids recorded so far, across every map. */
  count: () => number;
  /** True for an id already recorded as an MCP plugin, so a later config-only patch of it is inspected too. */
  isKnownPlugin: (id: string) => boolean;
  /** An MCP plugin entry without a usable id. */
  onAnonymous: () => never;
  /** Plugin lists nested deeper than `MAX_PLUGIN_NESTING`: what they hold cannot be inspected. */
  onTooDeep: () => never;
  /** A native Include row (or a later patch targeting a declared Include id); its `config` is inspected separately. */
  includes: IncludeRow[];
  /** IDs of native Include plugins declared in this or earlier layers, so later config-only patches are inspected too. */
  includeIds: Set<string>;
}

function isNativeInclude(entry: Record<string, unknown>): boolean {
  return PLUGIN_SPECIFIER_FIELDS.some((field) => typeof entry[field] === "string" && NATIVE_INCLUDE_NAMES.has(entry[field] as string));
}

/** True for a plugin list or container that still holds something (anything beyond the nesting limit must be inspected). */
function holdsEntries(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : isObject(value) && Object.keys(value).length > 0;
}

function namesMcpClient(entry: Record<string, unknown>): boolean {
  return PLUGIN_SPECIFIER_FIELDS.some((field) => {
    const value = entry[field];
    return typeof value === "string" && (value === MCP_CLIENT_PACKAGE || MCP_SPECIFIER.test(value));
  });
}

/** The list DSH never indexes: what a non-insert patch assigns under `config`, or the `config` list of a non-group entry. */
function unindexedList(scan: PluginScan): PluginList {
  return { kind: "entries", into: scan.unindexed, indexed: false };
}

/**
 * Ids of the MCP plugins a patch or profile document defines, at its top level (an array, or an object holding
 * `patches` / `patch` / `plugins`) or inside nested `insert` lists (bounded). An entry is an MCP plugin when its id
 * starts with `mcp-` or when a specifier field (`name`, `plugin`, `use`, `package`, `module`) names the MCP client
 * package, whatever its id. Such an entry without a usable id cannot be switched off, which `onAnonymous` reports; lists
 * nested beyond `MAX_PLUGIN_NESTING` cannot be inspected, which `onTooDeep` reports. A native Include row is handed to
 * `includes` instead of being read as part of this tree. Plugins under a `config` DSH never indexes (see
 * `PluginListKind`) are recorded in `scan.unindexed`.
 */
function collectMcpPluginIds(document: unknown, scan: PluginScan, list: PluginList, depth = 0): void {
  if (scan.count() >= scan.limit) return;
  if (depth > MAX_PLUGIN_NESTING) {
    if (holdsEntries(document)) scan.onTooDeep();
    return;
  }
  if (Array.isArray(document)) {
    for (const entry of document) {
      if (scan.count() >= scan.limit) return;
      if (!isObject(entry)) continue;
      const id = asString(entry.id);
      const validId = id !== undefined && id.length > 0 && id.length <= MAX_PLUGIN_ID_CHARS;
      if (id !== undefined && MCP_PLUGIN_ID.test(id)) addPluginEntry(list.into, id, entry);
      else if (namesMcpClient(entry)) {
        if (!validId) scan.onAnonymous();
        addPluginEntry(list.into, id!, entry);
      } else if (validId && scan.isKnownPlugin(id!)) {
        // Later config-only patches targeting a previously declared MCP plugin id can change its effective server definition.
        addPluginEntry(list.into, id!, entry);
      }
      if (isNativeInclude(entry)) {
        if (validId) scan.includeIds.add(id!);
        scan.includes.push({ row: entry, indexed: list.indexed });
        continue;
      }
      if (validId && scan.includeIds.has(id!)) {
        scan.includes.push({ row: entry, indexed: list.indexed });
        continue;
      }
      collectEntryChildren(entry, scan, list, depth + 1);
    }
  } else if (isObject(document)) {
    collectNestedPluginContainers(document, scan, list, depth);
  }
}

/**
 * The plugin lists under one entry. `insert` is an entry list DSH indexes. A `config` list is indexed only as the children
 * of a `group: true` entry of an entry list; under a patch (a group config replacement, insert or not) or a non-group
 * entry it is not, and neither is anything a patch assigns under an object `config`.
 */
function collectEntryChildren(entry: Record<string, unknown>, scan: PluginScan, list: PluginList, depth: number): void {
  // Nothing below the top level of a composed dump has a known layer (see `PluginListKind`).
  const nested = list.kind === "dump" ? unindexedList(scan) : undefined;
  collectMcpPluginIds(entry.insert, scan, nested ?? { ...list, kind: "entries" }, depth);
  for (const key of NESTED_PLUGIN_LIST_KEYS) {
    if (key !== "insert") collectMcpPluginIds(entry[key], scan, nested ?? list, depth + 1);
  }
  const config = entry.config;
  if (Array.isArray(config)) {
    const indexedChildren = list.kind === "entries" && entry.group === true;
    collectMcpPluginIds(config, scan, indexedChildren ? list : unindexedList(scan), depth + 1);
  } else if (isObject(config)) {
    collectNestedPluginContainers(config, scan, list.kind === "entries" ? list : unindexedList(scan), depth + 1);
  }
}

/** Every layer's entry for one plugin id is kept: a later patch layer can turn an innocent entry into an alias. */
function addPluginEntry(found: Map<string, unknown[]>, id: string, entry: unknown): void {
  const entries = found.get(id);
  if (entries) entries.push(entry);
  else found.set(id, [entry]);
}

/** Follows the nested plugin lists of one object, and its `config`; an `insert` list is composed into the tree. */
function collectNestedPluginContainers(container: Record<string, unknown>, scan: PluginScan, list: PluginList, depth: number): void {
  for (const key of NESTED_PLUGIN_LIST_KEYS) {
    collectMcpPluginIds(container[key], scan, key === "insert" ? { ...list, kind: "entries" } : list, depth + 1);
  }
  if (isObject(container.config) || Array.isArray(container.config)) collectMcpPluginIds(container.config, scan, list, depth + 1);
}

/**
 * The MCP plugin ids the user's DSH configuration defines; see `readConfiguredMcpPlugins` for the sources and the
 * fail-closed rules.
 */
export async function readConfiguredMcpPluginIds(
  env: NodeJS.ProcessEnv = process.env, profile: string = DEFAULT_PROFILE, options: DshPluginSources = {},
): Promise<string[]> {
  return (await readConfiguredMcpPlugins(env, profile, "off", options)).map((plugin) => plugin.name);
}

/** Where DSH composes a run's plugin tree from, besides `$DSH_HOME`. */
export interface DshPluginSources {
  /**
   * The binary (and the script a launcher runs, if any). The DSH package found from them (symlinks resolved) is the
   * installation every bundle resolves from first, as in DSH; when none is found, `dump` composes the bundle layers.
   */
  installAnchors?: readonly string[];
  /** Absolute `--patch` overlay files the harness passes in `extra_args`, applied after every profile layer. */
  userPatches?: readonly string[];
  /** The run's working directory: DSH resolves a relative `$DSH_HOME` against it. Defaults to this process's directory. */
  cwd?: string;
  /**
   * Asks the DSH binary for the profile's bundle layers (`--dump-default-config`); its stdout, or undefined when the
   * binary could not answer. It throws (an Error whose message is the reason) when the dump is partial, e.g. DSH skipped a
   * bundle. Used only when the installation cannot be located from `installAnchors`.
   */
  dumpDefaultConfig?: (profile: string) => Promise<string | undefined>;
}

function dshRefusal(path: string, purpose: McpConfigPurpose, reason: string) {
  const lead = { off: "inherit_mcp is false", allowlist: "mcp_allowlist is set", inherit: "inherit_mcp is true" }[purpose];
  const goal = {
    off: "so its MCP plugins cannot all be switched off",
    allowlist: "so its MCP plugins outside the allowlist cannot be switched off",
    inherit: "so an agent-router MCP plugin in it cannot be excluded",
  }[purpose];
  const fix = { off: "set inherit_mcp = true for this harness or run", allowlist: "remove mcp_allowlist", inherit: "set inherit_mcp = false for this harness or run" }[purpose];
  return adapterError("SANDBOX_POLICY_VIOLATION",
    `${lead}, but the DSH config ${path} ${reason}, ${goal}. ` +
    `Repair it (valid YAML or JSON, at most ${MAX_DISABLED_MCP_PLUGINS} MCP plugins, each with an id; installed profile bundles) or ${fix}.`, false);
}

/** Every `<dir>/node_modules/<name>` from `start` up to the file system root (bounded), Node's own lookup order. */
function nodeModulesCandidates(start: string, name: string): string[] {
  const candidates: string[] = [];
  let dir = start;
  for (let level = 0; level < MAX_ANCESTOR_DIRS; level += 1) {
    candidates.push(join(dir, "node_modules", name));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return candidates;
}

/** The directory of an installed package found from `anchors` (in order), or undefined. A manifest that exists but cannot be read throws. */
async function locatePackage(name: string, anchors: readonly string[]): Promise<{ dir: string; manifest: unknown } | undefined> {
  for (const anchor of anchors) {
    for (const dir of nodeModulesCandidates(anchor, name)) {
      const text = await readOptionalConfigText(join(dir, PROFILE_MANIFEST_FILE), MAX_PACKAGE_MANIFEST_BYTES).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOTDIR") return undefined;
        throw error;
      });
      if (text !== undefined) return { dir, manifest: tryParseJson(text) };
    }
  }
  return undefined;
}

/**
 * The `bin` targets of the DSH CLI package at `dir` (package-relative, as declared; empty when it declares none), or
 * undefined when `dir/package.json` is not the DSH CLI package's manifest. A manifest that cannot be read is not one.
 */
async function readDshPackageBins(dir: string): Promise<string[] | undefined> {
  const text = await readOptionalConfigText(join(dir, PROFILE_MANIFEST_FILE), MAX_PACKAGE_MANIFEST_BYTES).catch(() => undefined);
  const manifest = text === undefined ? undefined : tryParseJson(text);
  if (!isObject(manifest) || manifest.name !== DSH_PACKAGE_NAME) return undefined;
  const declared = typeof manifest.bin === "string" ? [manifest.bin] : isObject(manifest.bin) ? Object.values(manifest.bin) : [];
  return declared.filter((bin): bin is string => typeof bin === "string" && bin.length > 0);
}

/** The real path of `path`, or its plain resolved form when it does not exist (a comparison key, never opened). */
async function comparablePath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

/**
 * What an included file expands to depends on its content (its real file) and the lexical directory its own Includes
 * resolve from, so this pair identifies one expansion: a symlink alias in the same directory repeats it, while the same
 * real file reached from another directory does not.
 */
async function expansionKey(includedFile: string): Promise<string> {
  return `${dirname(resolve(includedFile))}\0${await comparablePath(includedFile)}`;
}

/**
 * True when `resolved` (a real path) is the program of the DSH package at `dir`: it lies inside the package, not inside a
 * nested `node_modules` dependency of it, and it is one of its declared `bin` targets (`lib/bin.js` when it declares none).
 */
async function isDshPackageProgram(dir: string, bins: readonly string[], resolved: string): Promise<boolean> {
  const packageDir = await comparablePath(dir);
  const inside = relative(packageDir, resolved);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return false;
  if (inside.split(/[\\/]+/).includes("node_modules")) return false;
  // Only the package's program counts: a declared `bin` target, else DSH's own entry point; any other file of it does not.
  for (const bin of bins.length > 0 ? bins : [DSH_DEFAULT_BIN]) {
    if (await comparablePath(resolve(packageDir, bin)) === resolved) return true;
  }
  return false;
}

/** Shim variables that stand for the launcher's own directory (npm cmd-shim `sh`, `.cmd` and `.ps1` launchers). */
const LAUNCHER_DIR_VARIABLE = /^(?:\$\{?basedir\}?|%~?dp0%?|\$PSScriptRoot)(?=[\\/])/i;

/**
 * Launcher text without its comments, so a path written only in a comment (including a shell comment directly after a
 * command separator such as `;#` or `|#`) never counts as what the launcher runs.
 */
function launcherCode(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/<#[\s\S]*?#>/g, " ")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:#|\/\/|::|@?rem(?:\s|$))/i.test(line))
    .map((line) => line.replace(/(^|[\s;|&()])#.*$/, "$1").replace(/(^|\s)\/\/.*$/, "$1"))
    .join("\n");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Leading shell/shim invocation prefix: optional `exec` / `call` / `&`, optional node/shim runner (`node`, `node.exe`,
 * `%_prog%`, `"$basedir/node"`, `$exe`, etc.) with optional single-token flags (`--...` / `-...`). Rejects inert lines
 * such as `echo ...` or variable assignments so only statements that actually execute the bin match.
 */
const LAUNCHER_INVOCATION_PREFIX =
  /^\s*(?:(?:exec|call|&)\s+)*(?:["']?(?:(?:[\\/]|(?:\$\{?basedir\}?|%~?dp0%?|\$PSScriptRoot)[\\/]|[^\s"']*[\\/])?node(?:\.exe)?|%_prog%|\$?_?prog|\$exe)["']?(?:\s+-[^\s"']+)*\s+)?["']?$/i;

/**
 * True when the launcher file demonstrably invokes the DSH package at `packageDir`: an actual execution command (comments
 * removed, inert text like `echo` ignored) invokes one of the package's `bin` targets (conventional `lib/bin.js` when none
 * is declared) as an absolute path or relative to the launcher's own directory through a shim variable (`$basedir`, `%dp0%`,
 * `$PSScriptRoot`). Ambiguous launchers return false so `locateDshInstallation` falls back to `--dump-default-config`.
 */
async function launcherRunsDshPackage(launcher: string, packageDir: string, bins: readonly string[]): Promise<boolean> {
  const raw = await readOptionalConfigText(launcher, MAX_LAUNCHER_BYTES).catch(() => undefined);
  if (!raw) return false;
  const clauses = launcherCode(raw).split(/(?:\r?\n|&&|\|\||[;|&])+/);
  const launcherDir = dirname(launcher);
  for (const bin of bins.length > 0 ? bins : [DSH_DEFAULT_BIN]) {
    const binPath = bin.replace(/^\.[\\/]/, "").split(/[\\/]+/).map(escapeRegExp).join("[\\\\/]+");
    const packagePath = DSH_PACKAGE_NAME.split("/").map(escapeRegExp).join("[\\\\/]+");
    const reference = new RegExp(`([^\\s"'\`]*?)node_modules[\\\\/]+${packagePath}[\\\\/]+${binPath}(?![\\w.-])`, "g");
    const target = await comparablePath(resolve(packageDir, bin));
    for (const clause of clauses) {
      for (const match of clause.matchAll(reference)) {
        const prefix = clause.slice(0, match.index ?? 0);
        if (!LAUNCHER_INVOCATION_PREFIX.test(prefix)) continue;
        const after = clause.slice((match.index ?? 0) + match[0].length);
        if (after && !/^["']?(?:\s|$)/.test(after)) continue;
        const written = match[0].replace(LAUNCHER_DIR_VARIABLE, launcherDir);
        if (isAbsolute(written) && await comparablePath(written) === target) return true;
      }
    }
  }
  return false;
}

/**
 * The DSH package directory a binary runs, found the way npm installs it and accepted only when it is that binary's own
 * package: the binary resolved through symlinks (an npm `.bin` / global `bin` link points at `<package>/lib/bin.js`) inside
 * the package of one of its parent directories, then the npm global layouts next to a launcher (`<prefix>/bin/dsh` with
 * `<prefix>/lib/node_modules/@deepseek-ai/dsh`, and the Windows `<prefix>/dsh.cmd` with `<prefix>/node_modules/@deepseek-ai/dsh`)
 * when the launcher's text points at that package's program. Anchors are tried in order, so the script a launcher runs
 * goes before the interpreter. Undefined when no anchor is shown to run a DSH package.
 */
export async function locateDshInstallation(anchors: readonly string[]): Promise<string | undefined> {
  for (const anchor of anchors) {
    if (!isAbsolute(anchor)) continue;
    const resolved = await realpath(anchor).catch(() => undefined);
    // An anchor that does not exist runs nothing, so no package can be shown to be its installation.
    if (resolved === undefined) continue;
    let dir = dirname(resolved);
    for (let level = 0; level < MAX_INSTALL_SEARCH_LEVELS; level += 1) {
      const bins = await readDshPackageBins(dir);
      if (bins !== undefined && await isDshPackageProgram(dir, bins, resolved)) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const launchers = new Map<string, string>([[dirname(anchor), anchor], [dirname(resolved), resolved]]);
    for (const [launcherDir, launcher] of launchers) {
      for (const candidate of [
        join(launcherDir, "..", "lib", "node_modules", DSH_PACKAGE_NAME),
        join(launcherDir, "node_modules", DSH_PACKAGE_NAME),
      ]) {
        const bins = await readDshPackageBins(candidate);
        if (bins !== undefined && await launcherRunsDshPackage(launcher, candidate, bins)) return await comparablePath(candidate);
      }
    }
  }
  return undefined;
}

/**
 * The MCP plugins of the DSH tree a run composes, with every layer's entry per id (for orchestrator alias detection),
 * read from all of its layers in DSH's order: each bundle of the profile manifest (`profiles/<profile>/package.json`
 * `dsh.profile.bundles`, else the template of a shipped profile) through its `dsh.bundle.patch` files, located from the
 * DSH installation first and the profile directory second (when the installation cannot be found from the binary, DSH's
 * own `--dump-default-config` composes these bundle layers instead); the legacy profile files `profiles/<profile>.yml|.yaml`; the
 * profile root `cordis.yml` and patch `cordis.patch.yml`; the home patch `$DSH_HOME/cordis.patch.yml`; and the `--patch`
 * overlays of `extra_args` (`$DSH_HOME` defaults to `~/.dsh`). A missing file means none. Anything that exists but cannot
 * be inspected fails closed with SANDBOX_POLICY_VIOLATION: a file that is not regular, oversized, unreadable or invalid, an
 * MCP plugin entry without an id, an unsafe profile name, a malformed manifest, a bundle that cannot be located or
 * composed (in-box `@deepseek-ai/dsh-*` bundles included), a `dsh.bundle.patch` file a bundle declares but lacks, a dump
 * DSH reports as partial (a skipped bundle), plugin lists nested deeper than `MAX_PLUGIN_NESTING`, a native Include that
 * cannot be inspected, or more than `MAX_DISABLED_MCP_PLUGINS` distinct MCP plugins. Plugins inside native Include files,
 * under config lists DSH never indexes, or nested in a composed dump are returned with `unreachable` (the run's root patch
 * cannot be shown to switch them off). A relative `$DSH_HOME` is resolved against
 * `options.cwd`. `purpose` names why the plugins are read, for the refusal message.
 */
export async function readConfiguredMcpPlugins(
  env: NodeJS.ProcessEnv = process.env, profile: string = DEFAULT_PROFILE, purpose: McpConfigPurpose = "off", options: DshPluginSources = {},
): Promise<DshMcpPlugin[]> {
  const configuredHome = getEnvValue(env, "DSH_HOME");
  // DSH runs in the job's directory, so a relative $DSH_HOME names a directory under it, never under this process's.
  const home = configuredHome ? resolve(options.cwd ?? process.cwd(), configuredHome) : join(homedir(), ".dsh");
  if (!SAFE_PROFILE_FILE.test(profile)) {
    throw dshRefusal("profile name", purpose, "is not a plain file name (letters, digits, dot, dash, underscore)");
  }
  const profileDir = join(home, "profiles", profile);
  const legacyProfileDir = join(home, "profiles");
  const found = new Map<string, unknown[]>();
  /** MCP plugins inside native Include files: the run's root patch cannot reach them. */
  const included = new Map<string, unknown[]>();
  /** MCP plugins under a `config` list DSH never indexes (a group config replacement patch): the root patch cannot reach them. */
  const replaced = new Map<string, unknown[]>();
  /** MCP plugins nested below the top level of a composed dump, whose layer (indexed or a replacement patch) is unknown. */
  const unverified = new Map<string, unknown[]>();
  const rootIncludeIds = new Set<string>();
  /**
   * Every Include file looked at (by its lexical path, at most `MAX_INCLUDE_FILES`), whether it exists, the Include ids it
   * declares, and snapshots of the Include states its own file expansion produced so every consumer referencing the same
   * backing file starts with independent state before applying its own `config.patches`.
   */
  const visitedLexical = new Map<string, {
    exists: boolean;
    includeIds: Set<string>;
    namedStates: Map<string, IncludeState>;
    otherStates: IncludeState[];
  }>();
  /** The effective state of each named Include of the root tree (the last config a layer gives it), and every other Include. */
  const namedIncludes = new Map<string, IncludeState>();
  const otherIncludes: IncludeState[] = [];
  const pluginCount = () => new Set([...found.keys(), ...included.keys(), ...replaced.keys(), ...unverified.keys()]).size;
  const isKnownPlugin = (id: string) => found.has(id) || included.has(id) || replaced.has(id) || unverified.has(id);
  /**
   * `kind`: how DSH applies the layer (an entry list, or patches). `declared`: the file is named by a bundle manifest, so
   * its absence means the bundle's layer cannot be inspected.
   */
  const readLayer = async (path: string, kind: PluginListKind, layer: string = path, declared = false): Promise<void> => {
    const refuse = (reason: string) => dshRefusal(layer, purpose, reason);
    let text: string | undefined;
    try {
      text = await readOptionalConfigText(path, MAX_HOME_PATCH_BYTES);
    } catch (error) {
      throw refuse(`could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
    }
    if (text === undefined) {
      if (declared) throw refuse("is declared in dsh.bundle.patch but does not exist, so the plugins of that bundle cannot be inspected");
      return;
    }
    // DSH resolves a root-tree Include against the directory of the profile's root config (cordis.yml, or the legacy
    // profiles/<profile>.yml); the layer's own directory is tried as well.
    const bases = [...new Set([dirname(path), profileDir, legacyProfileDir])];
    await inspectIncludes(parseLayer(text, layer, { kind, into: found, indexed: true }, false, rootIncludeIds), layer, bases, 0);
  };
  /** Parses one layer into `list.into`, tracking declared Include ids inside `scopeIncludeIds`; returns its Include rows. */
  function parseLayer(
    text: string, layer: string, list: PluginList, requireList = false, scopeIncludeIds: Set<string> = rootIncludeIds,
  ): IncludeRow[] {
    const refuse = (reason: string) => dshRefusal(layer, purpose, reason);
    let document: unknown;
    try {
      document = parseYaml(text, YAML_OPTIONS);
    } catch {
      // The parser's message may quote file content, so it is not repeated.
      throw refuse("is not valid YAML");
    }
    if (requireList && !Array.isArray(document)) throw refuse("is not a plugin list");
    const scan: PluginScan = {
      // Inside an included tree everything is out of the root patch's reach already, and is reported as such.
      unindexed: list.kind === "dump" ? unverified : list.into === found ? replaced : list.into,
      limit: MAX_DISABLED_MCP_PLUGINS + 1, count: pluginCount, isKnownPlugin, includes: [], includeIds: scopeIncludeIds,
      onAnonymous: () => { throw refuse("defines an MCP plugin without a usable id"); },
      onTooDeep: () => { throw refuse(`nests plugin lists deeper than ${MAX_PLUGIN_NESTING} levels, so what they hold cannot be inspected`); },
    };
    collectMcpPluginIds(document, scan, list);
    if (pluginCount() > MAX_DISABLED_MCP_PLUGINS) throw refuse(`defines more than ${MAX_DISABLED_MCP_PLUGINS} MCP plugins`);
    return scan.includes;
  }
  /**
   * The state an Include row updates: its id's in the current Include scope (`named` — root layers for `depth === 0`, or a
   * single included tree so `config.patches` can retarget an Include declared in its backing file/`initial`), else a fresh
   * standalone state.
   */
  function includeStateOf(
    include: IncludeRow, where: string, depth: number, named: Map<string, IncludeState>,
  ): IncludeState {
    const id = asString(include.row.id);
    const trackById = (depth === 0 ? include.indexed : true) && id !== undefined && id.length > 0 && id.length <= MAX_PLUGIN_ID_CHARS;
    if (trackById) {
      const known = named.get(id);
      if (known) return known;
      const state: IncludeState = { where, unresolved: false, initial: false, disabled: false };
      named.set(id, state);
      return state;
    }
    const state: IncludeState = { where, unresolved: false, initial: false, disabled: false };
    otherIncludes.push(state);
    return state;
  }
  /**
   * Native Include rows: their backing file at `config.path` (resolved as DSH does, as a URL against the directory it is
   * included from; every such directory DSH may use is tried), `initial` entries, and `patches` are scanned into `included`,
   * nested Includes too (bounded, cycles skipped). As in cordis-plugin-include, the Include's base becomes the directory of
   * its file (the lexical path, symlinks not followed), and each included tree keeps its own `treeIncludeIds` and `treeNamed`
   * scope so an ordinary plugin in a second tree reusing an earlier Include id is never misclassified, while `config.patches`
   * discovers and retargets Include ids declared in its own backing file or `initial`. Each row's state records whether its
   * path names an existing file, checked once every layer is read. `activeChain` holds the files being expanded on this branch
   * (see `expansionKey`).
   */
  async function inspectIncludes(
    rows: readonly IncludeRow[], layer: string, bases: readonly string[], depth: number,
    activeChain: ReadonlySet<string> = new Set(), scopeNamed: Map<string, IncludeState> = namedIncludes,
  ): Promise<void> {
    for (const include of rows) {
      const where = `${layer} (native Include)`;
      const refuse = (reason: string) => dshRefusal(where, purpose, reason);
      if (depth >= MAX_INCLUDE_NESTING) throw refuse(`nests native Includes deeper than ${MAX_INCLUDE_NESTING} levels, so the included plugins cannot be inspected`);
      const { row } = include;
      const config = row.config;
      if (config !== undefined && !isObject(config)) throw refuse("has a config that is not a mapping, so what it includes cannot be inspected");
      const state = includeStateOf(include, where, depth, scopeNamed);
      // Cordis `disabled?: boolean | null`: an explicit null switches an earlier `disabled: true` back on.
      if (row.disabled === null) state.disabled = false;
      else if (typeof row.disabled === "boolean") state.disabled = row.disabled;
      if (config === undefined) continue;
      if (config.path !== undefined && (typeof config.path !== "string" || !config.path.trim())) {
        throw refuse("has a config.path that is not a non-empty string, so what it includes cannot be inspected");
      }
      // A later config replaces the earlier one as a whole.
      state.where = where;
      state.initial = Array.isArray(config.initial);
      state.unresolved = false;
      const candidates = config.path === undefined ? [] : [...new Set(includeCandidates((config.path as string).trim(), bases, refuse))];
      const innerBases = candidates.length > 0 ? [...new Set(candidates.map((candidate) => dirname(candidate)))] : bases;
      // Local Include id & state scopes for this included tree (isolated from sibling and root trees).
      const treeNamed = new Map<string, IncludeState>();
      const treeIncludeIds = new Set<string>();
      const treeOther: IncludeState[] = [];
      let exists = false;
      const existingBases: string[] = [];
      for (const candidate of candidates) {
        if (!INCLUDE_FILE_TYPES.has(extname(candidate).toLowerCase())) {
          // Non-YAML/JSON file extensions cannot be parsed by our YAML reader; refuse if such a file exists or is unreadable.
          const probe = await readOptionalConfigText(candidate, MAX_HOME_PATCH_BYTES).catch(() => "__UNREADABLE__");
          if (probe !== undefined) throw refuse(`names an included file ${candidate} whose format cannot be verified`);
          continue;
        }
        // Keyed by the lexical path: two paths to one real file resolve their own Includes from different directories.
        const lexical = resolve(candidate);
        const seen = visitedLexical.get(lexical);
        if (seen !== undefined) {
          if (seen.exists) {
            exists = true;
            existingBases.push(dirname(candidate));
            for (const id of seen.includeIds) treeIncludeIds.add(id);
            // Clone the backing file's initial Include states so this consumer evaluates its own `config.patches` independently.
            for (const [id, snapshot] of seen.namedStates) treeNamed.set(id, { ...snapshot });
            for (const snapshot of seen.otherStates) treeOther.push({ ...snapshot });
          }
          continue;
        }
        const entry = {
          exists: false,
          includeIds: new Set<string>(),
          namedStates: new Map<string, IncludeState>(),
          otherStates: [] as IncludeState[],
        };
        visitedLexical.set(lexical, entry);
        if (visitedLexical.size > MAX_INCLUDE_FILES) throw refuse(`includes more than ${MAX_INCLUDE_FILES} files`);
        let text: string | undefined;
        try {
          text = await readOptionalConfigText(candidate, MAX_HOME_PATCH_BYTES);
        } catch (error) {
          throw dshRefusal(candidate, purpose, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
        }
        if (text === undefined) continue;
        entry.exists = true;
        exists = true;
        existingBases.push(dirname(candidate));
        const key = await expansionKey(candidate);
        // The same file from the same directory is already being expanded further up this branch: a symlink cycle.
        if (activeChain.has(key)) continue;
        // An included file resolves its own Includes from its own (lexical) directory.
        const fileLayer = `included file ${candidate}`;
        const fileRows = parseLayer(text, fileLayer, { kind: "entries", into: included, indexed: false }, false, entry.includeIds);
        for (const id of entry.includeIds) treeIncludeIds.add(id);
        const fileNamed = new Map<string, IncludeState>();
        const beforeOther = otherIncludes.length;
        await inspectIncludes(fileRows, fileLayer, [dirname(candidate)], depth + 1, new Set([...activeChain, key]), fileNamed);
        for (const [id, st] of fileNamed) {
          entry.namedStates.set(id, { ...st });
          treeNamed.set(id, { ...st });
        }
        for (const st of otherIncludes.slice(beforeOther)) entry.otherStates.push({ ...st });
      }
      if (config.path !== undefined) state.unresolved = !exists;
      // Inline `initial` entries seed a missing file (also scanned conservatively so its MCP plugins and Include ids are known).
      const initialRows = parseLayer(stringify(Array.isArray(config.initial) ? config.initial : []), where,
        { kind: "entries", into: included, indexed: false }, false, treeIncludeIds);
      await inspectIncludes(initialRows, layer, innerBases, depth + 1, activeChain, treeNamed);
      // Scan `config.patches` AFTER the backing file and `initial`, so config-only patches targeting an Include id declared
      // inside that tree are discovered and resolved against that tree's lexical directory.
      const patchBases = existingBases.length > 0 ? [...new Set(existingBases)] : innerBases;
      const patchRows = parseLayer(stringify(Array.isArray(config.patches) ? config.patches : []), where,
        { kind: "patches", into: included, indexed: false }, false, treeIncludeIds);
      await inspectIncludes(patchRows, layer, patchBases, depth + 1, activeChain, treeNamed);
      otherIncludes.push(...treeNamed.values(), ...treeOther);
    }
  }

  const bundles = await profileBundles(profileDir, profile, purpose);
  const installation = bundles.length === 0 ? undefined : await locateDshInstallation(options.installAnchors ?? []);
  if (bundles.length > 0 && installation === undefined) {
    // DSH resolves bundles from its own installation first; without it the exact bundles are known only to DSH itself.
    const where = `profile ${JSON.stringify(profile)} bundle layers`;
    let dump: string | undefined;
    try {
      dump = await options.dumpDefaultConfig?.(profile);
    } catch (error) {
      // A dump that DSH reports as partial (a skipped bundle) is refused with the reason the callback gives.
      throw dshRefusal(where, purpose, `could not be composed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    if (dump === undefined) {
      throw dshRefusal(where, purpose, "could not be composed: the DSH installation was not found from the binary and " +
        `\`dsh --profile ${profile} ${DUMP_DEFAULT_CONFIG_ARG}\` did not answer, so the bundles it loads cannot be inspected`);
    }
    // The dump is the composed entry tree. It does not say which file an entry came from, so a relative Include path in it
    // has no known base, and a plugin nested in it may come from a patch DSH never indexes.
    await inspectIncludes(parseLayer(dump, where, { kind: "dump", into: found, indexed: true }, true), where, [], 0);
  }
  const bundleAnchors = installation === undefined ? undefined : [installation, profileDir];
  for (const bundle of bundleAnchors === undefined ? [] : bundles) {
    let located: Awaited<ReturnType<typeof locatePackage>>;
    try {
      // DSH's own order: the installation first, then the profile directory.
      located = await locatePackage(bundle, bundleAnchors!);
    } catch (error) {
      throw dshRefusal(`profile bundle ${JSON.stringify(bundle)}`, purpose, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
    }
    if (located === undefined) {
      throw dshRefusal(`profile bundle ${JSON.stringify(bundle)}`, purpose,
        `could not be located in the DSH installation ${installation} or the profile directory, so its plugins cannot be inspected`);
    }
    for (const file of bundlePatchFiles(located.manifest, bundle, purpose)) {
      await readLayer(resolve(located.dir, file), "patches", `bundle ${bundle} patch ${file}`, true);
    }
  }
  const layers: Array<[string, PluginListKind]> = [
    [join(legacyProfileDir, `${profile}.yml`), "entries"],
    [join(legacyProfileDir, `${profile}.yaml`), "entries"],
    [join(profileDir, PROFILE_ROOT_FILE), "entries"],
    [join(profileDir, HOME_PATCH_FILE), "patches"],
    [join(home, HOME_PATCH_FILE), "patches"],
    ...(options.userPatches ?? []).map((path): [string, PluginListKind] => [path, "patches"]),
  ];
  for (const [path, kind] of layers) await readLayer(path, kind);
  // An Include whose file does not exist loads nothing DSH would show us, unless its `initial` entries (already inspected)
  // seed it; any other unresolved path might name a file DSH finds where we did not look, so it cannot be vouched for.
  const unresolved = [...namedIncludes.values(), ...otherIncludes].find((state) => state.unresolved && !state.initial && !state.disabled);
  if (unresolved !== undefined) {
    throw dshRefusal(unresolved.where, purpose, "has a config.path that names no existing file (and no config.initial entries), so what it includes cannot be inspected");
  }
  const names = new Set([...found.keys(), ...included.keys(), ...replaced.keys(), ...unverified.keys()]);
  return [...names].map((name) => {
    const entries = [...found.get(name) ?? [], ...included.get(name) ?? [], ...replaced.get(name) ?? [], ...unverified.get(name) ?? []];
    const reason = included.has(name) ? "native_include" as const
      : replaced.has(name) ? "unindexed_config" as const
      : unverified.has(name) ? "composed_dump_unverified" as const
      : undefined;
    return { name, definition: entries.length === 1 ? entries[0] : entries, ...(reason ? { unreachable: true as const, unreachableReason: reason } : {}) };
  });
}

/** What the run knows about one native Include once every layer is read. */
interface IncludeState {
  /** The layer whose row last set its config, for the refusal message. */
  where: string;
  /** Its `config.path` names no existing file. */
  unresolved: boolean;
  /** Its config has `initial` entries, which seed a missing file. */
  initial: boolean;
  disabled: boolean;
}

/**
 * The files a native Include `config.path` may name, resolved as cordis-plugin-include does
 * (`fileURLToPath(new URL(path, ctx.baseUrl))`, the base being a directory URL): a `file:` URL rooted at `/` (`file:///x`,
 * `file:/x`) names one file (any other scheme refuses), a Windows drive or UNC path names itself (on Windows), and any
 * other reference (a relative `file:` URL such as `file:sub/x.yml`, a relative path, or one rooted at `/`, with URL
 * escapes, query and fragment) is resolved against each of `bases`. A reference that is no local file URL refuses, and
 * so does a relative one without a known base.
 */
export function includeCandidates(
  rawPath: string,
  bases: readonly string[],
  refuse: (reason: string) => unknown,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const windows = platform === "win32";
  const toPath = (url: URL): string => {
    if (url.protocol !== "file:") throw refuse("names a path that does not resolve to a local file");
    try {
      return fileURLToPath(url, { windows });
    } catch {
      throw refuse("names a path that does not resolve to a local file");
    }
  };
  if (windows && (/^[a-zA-Z]:[\\/]/.test(rawPath) || /^[\\/]{2}[^\\/]/.test(rawPath))) {
    return [toPath(pathToFileURL(rawPath, { windows }))];
  }
  // A scheme has two or more characters, so a one-letter drive (`C:`) is never read as one; off Windows it resolves below.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(rawPath)) {
    if (!/^file:/i.test(rawPath)) throw refuse("names a path that is not a local file");
    // Only `file://...` (with authority) ignores a known base everywhere; single-slash `file:/...` resolves against known
    // bases (preserving a UNC base hostname or inheriting the Windows base drive) and falls back to standalone parsing only
    // when no base is available (on POSIX or with an explicit Windows drive `file:/E:/...`).
    if (/^file:\/\//i.test(rawPath) || (bases.length === 0 && /^file:\//i.test(rawPath) && (!windows || /^file:\/[a-zA-Z]:[\\/]/i.test(rawPath)))) {
      let url: URL;
      try {
        url = new URL(rawPath);
      } catch {
        throw refuse("names a path that is not a valid URL");
      }
      return [toPath(url)];
    }
    if (bases.length === 0) throw refuse("names a relative file URL, and the directory it is resolved from is not known");
  } else if (bases.length === 0) {
    throw refuse("names a relative path, and the directory it is resolved from is not known");
  }
  return bases.map((base) => {
    let url: URL;
    try {
      url = new URL(rawPath, pathToFileURL(base, { windows }).href.replace(/\/?$/, "/"));
    } catch {
      throw refuse("names a path that is not a valid URL reference");
    }
    return toPath(url);
  });
}

/**
 * One MCP plugin of a DSH tree; `unreachable` when (also) defined where the run's root patch cannot reach it: inside a
 * native Include file (`native_include`), under a `config` list DSH never indexes (`unindexed_config`), or nested below
 * the top level of a composed `--dump-default-config` tree, which does not show that DSH indexes it (`composed_dump_unverified`).
 */
export type DshMcpPlugin = ConfiguredMcpServer & {
  unreachable?: true;
  unreachableReason?: "native_include" | "unindexed_config" | "composed_dump_unverified";
};

/**
 * The bundle list of a profile: `dsh.profile.bundles` of its manifest, else (no manifest yet) the template DSH initializes
 * a shipped profile from. A manifest that cannot be read or holds a malformed list refuses the run.
 */
async function profileBundles(profileDir: string, profile: string, purpose: McpConfigPurpose): Promise<readonly string[]> {
  const path = join(profileDir, PROFILE_MANIFEST_FILE);
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_PACKAGE_MANIFEST_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw dshRefusal(path, purpose, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined) return Object.hasOwn(PROFILE_TEMPLATE_BUNDLES, profile) ? PROFILE_TEMPLATE_BUNDLES[profile] : [];
  const manifest = tryParseJson(text);
  if (!isObject(manifest)) throw dshRefusal(path, purpose, "is not a JSON object");
  const dsh = manifest.dsh;
  const profileField = isObject(dsh) ? dsh.profile : undefined;
  const bundles = isObject(profileField) ? profileField.bundles : undefined;
  if (bundles === undefined) return [];
  if (!Array.isArray(bundles) || bundles.length > MAX_PROFILE_BUNDLES
      || !bundles.every((name) => typeof name === "string" && name.length <= MAX_NPM_PACKAGE_NAME_CHARS && NPM_PACKAGE_NAME.test(name))) {
    throw dshRefusal(path, purpose, `has a dsh.profile.bundles entry that is not a list of at most ${MAX_PROFILE_BUNDLES} package names`);
  }
  return bundles as string[];
}

/** The patch files a bundle declares (`dsh.bundle.patch`, a path or a list); a package without `dsh.bundle` is skipped by DSH. */
function bundlePatchFiles(manifest: unknown, bundle: string, purpose: McpConfigPurpose): string[] {
  const where = `profile bundle ${JSON.stringify(bundle)}`;
  if (!isObject(manifest)) throw dshRefusal(where, purpose, "has a package.json that is not a JSON object");
  const dsh = manifest.dsh;
  const declaration = isObject(dsh) ? dsh.bundle : undefined;
  if (declaration === undefined) return [];
  if (!isObject(declaration)) throw dshRefusal(where, purpose, "has a dsh.bundle entry that is not an object");
  const files = typeof declaration.patch === "string" ? [declaration.patch] : declaration.patch;
  if (files === undefined) return [];
  if (!Array.isArray(files) || files.length > MAX_BUNDLE_PATCH_FILES || !files.every((file) => typeof file === "string" && file.length > 0)) {
    throw dshRefusal(where, purpose, `declares dsh.bundle.patch that is not a path or a list of at most ${MAX_BUNDLE_PATCH_FILES} paths`);
  }
  return files as string[];
}

/** The `--patch` overlay files of `extra_args` (`--patch <file>` or `--patch=<file>`), resolved against the run's directory. */
function userPatchFiles(userArgs: readonly string[], cwd: string): string[] {
  const files: string[] = [];
  for (let index = 0; index < userArgs.length; index += 1) {
    const arg = userArgs[index];
    if (!PATCH_ARG.test(arg)) continue;
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : userArgs[index + 1];
    if (!arg.includes("=")) index += 1;
    if (value === undefined || value.trim() === "") {
      throw mcpPolicyViolation(`${LABEL} extra_args has a --patch without a file, so the plugins it would load cannot be inspected.`);
    }
    files.push(resolve(cwd, value));
  }
  if (files.length > MAX_USER_PATCH_FILES) {
    throw mcpPolicyViolation(`${LABEL} extra_args passes ${files.length} --patch files; at most ${MAX_USER_PATCH_FILES} can be inspected.`);
  }
  return files;
}

/** `extra_args` without its `--patch <file>` / `--patch=<file>` pairs, which `buildInvocation` places before `--json`. */
function withoutPatchArgs(userArgs: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < userArgs.length; index += 1) {
    const arg = userArgs[index];
    if (!PATCH_ARG.test(arg)) kept.push(arg);
    else if (!arg.includes("=")) index += 1;
  }
  return kept;
}

/**
 * DSH reports every bundle it leaves out of a profile tree as `dsh: skipping profile bundle "<name>": <reason>` on stderr
 * (dsh-app-boot 0.2.2-rc.1 `reportSkippedBundles`), and still prints the rest of the tree.
 */
const SKIPPED_BUNDLE_LINE = /^(?:[^\s:]+:\s*)?skipping profile bundle\b[ \t]*("(?:[^"\\\r\n]|\\.)*")?/gim;
const MAX_REPORTED_SKIPPED_BUNDLES = 8;

/**
 * The bundles a dump's output reports as skipped (their names when they are plain package names, else a placeholder), or
 * an empty list. The reason DSH gives is never repeated: it may quote paths or file content.
 */
function skippedBundlesOf(output: string): string[] {
  const names: string[] = [];
  for (const match of output.matchAll(SKIPPED_BUNDLE_LINE)) {
    const quoted = match[1] === undefined ? undefined : parseJsonString(match[1]);
    const plain = quoted !== undefined && quoted.length <= MAX_NPM_PACKAGE_NAME_CHARS && NPM_PACKAGE_NAME.test(quoted);
    names.push(plain ? JSON.stringify(quoted) : "an unnamed bundle");
  }
  return names;
}

/** The value of a JSON string literal (`"..."`), or undefined when it is not one. */
function parseJsonString(literal: string): string | undefined {
  try {
    const value: unknown = JSON.parse(literal);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs `<dsh> --profile <profile> --dump-default-config` with the job's environment and directory: the bundle layers DSH
 * itself composes (no user layer, no overlays). Undefined on any failure (spawn error, timeout, non-zero exit, oversized
 * output). A dump in which DSH reports a skipped bundle (on stderr or stdout) is partial and throws: the bundle may load
 * in the real run, where its plugins would go unchecked. The output is only parsed in memory and never reported.
 */
async function dumpDefaultConfig(
  launch: { command: string; prefixArgs: readonly string[] }, profile: string, input: Pick<BuildInvocationInput, "env" | "cwd">,
): Promise<string | undefined> {
  const result = await execProbe(launch.command, [...launch.prefixArgs, "--profile", profile, DUMP_DEFAULT_CONFIG_ARG], DUMP_TIMEOUT_MS, {
    env: input.env, cwd: input.cwd, outputLimitBytes: MAX_DUMP_BYTES, raw: true,
  });
  if (!result.ok || !result.stdout.trim()) return undefined;
  const skipped = [...new Set([...skippedBundlesOf(result.stderr), ...skippedBundlesOf(result.stdout)])];
  if (skipped.length > 0) {
    const listed = skipped.slice(0, MAX_REPORTED_SKIPPED_BUNDLES).join(", ") + (skipped.length > MAX_REPORTED_SKIPPED_BUNDLES ? ", ..." : "");
    throw new Error(`\`dsh --profile ${profile} ${DUMP_DEFAULT_CONFIG_ARG}\` skipped profile bundle(s) ${listed}, so the dump is ` +
      "partial and the plugins of the bundles the run loads cannot be inspected");
  }
  return result.stdout;
}

/** An allowlist entry names a DSH MCP plugin by its server name (`github`) or by its full plugin id (`mcp-github`). */
function allowlistNamesPlugin(allowed: string, pluginId: string): boolean {
  return allowed === pluginId || `mcp-${allowed}` === pluginId;
}

/**
 * The MCP plugin ids this run switches off. Readonly and `inherit_mcp = false` switch every MCP plugin off; an allowlist
 * keeps only the named plugins; a full inherit still switches the orchestrator plugin and any alias of it off. Every policy
 * reads the whole plugin tree fail closed (bundles and overlays included): a plugin that cannot be inspected might be the
 * orchestrator. The built-in `mcp-orchestrator` plugin is always off; `mcp-resources` is off unless MCP is inherited or
 * allowlisted.
 */
async function disabledMcpPluginIds(
  input: BuildInvocationInput, profile: string, warnings: string[], sources: DshPluginSources,
): Promise<string[]> {
  const policy = mcpRunPolicy(input);
  const plugins = await readConfiguredMcpPlugins(input.env, profile, policy.kind, sources);
  if (policy.kind === "off") {
    assertReachable(plugins, plugins.map((plugin) => plugin.name), policy.kind);
    return [...new Set<string>([...BUILTIN_MCP_PLUGINS, ...plugins.map((plugin) => plugin.name)])];
  }
  const allowlist = policy.kind === "allowlist" ? policy.names : undefined;
  const selection = selectMcpServers(LABEL, plugins, allowlist, allowlistNamesPlugin);
  assertReachable(plugins, selection.disable, policy.kind);
  warnings.push(...missingAllowlistWarning(LABEL, selection.missing.filter((name) => !BUILTIN_MCP_PLUGINS.some((id) => allowlistNamesPlugin(name, id)))));
  const builtinsOff = BUILTIN_MCP_PLUGINS.filter((id) =>
    isOrchestratorMcpServerName(id) || (allowlist !== undefined && !allowlist.some((name) => allowlistNamesPlugin(name, id))));
  return [...new Set<string>([...builtinsOff, ...selection.disable])];
}

/** Refuses a run that must switch off a plugin its root patch cannot reach (inside a native Include file or an unindexed config list). */
function assertReachable(plugins: readonly DshMcpPlugin[], disable: readonly string[], purpose: McpConfigPurpose): void {
  const unreachable = plugins.filter((plugin) => plugin.unreachable && disable.includes(plugin.name));
  if (unreachable.length === 0) return;
  const listed = (reason: DshMcpPlugin["unreachableReason"]) =>
    unreachable.filter((plugin) => plugin.unreachableReason === reason).map((plugin) => JSON.stringify(plugin.name)).join(", ");
  const reasons = [
    listed("native_include") && `has MCP plugin(s) ${listed("native_include")} inside a native Include file, which keeps its own patch index that the run's patch cannot reach`,
    listed("unindexed_config") && `has MCP plugin(s) ${listed("unindexed_config")} inside a group config replacement patch (or the config list of an entry that is not a group), which DSH never indexes, so the run's patch cannot reach them`,
    listed("composed_dump_unverified") && `has MCP plugin(s) ${listed("composed_dump_unverified")} nested in a group of the composed ${DUMP_DEFAULT_CONFIG_ARG} tree, which does not show whether a group config replacement patch DSH never indexes put them there, so the run's patch cannot be shown to reach them`,
  ].filter(Boolean);
  throw dshRefusal("tree", purpose, reasons.join("; and "));
}

export class DshAdapter implements CliAdapter {
  readonly driver = "dsh" as const;
  readonly securityGuarantees: Record<RunMode, SecurityGuarantee> = {
    readonly: "os_sandbox",
    write: "os_sandbox",
  };
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "host_readable", shell: "readonly_sandboxed", host_secrets_readable: true, verified: "flags" },
    write: { read_scope: "host_readable", shell: "workspace_sandboxed", host_secrets_readable: true, verified: "flags" },
  };
  /** Instructions and skills load as usual; subagent plugins are clamped by the patch; MCP plugins are filtered by id in write mode. */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "native", skills: "native", native_subagents: "enforced_clamp", mcp_isolation: "enforced" },
    write: { instructions: "native", skills: "native", native_subagents: "enforced_clamp", mcp_isolation: "selective_allowlist" },
  };

  mapEffort(effort: string): string {
    return mapEffortWith(EFFORT_SYNONYMS, effort);
  }

  async probe(harnessId: string, harness: HarnessConfig, options: { timeoutMs?: number } = {}): Promise<HarnessHealth> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const base = { harnessId, harness, driver: this.driver, securityGuarantees: this.securityGuarantees, executionEnvelopes: this.executionEnvelopes };
    const binary = await probeBinaryAndVersion(base, timeoutMs);
    if (binary.health) return binary.health;
    return healthNow(base, {
      installed: true,
      binary_path: binary.binaryPath,
      version: binary.version,
      auth_status: "unknown",
      note: "DeepSeek Harness has no standalone auth-status command; credentials are validated when a job runs.",
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    const nativeEffort = this.mapEffort(input.effort);
    const userArgs = input.harness.extra_args ?? [];
    assertSandboxExtraArgs(LABEL, userArgs, {
      mode: input.mode,
      allowUnsandboxedWrite: input.allowUnsandboxedWrite,
      readonlyForbidden: FORBIDDEN_SANDBOX_ARGS,
      writeForbidden: FORBIDDEN_SANDBOX_ARGS,
    });
    const launch = requireLaunch(input.harness.binary);
    // Only fixed, allowlisted patch entries are emitted; values are serialized by the YAML library.
    const patchEntries: Array<Record<string, unknown>> = [
      {
        id: "agent-default-model",
        config: {
          provider: input.model.cli_provider ?? input.harness.default_upstream_provider ?? DEFAULT_UPSTREAM_PROVIDER,
          model: input.model.cli_model,
          ...(isExplicitEffort(nativeEffort) ? { reasoningEffort: nativeEffort } : {}),
        },
      },
    ];
    if (input.systemContext) {
      patchEntries.push({
        id: "system-prompt",
        config: {
          personaPrefix: "You are a coding agent powered by the {{model}} model.",
          personaSuffix: input.systemContext,
        },
      });
    }
    const warnings: string[] = [];
    // The plugins are inspected for `harness.profile`; a later `--profile` would load another profile's plugins instead.
    if (userArgs.some((arg) => PROFILE_ARG.test(arg))) {
      throw mcpPolicyViolation(
        `${LABEL} extra_args cannot switch --profile: the run checks the MCP plugins of the configured profile, and another ` +
        "profile's plugins would load unchecked. Set harnesses.<id>.profile instead.",
      );
    }
    const userPatches = userPatchFiles(userArgs, input.cwd);
    const profile = input.harness.profile ?? DEFAULT_PROFILE;
    const sources: DshPluginSources = {
      // The script a launcher runs (`node <script>`) names the installation; the interpreter itself only comes second.
      installAnchors: [...launch.prefixArgs.slice(0, 1), launch.command],
      userPatches,
      cwd: input.cwd,
      dumpDefaultConfig: (name) => dumpDefaultConfig(launch, name, input),
    };
    // Readonly never loads MCP, whatever inherit_mcp or an allowlist says: every MCP plugin goes off there.
    for (const id of await disabledMcpPluginIds(input, profile, warnings, sources)) {
      patchEntries.push({ id, disabled: true });
    }
    patchEntries.push(...nativeSubagentPatches(input.nativeSubagents));
    const patchPath = await writePrivateFile(input.jobDir, PATCH_FILE, stringify(patchEntries));

    // The dsh launcher parses only its own flags (`--profile`, `--patch`, ...) and hands everything from the first token it
    // does not know (`--json`) to the booted app, so every overlay must come before `--json` or DSH never applies it.
    // Overlays apply in argv order: the user's overlays first, then the policy patch, so none of them can switch a plugin
    // back on that this run keeps off, or lift the subagent clamp.
    const args = [
      "--profile", profile,
      ...userPatches.flatMap((file) => ["--patch", file]),
      "--patch", patchPath,
      "--json",
      "--permission-mode", input.mode === "readonly" ? "read-only" : "workspace-write",
      "--approval-policy", "never",
      ...withoutPatchArgs(userArgs),
      "-",
    ];

    return {
      command: launch.command,
      args: [...launch.prefixArgs, ...args],
      stdin: input.prompt,
      outputMode: args.includes("--json") ? "streaming" : "buffered",
      tempFiles: [patchPath],
      warnings,
      nativeEffort,
    };
  }

  createStreamParser(options?: StreamParserOptions): AdapterStreamParser {
    return new DshStreamParser(options?.extraSecrets);
  }
}
