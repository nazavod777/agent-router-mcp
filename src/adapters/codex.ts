import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { HarnessConfig } from "../config/schema.js";
import { redactSecrets } from "../logging.js";
import { ProgressTracker } from "../runtime/checkpoint.js";
import { getEnvValue } from "../runtime/guard.js";
import { truncateUtf8 } from "../runtime/output.js";
import type { NormalizedActionEvent } from "../runtime/stuck-detector.js";
import type { EcosystemEnvelope, ExecutionEnvelope, HarnessHealth, LiveProgressStats, ProgressCheckpoint, RunMode, SecurityGuarantee, UsageStats } from "../types.js";
import { missingAllowlistWarning, mcpRunPolicy, selectMcpServers, type ConfiguredMcpServer, type McpConfigPurpose } from "./mcp-policy.js";
import { BoundedMessages, assertSandboxExtraArgs } from "./parsers.js";
import {
  BoundedLines,
  configOverrideValues,
  CODEX_FORBIDDEN_SANDBOX_ARGS as FORBIDDEN_SANDBOX_ARGS,
  DEFAULT_PROBE_TIMEOUT_MS,
  adapterError,
  asNumber,
  asString,
  classifiedFailure,
  compactUsage,
  contentRefusalKind,
  degradedOrParseError,
  execProbe,
  harnessLookup,
  exitedCleanly,
  healthNow,
  isForbiddenSandboxConfigOverride,
  isObject,
  isExplicitEffort,
  looksLikeContentRefusal,
  mapEffortWith,
  PARSER_BUFFER_LIMIT_BYTES,
  probeBinaryAndVersion,
  readOptionalConfigText,
  resolveBinary,
  requireLaunch,
  unwrapLauncher,
  streamWarnings,
  tryParseJson,
  writePrivateFile,
  type JsonObject,
} from "./probe-utils.js";
export { isForbiddenSandboxConfigOverride };
import {
  actionOutcomeSignature,
  BoundedEventQueue,
  type AdapterStreamParser,
  type AssistantTurnEvent,
  type BuildInvocationInput,
  type BuiltInvocation,
  type CliAdapter,
  type FinishParseInput,
  type ParsedAdapterResult,
  type StreamParserOptions,
} from "./types.js";

const LABEL = "Codex CLI";
const LAST_MESSAGE_FILE = "codex-last-message.txt";
const OUTPUT_SCHEMA_FILE = "output-schema.json";
/** Only the end of a failed command's output is kept for its error signature: that is where the error usually is. */
const ERROR_OUTPUT_TAIL_CHARS = 400;
/** A command line can be long; the stall detector only needs enough of it to tell two actions apart. */
const MAX_ACTION_TARGET_BYTES = 512;
const EFFORT_SYNONYMS: Record<string, string> = {
  off: "none",
  "extra-high": "xhigh",
  "x-high": "xhigh",
  maximum: "max",
};
const AGENT_MESSAGE_TYPES = new Set(["agent_message", "assistant_message"]);
/** Sandbox and approval flags (refused in readonly mode always, in write mode unless unsandboxed writes are allowed), long and short (`-s`, `-a`, `-C` also take an attached value); `-c` overrides are checked separately. */
/** The Codex config is a small TOML file; anything bigger is not read. */
const MAX_CODEX_CONFIG_BYTES = 1024 * 1024;
const MAX_DISABLED_MCP_SERVERS = 64;
const MAX_MCP_SERVER_NAME_CHARS = 128;
const BARE_TOML_KEY = /^[A-Za-z0-9_-]+$/;
/** Failures to read the credential store say nothing about whether the user is logged in. */
const STORAGE_ERROR_PATTERN = /keyring|keychain|credential\s+store|auth\.json|permission\s+denied|EACCES|EPERM|EIO|ENOENT|ENOSPC|I\/O\s+error|(?:failed|unable|cannot|could\s+not)\s+(?:to\s+)?(?:read|load|open|access|decrypt)/i;
/** Earlier transient errors are context only; their summary in a warning stays short. */
const MAX_TRANSIENT_WARNING_BYTES = 2_048;
/** Config-load failures say nothing about the login; the status command could not even read its settings. */
const UNREADABLE_CONFIG_PATTERN = /config\.toml|error\s+(?:loading|reading|parsing)\s+config|(?:failed|unable)\s+to\s+(?:load|read|parse)\s+config|invalid\s+(?:config|toml)/i;

function codexUsage(usage: JsonObject): UsageStats | undefined {
  return compactUsage({
    input_tokens: asNumber(usage.input_tokens),
    cached_input_tokens: asNumber(usage.cached_input_tokens),
    output_tokens: asNumber(usage.output_tokens),
  });
}

function errorMessageOf(event: JsonObject): string {
  if (isObject(event.error)) return asString(event.error.message) ?? JSON.stringify(event.error);
  return asString(event.message) ?? asString(event.error) ?? "unknown error";
}

/** Most distinct config notices kept as warnings per job. */
const MAX_CONFIG_NOTICES = 4;
/** The recorded Codex notice about the legacy `[features].multi_agent` flag, shortest accepted form first. */
const MULTI_AGENT_DEPRECATION_SENTENCES: readonly string[] = [
  "[features].multi_agent is deprecated.",
  "It still controls the V1 fallback.",
];
const MULTI_AGENT_DEPRECATION_TAIL =
  "[agents].enabled = false disables subagent tools even when the model selects a subagent version, unless [features].multi_agent_v2 is enabled.";
const KNOWN_MULTI_AGENT_NOTICES: ReadonlySet<string> = new Set([
  MULTI_AGENT_DEPRECATION_SENTENCES.join(" "),
  [...MULTI_AGENT_DEPRECATION_SENTENCES, MULTI_AGENT_DEPRECATION_TAIL].join(" "),
]);

/**
 * True only when the WHOLE message is the recorded deprecation notice Codex prints about the legacy `[features].multi_agent`
 * setting (backticks and whitespace layout ignored). Any extra sentence, HTTP 429, or login/auth error makes it a real error.
 */
export function isCodexConfigNotice(message: string): boolean {
  return KNOWN_MULTI_AGENT_NOTICES.has(normalizeConfigNotice(message));
}

/** Backticks dropped and whitespace collapsed: two printings of one notice compare equal. */
function normalizeConfigNotice(message: string): string {
  return message.replaceAll("`", "").replace(/\s+/g, " ").trim();
}

/**
 * The one diagnostic identity of the `[features].multi_agent` deprecation: its short and long printings are the same
 * notice, so both count under this id.
 */
export const CODEX_MULTI_AGENT_NOTICE_ID = "codex.features.multi_agent.deprecated";

/** The stable diagnostic id of a known Codex config notice, or undefined for anything else. */
export function codexConfigNoticeId(message: string): string | undefined {
  return isCodexConfigNotice(message) ? CODEX_MULTI_AGENT_NOTICE_ID : undefined;
}

/** Most distinct (config fingerprint, notice id) pairs the process-wide registry keeps; the oldest pair is dropped first. */
const MAX_CONFIG_NOTICE_ENTRIES = 16;

/** One known Codex config notice as seen by this process, for `doctor` and other health views. */
export interface CodexConfigNoticeHealth {
  /** The notice's stable diagnostic id (`CODEX_MULTI_AGENT_NOTICE_ID`), shared by all its printings. */
  id: string;
  /** Which Codex config the notice is about: `config:<path of config.toml>`. */
  fingerprint: string;
  /** The longest printing seen, normalized, redacted and clipped. */
  notice: string;
  /** How many Codex jobs of this process printed it. */
  occurrences: number;
}

/**
 * Known config notices (the `[features].multi_agent` deprecation) per config fingerprint. Codex prints the notice on every
 * run while the user's config keeps the legacy key; it is never a job warning, only counted here for health views
 * (`doctor` reads the config file itself as well). Bounded; insertion order is age.
 */
const configNoticeRegistry = new Map<string, CodexConfigNoticeHealth>();

/** Counts one job's sighting of a known notice under its id; the longest printing is kept as the example text. */
function recordConfigNotice(fingerprint: string, id: string, notice: string): void {
  const key = `${fingerprint}\u0000${id}`;
  const existing = configNoticeRegistry.get(key);
  if (existing) {
    existing.occurrences += 1;
    if (notice.length > existing.notice.length) existing.notice = notice;
    return;
  }
  configNoticeRegistry.set(key, { id, fingerprint, notice, occurrences: 1 });
  while (configNoticeRegistry.size > MAX_CONFIG_NOTICE_ENTRIES) {
    const oldest = configNoticeRegistry.keys().next();
    if (oldest.done) break;
    configNoticeRegistry.delete(oldest.value);
  }
}

/** Known Codex config notices seen by this process, oldest first; copies, so callers cannot change the registry. */
export function codexConfigNoticeHealth(): CodexConfigNoticeHealth[] {
  return [...configNoticeRegistry.values()].map((entry) => ({ ...entry }));
}

/** Forgets every recorded config notice (tests, or a health view that starts over). */
export function resetCodexConfigNotices(): void {
  configNoticeRegistry.clear();
}

/** The fingerprint config notices are deduplicated by: the Codex config file they are about. */
export function codexConfigNoticeFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  return `config:${codexConfigPath(env)}`;
}

/** Punctuation and symbols at either end of a word (`risk.`, `error:`, `(attempt`); inner ones such as `1.5` stay. */
const EDGE_PUNCTUATION = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

/** A minus sign (ASCII or U+2212) directly before a digit, after any other leading punctuation: `-1`, `(-1`, `−2`. */
const LEADING_NUMBER_SIGN = /^[\p{P}\p{S}]*?[-−](?=\d)/u;

/** One refusal word without its edge punctuation; the minus sign of a negative number is part of the number and stays. */
function refusalWord(word: string): string {
  const bare = word.replace(EDGE_PUNCTUATION, "");
  return bare !== "" && LEADING_NUMBER_SIGN.test(word) ? `-${bare}` : bare;
}

/**
 * A refusal message reduced to the words that identify it: lower case, no quotes or backticks, and no punctuation at the
 * edge of a word, so line breaks, spacing and a final period never matter but `rule 1`, `rule 10` and `rule -1` stay
 * different words.
 */
function refusalTokens(message: string): string[] {
  return message.toLowerCase().replace(/[`"']/g, "").split(/\s+/)
    .map(refusalWord)
    .filter((word) => word !== "");
}

/** True when `needle` is a non-empty run of whole consecutive words of `haystack`. */
function containsWordRun(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((word, offset) => haystack[start + offset] === word)) return true;
  }
  return false;
}

/**
 * The earlier transient errors worth a warning next to a terminal failure. Codex reports one refusal as an `error` event
 * and again as `turn.failed` (or only on stderr after a generic `turn.failed`), so a transient refusal is dropped as an
 * echo only when it IS the terminal refusal: its words equal a terminal refusal's, or appear as a whole run of words inside
 * one (the terminal message wraps the same flag text). A refusal of the same kind with a different message, and every
 * other transient error, stays.
 */
function transientWithoutRefusalEcho(transient: readonly string[], terminalEvidence: readonly string[]): readonly string[] {
  const terminalRefusals = terminalEvidence.filter(looksLikeContentRefusal).map((text) => ({ words: refusalTokens(text), kind: contentRefusalKind(text) }));
  if (terminalRefusals.length === 0) return transient;
  return transient.filter((message) => {
    if (!looksLikeContentRefusal(message)) return true;
    const words = refusalTokens(message);
    const kind = contentRefusalKind(message);
    return !terminalRefusals.some((terminal) => terminal.kind === kind && containsWordRun(terminal.words, words));
  });
}

/** First Codex release whose `-c agents.enabled=false` switches subagents off; earlier ones know only `features.multi_agent`. */
const AGENTS_ENABLED_MIN_VERSION: readonly [number, number, number] = [0, 160, 0];

export interface CodexVersion {
  core: [number, number, number];
  /** Prerelease tag (`alpha.1` in `0.160.0-alpha.1`); a prerelease sorts before its own release. */
  prerelease?: string;
}

/** The `major.minor.patch[-prerelease]` in a `codex --version` line, or undefined when there is none. */
export function parseCodexVersionFull(text: string | undefined): CodexVersion | undefined {
  const match = text === undefined ? null : /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(text);
  if (!match) return undefined;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], ...(match[4] ? { prerelease: match[4] } : {}) };
}

/** The `major.minor.patch` triple in a `codex --version` line, or undefined when there is none. */
export function parseCodexVersion(text: string | undefined): [number, number, number] | undefined {
  return parseCodexVersionFull(text)?.core;
}

/** True when the version is known and strictly older than `minimum`; `0.160.0-alpha.1` is older than `0.160.0`. */
export function codexVersionBelow(version: string | undefined, minimum: readonly [number, number, number]): boolean {
  const parsed = parseCodexVersionFull(version);
  if (!parsed) return false;
  for (let index = 0; index < minimum.length; index += 1) {
    if (parsed.core[index] !== minimum[index]) return parsed.core[index] < minimum[index];
  }
  return parsed.prerelease !== undefined;
}

/** True unless the version is known and strictly older than 0.160.0; an unknown version is treated as modern. */
export function codexSupportsAgentsEnabled(version: string | undefined): boolean {
  return !codexVersionBelow(version, AGENTS_ENABLED_MIN_VERSION);
}

/** Most binaries whose probed version is remembered; the oldest entry is dropped first. */
const MAX_PROBED_VERSIONS = 32;
/** Versions seen by `probe`, per resolved binary path, so `buildInvocation` can pick the right off-switch without another process. */
const probedVersions = new Map<string, string>();

/** Remembers (or, when the version is unknown, forgets) the version probed for one binary; bounded, oldest first. */
function rememberProbedVersion(binaryPath: string, version: string | undefined): void {
  probedVersions.delete(binaryPath);
  if (version === undefined) return;
  probedVersions.set(binaryPath, version);
  while (probedVersions.size > MAX_PROBED_VERSIONS) {
    const oldest = probedVersions.keys().next();
    if (oldest.done) break;
    probedVersions.delete(oldest.value);
  }
}

const MAX_FILE_CHANGES_PER_EVENT = 10;
const MAX_OPEN_ITEMS = 128;
/** Codex items that are real model work but neither a tool call nor an assistant message. */
const NON_TOOL_ACTIVITY_TYPES: ReadonlySet<string> = new Set(["reasoning", "web_search", "todo_list"]);
/** Codex items whose success changes files; commands are told apart by their output hash instead. */
const MUTATING_ITEM_TYPES: ReadonlySet<string> = new Set(["file_change"]);

/** Name and safe target of a tool-like Codex item; command output and file contents are never read. */
function toolOfItem(item: JsonObject, itemType: string): Array<{ tool: string; target?: string }> {
  if (itemType === "command_execution") return [{ tool: "shell", target: asString(item.command) }];
  if (itemType === "mcp_tool_call") {
    const server = asString(item.server);
    const tool = asString(item.tool) ?? "mcp_tool";
    return [{ tool: server ? `${server}.${tool}` : tool }];
  }
  if (itemType === "file_change" && Array.isArray(item.changes)) {
    return item.changes.filter(isObject).slice(0, MAX_FILE_CHANGES_PER_EVENT)
      .map((change) => ({ tool: asString(change.kind) ? `file_${asString(change.kind)}` : "file_change", target: asString(change.path) }));
  }
  return [];
}

/** A single-step item is correlated by its id; the steps of a multi-file change get an index suffix. */
function stepCorrelationId(itemId: string, index: number, stepCount: number): string {
  return stepCount === 1 ? itemId : `${itemId}#${index}`;
}

function itemSucceeded(item: JsonObject, itemType: string): boolean {
  if (itemType === "command_execution" && typeof item.exit_code === "number") return item.exit_code === 0;
  return asString(item.status) !== "failed";
}

/** The text a completed item's outcome is compared by: a failed command's exit code and output tail, a tool's error or result. */
function itemOutcomeText(item: JsonObject, itemType: string, ok: boolean): string {
  if (itemType === "command_execution") {
    const output = asString(item.aggregated_output) ?? "";
    if (ok) return output;
    const exit = typeof item.exit_code === "number" ? `exit ${item.exit_code}` : "failed";
    return `${exit}: ${output.slice(-ERROR_OUTPUT_TAIL_CHARS)}`;
  }
  if (itemType === "mcp_tool_call") {
    if (!ok) return isObject(item.error) ? asString(item.error.message) ?? "mcp tool failed" : asString(item.error) ?? "mcp tool failed";
    return item.result === undefined ? "" : JSON.stringify(item.result);
  }
  return ok ? "" : asString(item.status) ?? "failed";
}

class CodexStreamParser implements AdapterStreamParser {
  private readonly tracker: ProgressTracker;
  /** Item id -> number of steps recorded at start, so a completion ends those steps instead of adding new ones. */
  private readonly openItems = new Map<string, number>();
  private readonly rawText = new BoundedLines();
  private structuredEvents = 0;
  private turnCompleted = false;
  private usage?: UsageStats;
  private lastAgentMessage = "";
  private readonly terminalErrors = new BoundedMessages();
  private readonly transientErrors = new BoundedMessages();
  /** Ids of the known config notices (deprecations) this job printed; never errors, never job warnings. */
  private readonly configNotices = new Set<string>();
  private readonly actionEvents = new BoundedEventQueue<NormalizedActionEvent>();
  private readonly assistantTurns = new BoundedEventQueue<AssistantTurnEvent>();
  /** A tool item started or finished since the last reported assistant turn. */
  private toolSinceTurn = false;
  /** Count of successful file edits, used as each edit's revision so distinct edits never look like one repeated action. */
  private editSeq = 0;

  constructor(extraSecrets: string[] = [], private readonly noticeFingerprint = codexConfigNoticeFingerprint()) {
    this.tracker = new ProgressTracker(extraSecrets);
  }

  drainActionEvents(): NormalizedActionEvent[] {
    return this.actionEvents.drain();
  }

  drainAssistantTurns(): AssistantTurnEvent[] {
    return this.assistantTurns.drain();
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
    switch (event.type) {
      case "thread.started":
        this.tracker.setSessionId(asString(event.thread_id));
        break;
      case "item.started":
        this.trackItem(event, false);
        break;
      case "turn.completed":
        this.turnCompleted = true;
        if (isObject(event.usage)) this.usage = codexUsage(event.usage);
        // A turn that ended on tool calls without a final message still counts as a turn that did work.
        if (this.toolSinceTurn) this.assistantTurns.push({ textLength: 0, hadToolCall: true });
        this.toolSinceTurn = false;
        break;
      case "turn.failed":
        this.terminalErrors.push(errorMessageOf(event));
        break;
      case "error": {
        const message = errorMessageOf(event);
        const noticeId = codexConfigNoticeId(message);
        if (noticeId !== undefined) this.noteConfigNotice(noticeId, message);
        else this.transientErrors.push(message);
        break;
      }
      case "item.completed": {
        const item = isObject(event.item) ? event.item : undefined;
        const itemType = item ? asString(item.type) ?? asString(item.item_type) : undefined;
        const text = item ? asString(item.text) : undefined;
        if (item && itemType === "error") {
          // Production Codex logs the config notice as a completed `error` item, not as a top-level error event.
          const message = asString(item.message) ?? text;
          const noticeId = message === undefined ? undefined : codexConfigNoticeId(message);
          if (noticeId !== undefined) this.noteConfigNotice(noticeId, message!);
          else this.transientErrors.push(message ?? "unknown error");
        } else if (itemType && AGENT_MESSAGE_TYPES.has(itemType) && text) {
          // Kept as the answer fallback when the -o file is empty or missing; bounded like every parser buffer.
          // Redacted before it is cut, so a secret straddling the cut cannot leave a recognizable prefix behind.
          this.lastAgentMessage = truncateUtf8(redactSecrets(text), PARSER_BUFFER_LIMIT_BYTES).text;
          this.tracker.appendText(text);
          this.tracker.noteTurn();
          this.assistantTurns.push({ textLength: text.length, hadToolCall: this.toolSinceTurn });
          this.toolSinceTurn = false;
        } else {
          this.trackItem(event, true);
        }
        break;
      }
      default:
        break;
    }
  }

  /** Counts a known notice once per job in the process-wide health registry; it never becomes a job warning. */
  private noteConfigNotice(id: string, message: string): void {
    if (this.configNotices.has(id) || this.configNotices.size >= MAX_CONFIG_NOTICES) return;
    this.configNotices.add(id);
    const notice = truncateUtf8(redactSecrets(normalizeConfigNotice(message)), MAX_TRANSIENT_WARNING_BYTES).text;
    recordConfigNotice(this.noticeFingerprint, id, notice);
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

  private trackItem(event: JsonObject, completed: boolean): void {
    const item = isObject(event.item) ? event.item : undefined;
    const itemType = item ? asString(item.type) ?? asString(item.item_type) : undefined;
    if (!item || !itemType) return;
    const steps = toolOfItem(item, itemType);
    const id = asString(item.id);
    if (steps.length === 0 && NON_TOOL_ACTIVITY_TYPES.has(itemType)) {
      this.tracker.noteActivity();
      return;
    }
    if (steps.length > 0) this.toolSinceTurn = true;
    if (!completed) {
      if (steps.length === 0) return;
      const tracked = id !== undefined && this.openItems.size < MAX_OPEN_ITEMS;
      if (tracked) this.openItems.set(id, steps.length);
      steps.forEach((step, index) => this.tracker.recordToolStart(step.tool, step.target, tracked ? stepCorrelationId(id, index, steps.length) : undefined));
      return;
    }
    const ok = itemSucceeded(item, itemType);
    this.recordActions(item, itemType, steps, ok);
    // The id leaves the open set on every completion, so a multi-step item can never pin a slot forever.
    const startedSteps = id === undefined ? undefined : this.openItems.get(id);
    if (id !== undefined) this.openItems.delete(id);
    if (id !== undefined && startedSteps !== undefined) {
      for (let index = 0; index < startedSteps; index += 1) this.tracker.recordToolEnd(stepCorrelationId(id, index, startedSteps), ok);
      return;
    }
    for (const step of steps) {
      this.tracker.recordToolStart(step.tool, step.target);
      this.tracker.recordToolEnd(step.tool, ok);
    }
  }

  /**
   * One normalized action per completed step; the target is the same safe label the progress tracker records.
   *
   * A successful file change is new work even when it touches the same path again: Codex reports no diff, so each one
   * gets its own edit revision, carried as the artifact fingerprint and as the outcome the repeat check compares.
   * Failed edits get no revision, so the same failure repeating is still detected.
   */
  private recordActions(item: JsonObject, itemType: string, steps: Array<{ tool: string; target?: string }>, ok: boolean): void {
    if (steps.length === 0) return;
    const outcomeStatus = ok ? "ok" : "error";
    const outcomeSignature = actionOutcomeSignature(outcomeStatus, itemOutcomeText(item, itemType, ok), (text) => redactSecrets(text));
    const productiveEdit = ok && MUTATING_ITEM_TYPES.has(itemType);
    for (const step of steps) {
      const editRevision = productiveEdit ? `edit#${++this.editSeq}` : undefined;
      const signature = editRevision === undefined ? outcomeSignature : [outcomeSignature, editRevision].filter(Boolean).join(":");
      this.actionEvents.push({
        tool: step.tool,
        ...(step.target !== undefined ? { target: truncateUtf8(redactSecrets(step.target), MAX_ACTION_TARGET_BYTES).text } : {}),
        outcomeStatus,
        ...(signature !== undefined ? { outcomeSignature: signature } : {}),
        ...(editRevision !== undefined ? { artifactFingerprint: editRevision } : {}),
      });
    }
  }

  finish(input: FinishParseInput): ParsedAdapterResult {
    // Known config notices are never job warnings: they are counted in the health registry and `doctor` reports them.
    const warnings = streamWarnings(input);
    const fileText = input.outputFileContent?.trim() ? input.outputFileContent : "";
    const summary = fileText || this.lastAgentMessage;
    const transient = this.transientErrors.values();
    // The terminal turn.failed decides the failure class: an earlier transient error (say a 429 on a retried request)
    // must not turn a model-specific failure into a rate limit for the whole harness.
    const fatalErrors = this.terminalErrors.length > 0
      ? this.terminalErrors.values()
      : (!this.turnCompleted || !exitedCleanly(input))
        ? transient
        : [];

    if (fatalErrors.length > 0) {
      const failure = classifiedFailure(LABEL, input, fatalErrors.join("\n"), "NON_ZERO_EXIT", {
        usage: this.usage,
        summary,
        details: { turn_completed: this.turnCompleted, error_events: fatalErrors.length },
      });
      // The classifier also reads stderr: when a generic turn.failed became CONTENT_REFUSAL through stderr, that stderr
      // refusal is the terminal one, and an earlier transient copy of it is an echo too. A terminal event that states its own
      // refusal is the only terminal refusal: an unrelated refusal on stderr then never hides a different transient one.
      const stderrClassified = failure.error?.code === "CONTENT_REFUSAL" && !fatalErrors.some(looksLikeContentRefusal);
      const stderrRefusal = stderrClassified && input.stderrTail.trim() !== "" ? [input.stderrTail] : [];
      const earlier = this.terminalErrors.length > 0
        ? transientWithoutRefusalEcho(transient, [...fatalErrors, ...stderrRefusal])
        : [];
      if (earlier.length > 0) {
        warnings.push(`Codex reported earlier transient error(s): ${truncateUtf8(redactSecrets(earlier.join("; ")), MAX_TRANSIENT_WARNING_BYTES).text}`);
      }
      // Classified without warnings above, so the complete list is attached here.
      return warnings.length > 0 ? { ...failure, warnings } : failure;
    }
    if (transient.length > 0) {
      warnings.push(`Codex recovered after transient error(s): ${transient.join("; ")}`);
    }
    if (!exitedCleanly(input)) {
      return classifiedFailure(LABEL, input, this.rawText.text().trim() || undefined, "NON_ZERO_EXIT", { usage: this.usage, warnings, summary });
    }
    if (this.turnCompleted || fileText) {
      return {
        ok: true,
        summary: redactSecrets(summary),
        ...(this.usage ? { usage: this.usage } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    }
    if (this.structuredEvents === 0) {
      return degradedOrParseError(LABEL, input, this.rawText.text(), "no JSONL events");
    }
    return degradedOrParseError(LABEL, input, this.lastAgentMessage, "no turn.completed event", {
      allowStdoutErrorClassification: false,
    });
  }
}

/** Where Codex keeps its user config: `$CODEX_HOME/config.toml`, else `$HOME/.codex/config.toml` (or `USERPROFILE`), else `homedir()`. */
function codexConfigPath(env: NodeJS.ProcessEnv): string {
  const codexHome = getEnvValue(env, "CODEX_HOME");
  if (codexHome) return join(codexHome, "config.toml");
  const effectiveHome = getEnvValue(env, "HOME") || getEnvValue(env, "USERPROFILE") || homedir();
  return join(effectiveHome, ".codex", "config.toml");
}

/** A working directory longer than this risks Windows path-length failures inside the Codex sandbox setup. */
const MAX_SAFE_WINDOWS_CWD_CHARS = 240;

/** Lower-cased, backslash-separated, without trailing separators: enough to compare two Windows paths by prefix. */
function comparableWindowsPath(path: string, platform: NodeJS.Platform): string {
  let resolved = path;
  // Expand Windows 8.3 short names (e.g. RUNNER~1 -> runneradmin) when running on real Windows so TEMP under USERPROFILE matches.
  if (platform === "win32" && process.platform === "win32") {
    try {
      resolved = realpathSync.native(path);
    } catch {
      resolved = path;
    }
  }
  return resolved.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/**
 * Non-secret warnings about Windows conditions in which the Codex sandbox setup is known to fail (UNC or OneDrive working
 * directory, a very long path, TEMP/TMP outside the user profile). Empty on other platforms. Paths are never echoed.
 */
export function codexWindowsWarnings(
  cwd: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32") return [];
  const warnings: string[] = [];
  if (cwd.startsWith("\\\\") || cwd.startsWith("//")) {
    warnings.push("The working directory is a UNC (network share) path; the Codex Windows sandbox may fail to set up there. Use a local path.");
  }
  if (cwd.split(/[\\/]/).some((segment) => /onedrive/i.test(segment))) {
    warnings.push("The working directory is inside OneDrive; synced folders can make the Codex Windows sandbox ACL setup fail. Use a local non-synced path.");
  }
  if (cwd.length > MAX_SAFE_WINDOWS_CWD_CHARS) {
    warnings.push(`The working directory path is ${cwd.length} characters long (over ${MAX_SAFE_WINDOWS_CWD_CHARS}); the Codex Windows sandbox may fail. Use a shorter path.`);
  }
  const profile = getEnvValue(env, "USERPROFILE", platform)?.trim();
  if (profile) {
    const root = comparableWindowsPath(profile, platform);
    for (const name of ["TEMP", "TMP"]) {
      const value = getEnvValue(env, name, platform)?.trim();
      if (!value) continue;
      const temp = comparableWindowsPath(value, platform);
      if (temp !== root && !temp.startsWith(`${root}\\`)) {
        warnings.push(`${name} is outside the user profile (USERPROFILE); the Codex Windows sandbox may fail to create its temporary files. Point ${name} under USERPROFILE.`);
      }
    }
  }
  return warnings;
}

/**
 * Names of the MCP servers the user's Codex config defines (`[mcp_servers.<name>]`, plus `[profiles.<profile>.mcp_servers.<name>]`
 * of the active profile), to be switched off by name: `-c mcp_servers={}` merges into the user's table instead of replacing it.
 * A missing config file means no servers. A config that exists but cannot be read safely (not a regular file, oversized,
 * unreadable, invalid TOML), or that holds more servers than can be named (too many, empty or overlong names), fails
 * closed: running with `inherit_mcp = false` while some servers stay enabled would break the isolation the caller asked for.
 */
export async function readConfiguredMcpServerNames(env: NodeJS.ProcessEnv = process.env, profile?: string, cwd?: string): Promise<string[]> {
  return (await readConfiguredMcpServers(env, "off", profile, cwd)).map((server) => server.name);
}

/**
 * The MCP servers of the user's Codex config with their definitions (command, args, url), the active profile's own
 * `mcp_servers` layer included, read under the same fail-closed rules as `readConfiguredMcpServerNames`. `purpose` names
 * why the servers are filtered, for the refusal message. With `cwd`, the `.codex/config.toml` layers of a trusted project
 * containing it are included too.
 */
export async function readConfiguredMcpServers(
  env: NodeJS.ProcessEnv = process.env, purpose: McpConfigPurpose = "off", profile?: string, cwd?: string,
): Promise<ConfiguredMcpServer[]> {
  return (await readCodexMcpLayers(env, purpose, profile, [], { cwd })).servers;
}

/** The Codex MCP servers by config layer: the top-level table and, when a profile is active, that profile's own table. */
interface CodexMcpLayers {
  servers: ConfiguredMcpServer[];
  /** Names defined in the top-level `[mcp_servers]` table. */
  baseNames: string[];
  /** Each candidate active profile and the names its `[profiles.<name>.mcp_servers]` table defines (empty when none). */
  profiles: Array<{ name: string; names: string[] }>;
}

function codexRefusal(path: string, purpose: McpConfigPurpose, reason: string) {
  const lead = {
    off: `inherit_mcp is false, but the Codex config ${path} ${reason}, so its MCP servers cannot all be switched off. `,
    allowlist: `mcp_allowlist is set, but the Codex config ${path} ${reason}, so the servers outside the allowlist cannot be switched off. `,
    inherit: `inherit_mcp is true, but the Codex config ${path} ${reason}, so an agent-router MCP server in it cannot be excluded. `,
  }[purpose];
  const fix = {
    off: "or set inherit_mcp = true for this harness or run.",
    allowlist: "or remove mcp_allowlist.",
    inherit: "or set inherit_mcp = false for this harness or run.",
  }[purpose];
  return adapterError("SANDBOX_POLICY_VIOLATION", lead +
    `Repair the file (valid TOML, at most ${MAX_DISABLED_MCP_SERVERS} MCP servers, names of 1-${MAX_MCP_SERVER_NAME_CHARS} characters, ` +
    `a profile name of letters, digits, "_" or "-") ${fix}`, false);
}

/** The server names of one `mcp_servers` table, checked against the naming limits (undefined table: none). */
function serverTableNames(table: unknown, where: string, refuse: (reason: string) => never): Record<string, unknown> {
  if (table === undefined) return {};
  if (!isObject(table)) refuse(`has a ${where} entry that is not a table`);
  const servers = table as Record<string, unknown>;
  const names = Object.keys(servers);
  if (names.some((name) => name === "" || name.length > MAX_MCP_SERVER_NAME_CHARS)) {
    refuse(`has an MCP server in ${where} whose name is empty or too long`);
  }
  return servers;
}

/** Where a run's trusted project layers come from: the worker's directory and whether `extra_args` passes `--trust`. */
interface CodexProjectContext {
  cwd?: string;
  trustFlag?: boolean;
}

/** Codex finds the project root by walking up to the nearest directory holding one of these markers. */
const DEFAULT_PROJECT_ROOT_MARKERS: readonly string[] = [".git"];
const MAX_PROJECT_ROOT_MARKERS = 16;
/** Directories walked up from the working directory (and down again for project layers); deeper trees are not followed. */
export const MAX_PROJECT_WALK_DIRS = 64;
/** A worktree's `.git` file and its `commondir` each hold one short path. */
const MAX_GIT_POINTER_BYTES = 8 * 1024;
const GIT_ENTRY = ".git";
const PROJECT_CONFIG_DIR = ".codex";
const CONFIG_FILE_NAME = "config.toml";
const TRUSTED_LEVEL = "trusted";
const UNTRUSTED_LEVEL = "untrusted";

type Refuse = (reason: string) => never;

/** One Codex TOML layer read fail closed: undefined when absent; a non-regular, oversized, unreadable or invalid file refuses. */
async function readTomlLayer(path: string, refuse: Refuse): Promise<Record<string, unknown> | undefined> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_CODEX_CONFIG_BYTES);
  } catch (error) {
    refuse(`could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = parseToml(text);
  } catch {
    // The parser's message may quote file content, so it is not repeated.
    refuse("is not valid TOML");
  }
  return isObject(parsed) ? parsed : {};
}

/** The real path of `path`, or its resolved form when it cannot be resolved: a comparison key, never opened. */
async function comparableProjectPath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

/** The `projects` table of one config layer: a table of tables whose `trust_level`, when set, is a string. */
function projectTrustTable(value: unknown, refuse: Refuse): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value)) refuse("has a projects entry that is not a table");
  const table = value as Record<string, unknown>;
  for (const entry of Object.values(table)) {
    if (!isObject(entry) || (entry.trust_level !== undefined && typeof entry.trust_level !== "string")) {
      refuse("has a projects entry that is not a table with a string trust_level");
    }
  }
  return table;
}

/** The `project_root_markers` of one config layer: plain file names only (an empty list makes the working directory the root). */
function projectRootMarkers(value: unknown, refuse: Refuse): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const plain = (marker: unknown) => typeof marker === "string" && marker.trim() !== "" && marker !== "." && marker !== ".."
    && !/[\\/\0]/.test(marker);
  if (!Array.isArray(value) || value.length > MAX_PROJECT_ROOT_MARKERS || !value.every(plain)) {
    refuse(`has a project_root_markers entry that is not a list of at most ${MAX_PROJECT_ROOT_MARKERS} plain file names`);
  }
  return value as string[];
}

/** True when `path` exists; an entry whose existence cannot be checked refuses (it might be the marker Codex finds). */
async function entryExists(path: string, purpose: McpConfigPurpose): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw codexRefusal(path, purpose, "could not be inspected while looking for the project root");
  }
}

/**
 * The nearest directory from `start` upwards that holds one of `markers`, or undefined once the filesystem root is
 * reached without one. A walk that exhausts its bound before the root refuses: a marker above it might be the one Codex finds.
 */
async function nearestAncestorWith(start: string, markers: readonly string[], purpose: McpConfigPurpose): Promise<string | undefined> {
  let dir = start;
  for (let level = 0; level < MAX_PROJECT_WALK_DIRS; level += 1) {
    for (const marker of markers) {
      if (await entryExists(join(dir, marker), purpose)) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  throw codexRefusal(start, purpose, "exceeds the maximum directory depth while looking for the project root");
}

/**
 * The checkout whose trust a Git checkout at `gitRoot` inherits: `gitRoot` itself when its `.git` is a directory, else
 * (a worktree, `.git` holding `gitdir: <dir>`) the parent of its common Git directory (`<dir>/commondir`, or the `.git`
 * above `<dir>` when that is `.git/worktrees/<name>`). A `.git` file that cannot be read or holds no `gitdir` refuses;
 * one that points at a Git directory that is no worktree (a submodule) inherits nothing.
 */
async function gitTrustRoot(gitRoot: string, purpose: McpConfigPurpose): Promise<string> {
  const pointer = join(gitRoot, GIT_ENTRY);
  const refuse: Refuse = (reason) => { throw codexRefusal(pointer, purpose, reason); };
  let info;
  try {
    info = await stat(pointer);
  } catch {
    return refuse("could not be inspected, so the repository whose trust it inherits cannot be verified");
  }
  if (!info.isFile()) return gitRoot;
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(pointer, MAX_GIT_POINTER_BYTES);
  } catch {
    refuse("could not be read safely, so the repository whose trust it inherits cannot be verified");
  }
  const target = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(text ?? "")?.[1];
  if (!target) refuse("has no gitdir line, so the repository whose trust it inherits cannot be verified");
  const gitDir = resolve(gitRoot, target!);
  let common: string | undefined;
  try {
    const written = (await readOptionalConfigText(join(gitDir, "commondir"), MAX_GIT_POINTER_BYTES))?.trim();
    if (written) common = resolve(gitDir, written);
  } catch {
    refuse("points at a worktree whose commondir could not be read safely");
  }
  if (common === undefined && basename(dirname(gitDir)) === "worktrees") common = dirname(dirname(gitDir));
  return common === undefined ? gitRoot : dirname(await comparableProjectPath(common));
}

/** True when the `relative()` result `inside` leaves its base (a `..` path component, or another root or drive). */
function escapesBase(inside: string): boolean {
  return inside === ".." || inside.startsWith(`..${sep}`) || (sep !== "/" && inside.startsWith("../")) || isAbsolute(inside);
}

/**
 * The directories from `root` down to `cwd`, both included (just `cwd` when it is not inside `root`). A child named
 * like `..foo` is inside; a `cwd` deeper below `root` than the walk bound refuses rather than skipping layers.
 */
function directoriesFromRoot(root: string, cwd: string, purpose: McpConfigPurpose): string[] {
  const inside = relative(root, cwd);
  if (inside === "") return [root];
  if (escapesBase(inside)) return [cwd];
  const segments = inside.split(sep);
  if (segments.length > MAX_PROJECT_WALK_DIRS) {
    throw codexRefusal(cwd, purpose, "exceeds the maximum directory depth below the project root");
  }
  const dirs = [root];
  for (const segment of segments) dirs.push(join(dirs.at(-1)!, segment));
  return dirs;
}

/**
 * The `.codex/config.toml` layers Codex loads for a run in `project.cwd`, read fail closed: none unless the project is
 * trusted, else every one from the project root (the nearest directory holding a root marker, else the working
 * directory) down to the working directory. Trust comes from the `projects."<path>".trust_level` of the user config and
 * the standalone profile config, looked up by real path for the working directory, then the project root, then the Git
 * checkout (the main checkout for a worktree); `--trust` trusts a project that is not explicitly untrusted.
 */
async function trustedProjectLayers(
  project: CodexProjectContext, trustTables: ReadonlyArray<Record<string, unknown>>, markers: readonly string[], purpose: McpConfigPurpose,
): Promise<Array<{ path: string; config: Record<string, unknown> }>> {
  if (project.cwd === undefined) return [];
  const levels = new Map<string, string>();
  for (const table of trustTables) {
    for (const [key, entry] of Object.entries(table)) {
      const level = (entry as Record<string, unknown>).trust_level;
      if (typeof level === "string") levels.set(await comparableProjectPath(key), level);
    }
  }
  if (levels.size === 0 && project.trustFlag !== true) return [];
  const cwd = await comparableProjectPath(project.cwd);
  const root = markers.length === 0 ? cwd : await nearestAncestorWith(cwd, markers, purpose) ?? cwd;
  const gitRoot = await nearestAncestorWith(cwd, [GIT_ENTRY], purpose);
  const keys = [cwd, root, ...(gitRoot === undefined ? [] : [await gitTrustRoot(gitRoot, purpose)])];
  const level = keys.map((key) => levels.get(key)).find((value) => value !== undefined);
  if (level !== TRUSTED_LEVEL && !(project.trustFlag === true && level !== UNTRUSTED_LEVEL)) return [];
  const layers: Array<{ path: string; config: Record<string, unknown> }> = [];
  for (const dir of directoriesFromRoot(root, cwd, purpose)) {
    const path = join(dir, PROJECT_CONFIG_DIR, CONFIG_FILE_NAME);
    const config = await readTomlLayer(path, (reason) => { throw codexRefusal(path, purpose, reason); });
    if (config !== undefined) layers.push({ path, config });
  }
  return layers;
}

/** Adds one layer's server definitions to `into`, keeping every layer's definition per name. */
function addServerDefinitions(into: Map<string, unknown[]>, servers: Record<string, unknown>): void {
  for (const [name, definition] of Object.entries(servers)) {
    const definitions = into.get(name);
    if (definitions) definitions.push(definition);
    else into.set(name, [definition]);
  }
}

/** The `mcp_servers` table of profile `name` in one layer's `profiles` table (none when the layer does not define it). */
function profileServers(profileTables: Record<string, unknown>, name: string, refuse: Refuse): Record<string, unknown> {
  const table = Object.hasOwn(profileTables, name) ? profileTables[name] : undefined;
  if (table !== undefined && !isObject(table)) refuse(`has a profiles.${name} entry that is not a table`);
  const servers = isObject(table) ? serverTableNames(table.mcp_servers, `profiles.${name}.mcp_servers`, refuse) : {};
  if (Object.keys(servers).length > 0 && !BARE_TOML_KEY.test(name)) {
    refuse(`selects a profile (${JSON.stringify(name.slice(0, 64))}) whose MCP servers a -c override cannot name`);
  }
  return servers;
}

/**
 * Reads the Codex config once, fail closed, and returns its MCP servers by layer. The candidate active profiles are the
 * harness profile (passed with `-p`), else the config's own top-level `profile` key, plus any profile an `extra_args`
 * `-c profile=...` override selects (its precedence over `-p` is not relied on: both layers are inspected). A profile
 * `mcp_servers` table overrides a top-level server of the same name, so every definition is inspected for an orchestrator
 * alias. A profile entry that is not a table, or a profile name that a `-c profiles.<name>...` override cannot spell,
 * refuses the run. Each candidate's standalone `$CODEX_HOME/<name>.config.toml` and, for a trusted project, every
 * `.codex/config.toml` from the project root down to `project.cwd` add their servers to the top-level layer (switched off
 * with top-level `-c mcp_servers=...`); an untrusted project's layers are never read, since Codex does not load them and a
 * `-c` override naming a server Codex did not load breaks its startup.
 */
async function readCodexMcpLayers(
  env: NodeJS.ProcessEnv = process.env, purpose: McpConfigPurpose, profile?: string, extraProfiles: readonly string[] = [],
  project: CodexProjectContext = {},
): Promise<CodexMcpLayers> {
  const path = codexConfigPath(env);
  const codexDir = dirname(path);
  const refuse: Refuse = (reason) => { throw codexRefusal(path, purpose, reason); };
  const config = await readTomlLayer(path, refuse) ?? {};
  const baseDefinitions = new Map<string, unknown[]>();
  addServerDefinitions(baseDefinitions, serverTableNames(config.mcp_servers, "mcp_servers", refuse));
  const trustTables = [projectTrustTable(config.projects, refuse)];
  let markers = projectRootMarkers(config.project_root_markers, refuse);
  const ownProfile = profile ?? (typeof config.profile === "string" && config.profile !== "" ? config.profile : undefined);
  const candidates = [...new Set([...(ownProfile !== undefined ? [ownProfile] : []), ...extraProfiles])];
  if (candidates.length > 0 && config.profiles !== undefined && !isObject(config.profiles)) refuse("has a profiles entry that is not a table");
  const profileTables = isObject(config.profiles) ? config.profiles : {};
  const profiles: Array<{ name: string; servers: Map<string, unknown[]> }> = [];
  for (const name of candidates) {
    const servers = new Map<string, unknown[]>();
    addServerDefinitions(servers, profileServers(profileTables, name, refuse));
    // Codex 0.172.0 also loads standalone `$CODEX_HOME/<name>.config.toml` for `-p <name>`; its top-level `mcp_servers`
    // entries are disabled via top-level `-c mcp_servers.<id>.enabled=false`, and its `projects` trust counts too.
    if (/^[A-Za-z0-9._-]+$/.test(name) && !name.includes("..")) {
      const standalonePath = join(codexDir, `${name}.config.toml`);
      const refuseStandalone: Refuse = (reason) => { throw codexRefusal(standalonePath, purpose, reason); };
      const standalone = await readTomlLayer(standalonePath, refuseStandalone);
      if (standalone !== undefined) {
        addServerDefinitions(baseDefinitions, serverTableNames(standalone.mcp_servers, "mcp_servers", refuseStandalone));
        trustTables.push(projectTrustTable(standalone.projects, refuseStandalone));
        markers = projectRootMarkers(standalone.project_root_markers, refuseStandalone) ?? markers;
      }
    }
    profiles.push({ name, servers });
  }
  for (const layer of await trustedProjectLayers(project, trustTables, markers ?? DEFAULT_PROJECT_ROOT_MARKERS, purpose)) {
    const refuseProject: Refuse = (reason) => { throw codexRefusal(layer.path, purpose, reason); };
    addServerDefinitions(baseDefinitions, serverTableNames(layer.config.mcp_servers, "mcp_servers", refuseProject));
    const selected = layer.config.profile;
    if (profile === undefined && typeof selected === "string" && selected !== "" && !candidates.includes(selected)) {
      refuseProject("selects a profile whose MCP servers this run does not inspect; set harnesses.<id>.profile instead");
    }
    if (layer.config.profiles !== undefined && !isObject(layer.config.profiles)) refuseProject("has a profiles entry that is not a table");
    const projectProfileTables = isObject(layer.config.profiles) ? layer.config.profiles : {};
    for (const entry of profiles) addServerDefinitions(entry.servers, profileServers(projectProfileTables, entry.name, refuseProject));
  }
  const names = [...new Set([...baseDefinitions.keys(), ...profiles.flatMap((layer) => [...layer.servers.keys()])])];
  if (names.length > MAX_DISABLED_MCP_SERVERS) refuse(`defines ${names.length} MCP servers`);
  const servers = names.map((name) => {
    const layers = [...profiles.flatMap((layer) => layer.servers.get(name) ?? []), ...(baseDefinitions.get(name) ?? [])];
    return { name, definition: layers.length === 1 ? layers[0] : layers };
  });
  return {
    servers,
    baseNames: [...baseDefinitions.keys()],
    profiles: profiles.map((layer) => ({ name: layer.name, names: [...layer.servers.keys()] })),
  };
}

/** `-c` overrides in `extra_args` that name an MCP server table directly, or a profile table that holds one. */
const MCP_SERVERS_OVERRIDE = /^\s*["']?mcp_servers\b/;
const PROFILES_MCP_OVERRIDE = /^\s*["']?profiles\b[^]*mcp_servers/;
/** A `-c profile=<name>` override in `extra_args`: it selects a profile, whose MCP servers are then inspected too. */
const PROFILE_SELECTION_OVERRIDE = /^\s*["']?profile["']?\s*=([^]*)$/;
/** `-p` / `--profile` in `extra_args` would load another profile than the one whose MCP servers were inspected. */
const PROFILE_FLAG = /^(?:-p|--profile)(?:=|$)|^-p./;
/** `-c` overrides that change which project Codex trusts or where its root is, and so which project layers load. */
const PROJECT_TRUST_OVERRIDE = /^\s*["']?(?:projects|project_root_markers)\b/;
/** `-C` / `--cd` in `extra_args` would move the checkout whose project layers were inspected. */
const CHECKOUT_FLAG = /^(?:-C|--cd)(?:=|$)|^-C./;
/** `--trust` trusts the run's project (unless the config explicitly marks it untrusted), so its layers load. */
const TRUST_FLAG = "--trust";

/** What `extra_args` decides about the MCP layers: profiles its `-c profile=...` overrides select, and `--trust`. */
interface ExtraArgsMcpSelection {
  profiles: string[];
  trustFlag: boolean;
}

/**
 * Refuses `extra_args` that could switch an MCP server back on or change which project layers load (another checkout,
 * project trust or root markers), and returns the profiles its `-c profile=...` overrides select (a selection that is not
 * a plain TOML string refuses the run: its servers could not be inspected) and whether it passes `--trust`.
 */
function assertNoMcpServerOverride(userArgs: readonly string[]): ExtraArgsMcpSelection {
  const overrides = configOverrideValues(userArgs);
  const trustOverride = overrides.find((value) => PROJECT_TRUST_OVERRIDE.test(value));
  if (trustOverride !== undefined) {
    throw adapterError("SANDBOX_POLICY_VIOLATION",
      `${LABEL} extra_args overrides the project trust or root markers with -c, which decides which project .codex/config.toml ` +
      "layers (and their MCP servers) load unchecked. Remove the override; trust the project in the Codex config instead.", false);
  }
  const checkoutFlag = userArgs.find((arg) => CHECKOUT_FLAG.test(arg));
  if (checkoutFlag !== undefined) {
    throw adapterError("SANDBOX_POLICY_VIOLATION",
      `${LABEL} extra_args moves the working directory (${JSON.stringify(checkoutFlag.startsWith("--cd") ? "--cd" : "-C")}); the ` +
      "project layers of another checkout would load unchecked. The run's directory is the job's cwd or worktree.", false);
  }
  const override = overrides.find((value) => MCP_SERVERS_OVERRIDE.test(value) || PROFILES_MCP_OVERRIDE.test(value));
  if (override !== undefined) {
    const keyName = override.includes("=") ? override.slice(0, override.indexOf("=")).trim() : override.trim();
    throw adapterError("SANDBOX_POLICY_VIOLATION",
      `${LABEL} extra_args overrides ${JSON.stringify(keyName.slice(0, 80))}, which could switch on an MCP server (or a profile's ` +
      "servers) this run must keep off. Remove the override; use mcp_allowlist or inherit_mcp to choose the servers, and " +
      "harnesses.<id>.profile to choose the profile.", false);
  }
  const profileFlag = userArgs.find((arg) => PROFILE_FLAG.test(arg));
  if (profileFlag !== undefined) {
    const flagOnly = profileFlag.startsWith("--profile") ? "--profile" : "-p";
    throw adapterError("SANDBOX_POLICY_VIOLATION",
      `${LABEL} extra_args selects a profile (${JSON.stringify(flagOnly)}); its MCP servers would load unchecked. ` +
      "Set harnesses.<id>.profile instead.", false);
  }
  const profiles = overrides.flatMap((value) => {
    const match = PROFILE_SELECTION_OVERRIDE.exec(value);
    if (!match) return [];
    let parsed: unknown;
    try {
      parsed = parseToml(`profile = ${match[1]}`).profile;
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "string" || parsed === "") {
      throw adapterError("SANDBOX_POLICY_VIOLATION",
        `${LABEL} extra_args selects a profile via -c profile=..., which is not a plain TOML string, ` +
        "so its MCP servers cannot be inspected. Set harnesses.<id>.profile instead.", false);
    }
    return [parsed];
  });
  return { profiles, trustFlag: userArgs.includes(TRUST_FLAG) };
}

/**
 * The `-c ...mcp_servers=...` overrides for this run. Readonly and `inherit_mcp = false` switch every configured server
 * off; an allowlist keeps only the named servers; a full inherit still switches the orchestrator itself off. Every policy
 * reads the config fail closed, the candidate profiles' layers included: a server that cannot be inspected might be the
 * orchestrator. A server is switched off in the layer that defines it, so no override entry ever lacks its command.
 */
async function mcpServersArgs(input: BuildInvocationInput, warnings: string[], extraArgs: ExtraArgsMcpSelection): Promise<string[]> {
  const policy = mcpRunPolicy(input);
  const layers = await readCodexMcpLayers(input.env, policy.kind, input.harness.profile, extraArgs.profiles, {
    cwd: input.cwd, trustFlag: extraArgs.trustFlag,
  });
  let disable: string[];
  if (policy.kind === "off") {
    disable = layers.servers.map((server) => server.name);
  } else {
    const selection = selectMcpServers(LABEL, layers.servers, policy.kind === "allowlist" ? policy.names : undefined);
    warnings.push(...missingAllowlistWarning(LABEL, selection.missing));
    disable = selection.disable;
  }
  const off = new Set(disable);
  const baseOff = layers.baseNames.filter((name) => off.has(name));
  const args: string[] = [];
  // MCP off always states the (possibly empty) override, so a reader of the argv sees that this run loads no server.
  if (baseOff.length > 0 || policy.kind === "off") args.push("-c", disabledMcpServersOverride(baseOff));
  for (const layer of layers.profiles) {
    const profileOff = layer.names.filter((name) => off.has(name));
    if (profileOff.length > 0) args.push("-c", disabledMcpServersOverride(profileOff, `profiles.${layer.name}.mcp_servers`));
  }
  return args;
}

/**
 * The `-c <table>=...` override that switches the given servers off. Codex splits dotted `-c` keys on every dot and
 * ignores quotes (`mcp_servers."a.b".enabled=false` fails to load), so the servers go into ONE inline table whose keys
 * may be quoted; the table merges with the user's own `[mcp_servers.<name>]` entries instead of replacing them.
 */
function disabledMcpServersOverride(names: readonly string[], table = "mcp_servers"): string {
  const entries = names.map((name) => `${BARE_TOML_KEY.test(name) ? name : JSON.stringify(name)}={enabled=false}`);
  return `${table}={${entries.join(",")}}`;
}

/**
 * Keywords kept in the strict schema handed to `codex exec --output-schema`. Length and range bounds, `$schema`,
 * `propertyNames` and the like are dropped: OpenAI Structured Outputs rejects or ignores several of them, and the host
 * validates every answer against the full contract anyway, so the strict copy only needs the shape.
 */
const STRICT_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(["type", "properties", "required", "items", "enum", "anyOf", "description"]);
const NULL_SCHEMA = { type: "null" } as const;

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function acceptsNull(schema: Record<string, unknown>): boolean {
  const type = schema.type;
  return type === "null" || (Array.isArray(type) && type.includes("null"))
    || (Array.isArray(schema.anyOf) && schema.anyOf.some((branch) => isSchemaObject(branch) && acceptsNull(branch)));
}

/** Strict copy of one schema node, or undefined when the node cannot be expressed in strict mode. */
function strictSchemaNode(node: unknown): Record<string, unknown> | undefined {
  if (!isSchemaObject(node)) return undefined;
  // A map (keys chosen by the model, such as `judge.per_candidate`) has no fixed property list: strict mode cannot say it.
  if (node.patternProperties !== undefined || node.propertyNames !== undefined
      || node.additionalProperties === true || isSchemaObject(node.additionalProperties)) return undefined;
  const strict: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (STRICT_SCHEMA_KEYWORDS.has(key)) strict[key] = value;
  }
  if (node.const !== undefined) strict.enum = [node.const];
  if (Array.isArray(node.anyOf)) {
    const branches = node.anyOf.map(strictSchemaNode);
    if (branches.some((branch) => branch === undefined)) return undefined;
    strict.anyOf = branches;
  }
  const types = Array.isArray(node.type) ? node.type : [node.type];
  if (types.includes("array")) {
    const items = strictSchemaNode(node.items);
    if (!items) return undefined;
    strict.items = items;
  }
  if (types.includes("object")) {
    if (!isSchemaObject(node.properties)) return undefined; // A free-form object is a map too.
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node.properties)) {
      const property = strictSchemaNode(value);
      if (!property) return undefined;
      // Strict mode requires every key, so an optional one is spelled "may be null"; the host reads null as absent.
      properties[key] = required.has(key) || acceptsNull(property) ? property : { anyOf: [property, NULL_SCHEMA] };
    }
    strict.properties = properties;
    strict.required = Object.keys(properties);
    strict.additionalProperties = false;
  }
  // An empty schema (any value) has no strict equivalent.
  return strict.type === undefined && strict.anyOf === undefined && strict.enum === undefined ? undefined : strict;
}

/**
 * The contract's JSON Schema rewritten for OpenAI Structured Outputs (`codex exec --output-schema`): every object is
 * closed (`additionalProperties: false`) and lists every property in `required`, optional properties accept `null`, and
 * unsupported keywords are dropped. Returns undefined when the schema has a dynamic map or another shape strict mode cannot
 * express; the caller then omits the flag and relies on the fenced `orch_result` contract alone.
 */
export function toStrictCodexOutputSchema(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  const strict = strictSchemaNode(schema);
  // The root of a strict schema must be an object, never a union.
  return strict && strict.type === "object" ? strict : undefined;
}

const MULTI_AGENT_V2_KEY = "features.multi_agent_v2";

/** True when the user's config already holds the v2 table (discovery records its leaf keys, e.g. `.enabled`). */
function hasMultiAgentV2(keys: readonly string[] | undefined): boolean {
  return keys?.some((key) => key === MULTI_AGENT_V2_KEY || key.startsWith(`${MULTI_AGENT_V2_KEY}.`)) === true;
}

/** Only lowers native subagent limits for this job; the user's config file is never touched. */
export function nativeSubagentArgs(control: BuildInvocationInput["nativeSubagents"], codexVersion?: string): string[] {
  if (!control) return [];
  // A depth of 0 means no subagents at all, so it is enforced like the "off" policy even when the user's config states no depth.
  if (control.policy === "off" || control.maxDepth === 0) {
    // `agents.enabled` replaces the deprecated `features.multi_agent`; only a CLI that predates it still needs the old key. An
    // unprobed (unknown) version gets both, so an old CLI is switched off too; the deprecation notice this prints is filtered.
    const offSwitch = parseCodexVersionFull(codexVersion) === undefined
      ? ["-c", "agents.enabled=false", "-c", "features.multi_agent=false"]
      : ["-c", codexSupportsAgentsEnabled(codexVersion) ? "agents.enabled=false" : "features.multi_agent=false"];
    return [
      ...offSwitch,
      ...(hasMultiAgentV2(control.discoveredKeys) ? ["-c", "features.multi_agent_v2.enabled=false"] : []),
    ];
  }
  const lowersDepth = control.discoveredMaxDepth !== undefined && control.maxDepth < control.discoveredMaxDepth;
  return lowersDepth && control.discoveredKeys?.includes("agents.max_depth") ? ["-c", `agents.max_depth=${control.maxDepth}`] : [];
}

export class CodexAdapter implements CliAdapter {
  readonly driver = "codex" as const;
  readonly securityGuarantees: Record<RunMode, SecurityGuarantee> = {
    readonly: "os_sandbox",
    write: "os_sandbox",
  };
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "host_readable", shell: "readonly_sandboxed", host_secrets_readable: true, verified: "flags" },
    write: { read_scope: "host_readable", shell: "workspace_sandboxed", host_secrets_readable: true, verified: "flags" },
  };
  /** AGENTS.md and skills load as usual; subagent depth is clamped by `-c` overrides; MCP is filtered by name in write mode. */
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
    if (binary.health) {
      // A failed `--version` run leaves the binary's version unknown: a stale cached one must not keep choosing flags.
      if (binary.binaryPath !== undefined) rememberProbedVersion(binary.binaryPath, undefined);
      return binary.health;
    }

    rememberProbedVersion(binary.binaryPath!, binary.version);
    const login = await execProbe(binary.binaryPath!, ["login", "status"], timeoutMs);
    const output = `${login.stdout}\n${login.stderr}`;
    let authStatus: HarnessHealth["auth_status"] = "unknown";
    let note: string | undefined;
    let inconclusive = false;
    if (/not\s+logged\s+in/i.test(output)) {
      authStatus = "unauthenticated";
      note = "Run `codex login` to authenticate.";
    } else if (login.ok && /logged\s+in/i.test(output)) {
      authStatus = "ready";
    } else if (login.timedOut) {
      inconclusive = true;
      note = "`codex login status` timed out.";
    } else if (!login.ok && UNREADABLE_CONFIG_PATTERN.test(output)) {
      // The command failed before it could look at the login, so it says nothing about authentication.
      inconclusive = true;
      note = "`codex login status` could not read the Codex config; fix ~/.codex/config.toml and retry.";
    } else if (!login.ok && STORAGE_ERROR_PATTERN.test(output)) {
      // The credential store could not be read: that is an I/O problem, not proof that the user is logged out.
      inconclusive = true;
      note = "`codex login status` could not read the stored credentials; check ~/.codex permissions and retry.";
    } else if (!login.ok && login.exitCode !== null) {
      authStatus = "unauthenticated";
      note = "`codex login status` exited non-zero; run `codex login`.";
    } else {
      note = "Could not determine Codex login status.";
    }

    return healthNow(base, {
      installed: true,
      binary_path: binary.binaryPath,
      version: binary.version,
      auth_status: authStatus,
      ...(inconclusive ? { probe_inconclusive: true } : {}),
      ...(note ? { note } : {}),
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    const nativeEffort = this.mapEffort(input.effort);
    const userArgs = input.harness.extra_args ?? [];
    // The sandbox and approval switches are refused in write mode too unless unsandboxed writes are allowed.
    assertSandboxExtraArgs(LABEL, userArgs, {
      mode: input.mode,
      allowUnsandboxedWrite: input.allowUnsandboxedWrite,
      readonlyForbidden: FORBIDDEN_SANDBOX_ARGS,
      writeForbidden: FORBIDDEN_SANDBOX_ARGS,
      forbiddenConfigKey: isForbiddenSandboxConfigOverride,
    });
    // Resolved once: the launch command and the version lookup below must describe the same binary even if PATH changes mid-call.
    const resolvedBinary = resolveBinary(input.harness.binary, harnessLookup());
    const launch = resolvedBinary === undefined ? requireLaunch(input.harness.binary) : unwrapLauncher(resolvedBinary);
    // Pre-create the -o file with 0600 so Codex overwrites it without widening permissions.
    const outputFile = await writePrivateFile(input.jobDir, LAST_MESSAGE_FILE, "");

    // Top-level flags must precede the `exec` subcommand (verified on codex 0.172.0).
    const args = ["-a", "never"];
    if (input.harness.profile) args.push("-p", input.harness.profile);
    args.push(
      "exec",
      "--json",
      "--ephemeral",
      "--color", "never",
      "-C", input.cwd,
      "-m", input.model.cli_model,
      "-s", input.mode === "readonly" ? "read-only" : "workspace-write",
      ...(isExplicitEffort(nativeEffort) ? ["-c", `model_reasoning_effort=${JSON.stringify(nativeEffort)}`] : []),
      "-o", outputFile,
    );
    const tempFiles = [outputFile];
    // A contract strict mode cannot express (a dynamic map) gets no flag: the fenced orch_result block still carries it.
    const strictSchema = input.outputSchema ? toStrictCodexOutputSchema(input.outputSchema) : undefined;
    if (strictSchema) {
      // Codex reads the schema from a file; it holds no secrets but stays private like every per-job file.
      const schemaFile = await writePrivateFile(input.jobDir, OUTPUT_SCHEMA_FILE, JSON.stringify(strictSchema));
      tempFiles.push(schemaFile);
      args.push("--output-schema", schemaFile);
    }
    const warnings: string[] = codexWindowsWarnings(input.cwd, input.env ?? process.env);
    // Readonly never loads MCP, whatever inherit_mcp or an allowlist says; the user's extra_args may not switch a server
    // (or another profile) on in any mode, since even a full inherit keeps the orchestrator itself off.
    const extraArgsSelection = assertNoMcpServerOverride(userArgs);
    const mcpArgs = await mcpServersArgs(input, warnings, extraArgsSelection);
    if (!input.isGitRepo) args.push("--skip-git-repo-check");
    if (input.systemContext) args.push("-c", `developer_instructions=${JSON.stringify(input.systemContext)}`);
    args.push(...nativeSubagentArgs(input.nativeSubagents, probedVersions.get(resolvedBinary ?? launch.command)));
    // The MCP overrides come after the user's own `-c` overrides, so a later `profiles={...}` table cannot replace them.
    args.push(...userArgs, ...mcpArgs, "-");

    return {
      command: launch.command,
      args: [...launch.prefixArgs, ...args],
      stdin: input.prompt,
      outputFile,
      outputMode: args.includes("--json") ? "streaming" : "buffered",
      tempFiles,
      warnings,
      nativeEffort,
    };
  }

  /** Config notices are attributed to THIS job's effective Codex config (its `configPath`, else its spawn environment). */
  createStreamParser(options?: StreamParserOptions): AdapterStreamParser {
    const fingerprint = options?.configPath !== undefined
      ? `config:${options.configPath}` : codexConfigNoticeFingerprint(options?.env ?? process.env);
    return new CodexStreamParser(options?.extraSecrets, fingerprint);
  }
}
