import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { HarnessConfig } from "../config/schema.js";
import { redactSecrets } from "../logging.js";
import { ProgressTracker } from "../runtime/checkpoint.js";
import { truncateUtf8 } from "../runtime/output.js";
import type { NormalizedActionEvent } from "../runtime/stuck-detector.js";
import type { AccessDenial, AccessDenialKind, EcosystemEnvelope, ExecutionEnvelope, HarnessHealth, LiveProgressStats, ProgressCheckpoint, RunMode, SecurityGuarantee, StructuredError, UsageStats } from "../types.js";
import {
  DenialInputScrubber,
  scrubParsedClaudePayload,
  type ClaudeScrubMarkers,
} from "./claude-denial-scrub.js";
import {
  assertExtraMcpConfigsExcludeOrchestrator, claudeManagedMcpPath, mayLoadClaudePluginMcp, readClaudeManagedMcpServers,
  writeClaudeInheritMcpConfig, writeClaudeMcpAllowlistConfig,
} from "./claude-mcp-config.js";
import { inspectClaudeReadonlyForwardedEnv } from "./claude-settings-env.js";
import { isOrchestratorMcpServer, mcpPolicyViolation, mcpRunPolicy } from "./mcp-policy.js";
import { MAX_DIAGNOSTIC_ERROR_BYTES, assertSandboxExtraArgs, isNonResultEvent, outputModeFor } from "./parsers.js";
import {
  BoundedLines,
  BoundedText,
  DEFAULT_PROBE_TIMEOUT_MS,
  asNumber,
  asString,
  classifiedFailure,
  compactUsage,
  degradedOrParseError,
  execProbe,
  exitedCleanly,
  healthNow,
  isObject,
  isExplicitEffort,
  mapEffortWith,
  probeBinaryAndVersion,
  requireLaunch,
  safeDetailLabel,
  safeToolTarget,
  safeToolVariant,
  streamWarnings,
  tryParseJson,
  writePrivateFile,
  type JsonObject,
} from "./probe-utils.js";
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

export { inspectClaudeReadonlyForwardedEnv } from "./claude-settings-env.js";

const LABEL = "Claude Code";
const SYSTEM_PROMPT_FILE = "claude-system.txt";
const SETTINGS_FILE = "claude-settings.json";
const SUBAGENT_DEPTH_ENV = "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH";
const NATIVE_SUBAGENT_TOOLS = "Task,Agent";
const TOOL_RESULT_OMITTED = "[tool_result omitted from log]";
const TOOL_INPUT_OMITTED = "[tool_input omitted from log]";
const CLAUDE_SCRUB_MARKERS: ClaudeScrubMarkers = {
  toolInput: TOOL_INPUT_OMITTED,
  toolResult: TOOL_RESULT_OMITTED,
};
const READONLY_TOOLS = "Read,Glob,Grep";
/**
 * Appended to the system prompt of every readonly run (with or without caller context). Under `--tools Read,Glob,Grep`
 * and `--permission-mode plan` the model otherwise tries to write a plan file or call ExitPlanMode, and those calls are
 * denied and wasted.
 */
export const CLAUDE_READONLY_INSTRUCTION =
  "Read-only analysis task: only Read, Glob, and Grep inside the working directory are available " +
  "(no Write, Edit, Bash, shell, or plan-file tools). Do not attempt to write a plan file or call ExitPlanMode; " +
  "return your complete answer directly.";
const DISALLOWED_TOOLS_FLAGS = ["--disallowed-tools", "--disallowedTools"] as const;
/** Flags that would widen tools, permissions, MCP servers or settings beyond the readonly profile built below. */
const FORBIDDEN_READONLY_ARGS = new RegExp(`^(?:${[
  "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode", "--tools",
  "--allowedTools", "--allowed-tools", "--mcp-config", "--settings", "--add-dir", ...DISALLOWED_TOOLS_FLAGS,
].join("|")})(?:=|$)`);
/**
 * Flags that drop Claude's permission checks or widen what a write run may touch beyond the edit-only profile built below
 * (a tool grant such as `--allowedTools Bash`, an extra writable directory); refused in write mode too unless unsandboxed
 * writes are allowed.
 */
const FORBIDDEN_WRITE_BYPASS_ARGS = new RegExp(`^(?:${[
  "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode", "--settings",
  "--tools", "--allowedTools", "--allowed-tools", "--add-dir",
].join("|")})(?:=|$)`);
/** `--mcp-config` loads MCP servers, and a stdio server is an arbitrary local process started with the user's privileges. */
const MCP_CONFIG_ARG = /^--mcp-config(?:=|$)/;
const EFFORT_SYNONYMS: Record<string, string> = {
  minimal: "low",
  "extra-high": "xhigh",
  "x-high": "xhigh",
  maximum: "max",
};

/**
 * Refuses `--mcp-config` in a write run whenever MCP isolation was requested (`inherit_mcp` is false) or the sandbox must hold
 * (`allow_unsandboxed_write` is not true): the flag would launch an MCP server process the run's policy never saw. The
 * readonly profile refuses it separately, whatever the settings. A full inherit with unsandboxed writes allowed keeps the
 * flag, but each of its configs is still read for the orchestrator (`assertExtraMcpConfigsExcludeOrchestrator`).
 */
async function assertWriteMcpConfigArgs(input: BuildInvocationInput, userArgs: readonly string[]): Promise<void> {
  const policy = mcpRunPolicy(input).kind;
  if (input.mode !== "write") return;
  if (policy === "inherit" && input.allowUnsandboxedWrite === true) {
    await assertExtraMcpConfigsExcludeOrchestrator(userArgs, input.cwd);
    return;
  }
  // An allowlisted run hands Claude its own MCP config; a second one from extra_args would load servers outside the allowlist.
  const arg = userArgs.find((candidate) => MCP_CONFIG_ARG.test(candidate));
  if (arg === undefined) return;
  const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
  const error: StructuredError = {
    code: "SANDBOX_POLICY_VIOLATION",
    message: `${LABEL} extra_args contains ${JSON.stringify(flagName)}, which can start an arbitrary local MCP server process with your privileges. ` +
      (policy === "allowlist"
        ? "It is refused while mcp_allowlist selects the MCP servers of this run."
        : "It is refused in write mode unless inherit_mcp is true and allow_unsandboxed_write is true."),
    retryable: false,
  };
  throw error;
}

/** Adds the native subagent tools to every user-provided deny list, so the user's own denials stay and the tools go too. */
function denyNativeSubagentTools(args: readonly string[]): { args: string[]; merged: boolean } {
  const withTools = (value: string): string => {
    const tools = value.split(",").map((tool) => tool.trim()).filter(Boolean);
    return [...new Set([...tools, ...NATIVE_SUBAGENT_TOOLS.split(",")])].join(",");
  };
  let merged = false;
  const result: string[] = [];
  args.forEach((arg, index) => {
    const inline = DISALLOWED_TOOLS_FLAGS.find((flag) => arg.startsWith(`${flag}=`));
    if (inline) {
      merged = true;
      result.push(`${inline}=${withTools(arg.slice(inline.length + 1))}`);
      return;
    }
    const isFlag = (DISALLOWED_TOOLS_FLAGS as readonly string[]).includes(arg);
    const isFlagValue = index > 0 && (DISALLOWED_TOOLS_FLAGS as readonly string[]).includes(args[index - 1]) && !arg.startsWith("-");
    if (isFlag) merged = true;
    // The flag's first value carries the merged list; a flag without any value gets one.
    if (isFlagValue) result.push(withTools(arg));
    else {
      result.push(arg);
      const next = args[index + 1];
      if (isFlag && (next === undefined || next.startsWith("-"))) result.push(NATIVE_SUBAGENT_TOOLS);
    }
  });
  return { args: result, merged };
}

function parseAuthStatus(stdout: string): boolean | undefined {
  const parsed = tryParseJson(stdout);
  if (!isObject(parsed)) return undefined;
  for (const key of ["loggedIn", "authenticated", "logged_in"]) {
    if (typeof parsed[key] === "boolean") return parsed[key];
  }
  return undefined;
}

function claudeUsage(result: JsonObject): UsageStats | undefined {
  const usage = isObject(result.usage) ? result.usage : {};
  return compactUsage({
    input_tokens: asNumber(usage.input_tokens),
    output_tokens: asNumber(usage.output_tokens),
    cached_input_tokens: asNumber(usage.cache_read_input_tokens),
    cost_usd: asNumber(result.total_cost_usd) ?? asNumber(result.cost_usd),
  });
}

/** Distinct tool names listed in the legacy denial warning; the count always covers every denial. */
const MAX_WARNING_TOOL_NAMES = 8;
const MAX_DENIAL_TOOL_CHARS = 64;

/** Legacy one-line denial warning; tool names are redacted and bounded, the total count is exact. */
function describeDenials(denials: readonly unknown[], extraSecrets: readonly string[]): string {
  const names = new Set<string>();
  for (const denial of denials.slice(0, MAX_INSPECTED_DENIALS)) {
    const raw = (isObject(denial) ? asString(denial.tool_name) : undefined) ?? "unknown";
    names.add(redactSecrets(raw, [...extraSecrets]).slice(0, MAX_DENIAL_TOOL_CHARS));
    if (names.size >= MAX_WARNING_TOOL_NAMES) break;
  }
  return `Claude denied ${denials.length} tool call(s): ${[...names].join(", ")}.`;
}

/** Tools whose target is a path or glob that `--restricted` confines to the working directory. */
const FILE_TOOLS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
/** Tools the readonly profile does not offer at all (writes, shell, network, plan and subagent tools). */
const NON_READONLY_TOOLS: ReadonlySet<string> = new Set([
  "Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "PowerShell", "WebFetch", "WebSearch",
  "ExitPlanMode", "EnterPlanMode", "Task", "Agent",
]);
const MAX_ACCESS_DENIAL_GROUPS = 8;
/** Denials inspected per run; a flood of denied calls cannot make `finish()` do unbounded work. */
const MAX_INSPECTED_DENIALS = 256;
const MAX_DENIAL_TARGET_CHARS = 120;
/** A tool error that says the call was refused because of the `--restricted` file confinement. */
const RESTRICTED_ERROR = /--restricted|confines the file tools|\bis outside\b/i;
const GLOB_METACHARACTERS = /[*?[{]/;
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** Whether a tool target (a literal path, or a Glob pattern whose literal prefix is a path) resolves outside `cwd`; purely lexical. */
function targetOutsideCwd(target: string, cwd: string, isGlob: boolean): boolean {
  // Only Glob.pattern is a glob expression; literal paths for Read/Grep/LS may contain `[` or `{` in real filenames.
  const literal = isGlob ? target.split(GLOB_METACHARACTERS)[0] || "." : target;
  const expanded = literal === "~" || /^~[\\/]/.test(literal) ? posix.join(homedir(), literal.slice(2)) : literal;
  const windowsCwd = WINDOWS_ABSOLUTE.test(cwd);
  const windowsTarget = WINDOWS_ABSOLUTE.test(expanded);
  const absoluteTarget = windowsTarget || expanded.startsWith("/");
  // A path of the other syntax family can never be inside `cwd`.
  if (absoluteTarget && windowsTarget !== windowsCwd) return true;
  const lib = windowsCwd ? win32 : posix;
  const remainder = lib.relative(lib.resolve(cwd), lib.resolve(cwd, expanded));
  return remainder === ".." || remainder.startsWith(`..${lib.sep}`) || lib.isAbsolute(remainder);
}

/**
 * The path or glob a file tool was called with; never any other tool input. `pattern` is a path only for Glob: for
 * Grep it is a search regex (`/etc/passwd` there is text to find, not a file read).
 */
function fileToolTarget(tool: string, input: unknown): { target: string; isGlob: boolean } | undefined {
  if (!isObject(input)) return undefined;
  const keys = tool === "Glob" ? ["file_path", "path", "pattern"] : ["file_path", "path"];
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return { target: value, isGlob: tool === "Glob" && key === "pattern" };
  }
  return undefined;
}

/**
 * Groups the typed `permission_denials` of a result by (kind, tool): bounded, with at most one redacted and truncated
 * sample target per group. Only file tools contribute a target (a path or a Glob pattern); a Bash command body or any other
 * tool input is never copied.
 */
function classifyDenials(
  denials: readonly unknown[],
  cwd: string | undefined,
  restrictedErrorIds: ReadonlySet<string>,
  extraSecrets: readonly string[],
  mode: RunMode | undefined,
): AccessDenial[] {
  // `--restricted` confinement and the readonly tool allowlist exist only in the readonly profile; a write run's denials
  // come from the permission policy, so they are never blamed on confinement.
  const readonlyProfile = mode !== "write";
  const groups = new Map<string, AccessDenial>();
  for (const denial of denials.slice(0, MAX_INSPECTED_DENIALS)) {
    if (!isObject(denial)) continue;
    const tool = redactSecrets(asString(denial.tool_name) ?? "unknown", [...extraSecrets]).slice(0, MAX_DENIAL_TOOL_CHARS);
    const isFileTool = FILE_TOOLS.has(tool);
    const extracted = isFileTool ? fileToolTarget(tool, denial.tool_input) : undefined;
    const target = extracted?.target;
    const toolUseId = asString(denial.tool_use_id);
    let kind: AccessDenialKind = "permission_denied";
    if (readonlyProfile && isFileTool) {
      const outside = extracted !== undefined && cwd !== undefined && targetOutsideCwd(extracted.target, cwd, extracted.isGlob);
      if (outside || (toolUseId !== undefined && restrictedErrorIds.has(toolUseId))) kind = "outside_cwd";
    } else if (readonlyProfile && NON_READONLY_TOOLS.has(tool)) kind = "tool_not_allowed";
    const key = `${kind}\u0000${tool}`;
    let group = groups.get(key);
    if (!group) {
      if (groups.size >= MAX_ACCESS_DENIAL_GROUPS) continue;
      group = { kind, tool, count: 0 };
      groups.set(key, group);
    }
    group.count += 1;
    if (group.sample_target === undefined && target !== undefined) {
      group.sample_target = redactSecrets(target, [...extraSecrets]).slice(0, MAX_DENIAL_TARGET_CHARS);
    }
  }
  return [...groups.values()];
}

function describeOutsideCwd(denials: readonly AccessDenial[]): string {
  const count = denials.filter((denial) => denial.kind === "outside_cwd").reduce((sum, denial) => sum + denial.count, 0);
  return `Claude --restricted confined file tools to the working directory; ${count} read(s) outside it were denied.`;
}

/** Finds the `type: "result"` object in a JSON value (object or array of messages). */
function findResult(value: unknown): JsonObject | undefined {
  if (isObject(value)) {
    // A tool_result (or any other stream event) may carry a `result` field; it is never the run's final result.
    if (isNonResultEvent(value)) return undefined;
    return value.type === "result" || "result" in value || "is_error" in value ? value : undefined;
  }
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index -= 1) {
      const item: unknown = value[index];
      if (isObject(item) && item.type === "result") return item;
    }
  }
  return undefined;
}

/** Event types that only `--output-format stream-json` emits; a lone `result` object is also valid legacy output. */
const STREAM_EVENT_TYPES: ReadonlySet<string> = new Set(["system", "assistant", "user"]);
const MAX_ASSISTANT_ERROR_BYTES = 2_048;
/** Tool calls still waiting for their result; beyond this the oldest is forgotten (its result then yields no stall event). */
const MAX_OPEN_TOOL_CALLS = 128;

/** Plain text of a tool_result body: a string, or the text blocks of a content array. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: unknown) => (isObject(block) && typeof block.text === "string" ? block.text : "")).join("\n");
}

/** Messages of the `errors` array a result event carries (strings or `{ message }` objects), clipped to a byte budget. */
function resultErrorMessages(result: JsonObject): string {
  if (!Array.isArray(result.errors)) return "";
  const messages = (result.errors as unknown[])
    .map((entry) => (isObject(entry) ? asString(entry.message) : asString(entry)))
    .filter((message): message is string => message !== undefined && message.trim() !== "");
  // Redacted before it is cut, so a secret straddling the cut cannot leave a recognizable prefix behind.
  return truncateUtf8(redactSecrets(messages.join("\n")), MAX_DIAGNOSTIC_ERROR_BYTES).text;
}

function contentBlocks(event: JsonObject): JsonObject[] {
  const message = isObject(event.message) ? event.message : undefined;
  return Array.isArray(message?.content) ? message.content.filter(isObject) : [];
}

class ClaudeStreamParser implements AdapterStreamParser {
  private readonly lines = new BoundedLines();
  private readonly scrubbedLines = new BoundedLines();
  private readonly scrubbedRawText = new BoundedLines();
  private readonly tracker: ProgressTracker;
  private result?: JsonObject;
  private streamEvents = 0;
  private readonly denialScrubber = new DenialInputScrubber();
  private readonly diagnosticScrubber = new DenialInputScrubber();
  private lastMessageId?: string;
  /** Text of the latest assistant message: its content blocks arrive as separate events and are joined here, bounded. */
  private readonly lastAssistantText = new BoundedText();
  private readonly assistantErrors: string[] = [];
  private assistantErrorBytes = 0;
  private readonly actionEvents = new BoundedEventQueue<NormalizedActionEvent>();
  private readonly assistantTurns = new BoundedEventQueue<AssistantTurnEvent>();
  /** tool_use id -> what was called, so its tool_result can be reported as one normalized action. */
  private readonly openToolCalls = new Map<string, { tool: string; target?: string; variant?: string }>();
  /** The assistant message whose content blocks are still arriving. */
  private pendingTurn?: AssistantTurnEvent;
  /** ids of tool calls whose error result explicitly blames the `--restricted` confinement; bounded, no error text kept. */
  private readonly restrictedErrorIds = new Set<string>();

  constructor(private readonly extraSecrets: string[] = [], private readonly cwd?: string, private readonly mode?: RunMode) {
    this.tracker = new ProgressTracker(extraSecrets);
  }

  drainActionEvents(): NormalizedActionEvent[] {
    return this.actionEvents.drain();
  }

  /**
   * Returns only completed assistant turns. The runner drains after every line, so the message whose blocks are still
   * arriving stays pending: flushing it here would split one multi-block message into several text-only turns.
   */
  drainAssistantTurns(): AssistantTurnEvent[] {
    return this.assistantTurns.drain();
  }

  /** Ends the pending turn; called on a new message id, a non-assistant event, and `finish()`. */
  private flushTurn(): void {
    if (this.pendingTurn) this.assistantTurns.push(this.pendingTurn);
    this.pendingTurn = undefined;
  }

  /** Remembers only that a tool error mentioned the confinement; the text itself is dropped. */
  private noteRestrictedError(id: string, block: JsonObject): void {
    if (block.is_error !== true || !RESTRICTED_ERROR.test(toolResultText(block.content))) return;
    if (this.restrictedErrorIds.size >= MAX_OPEN_TOOL_CALLS) this.restrictedErrorIds.delete(this.restrictedErrorIds.keys().next().value!);
    this.restrictedErrorIds.add(id);
  }

  private recordToolResult(block: JsonObject): void {
    const id = asString(block.tool_use_id);
    const call = id === undefined ? undefined : this.openToolCalls.get(id);
    if (id === undefined || !call) return;
    this.openToolCalls.delete(id);
    const outcomeStatus = block.is_error === true ? "error" : "ok";
    const outcomeSignature = actionOutcomeSignature(outcomeStatus, toolResultText(block.content), (text) => redactSecrets(text));
    this.actionEvents.push({ ...call, outcomeStatus, ...(outcomeSignature !== undefined ? { outcomeSignature } : {}) });
  }

  pushLine(line: string): void {
    if (!line.trim()) {
      if (this.scrubbedRawText.length) this.scrubbedRawText.push(line);
      return;
    }
    // Track whether this line starts inside an already-open multi-line JSON document BEFORE scrubbing advances state:
    // a nested single-line object (e.g. a `tool_input` value on its own line) must never be parsed as a top-level event/result.
    const insideMultiline = this.diagnosticScrubber.active;
    // Scrub every diagnostic line in stream order BEFORE filtering or truncating so split key/colon lines never drop context.
    const scrubbed = this.scrubWith(this.diagnosticScrubber, line);
    // Once stream-json events flow, every line is one event; keeping the raw lines would only copy tool output.
    if (this.streamEvents === 0) {
      this.lines.push(line);
      this.scrubbedLines.push(scrubbed);
    }
    if (insideMultiline) {
      this.scrubbedRawText.push(scrubbed);
      return;
    }
    const parsed = tryParseJson(line);
    // Standalone JSON primitives (e.g. a split property name `"tool_input"` on its own line) are not events; keep the scrubbed text.
    if (parsed === undefined || (!isObject(parsed) && !Array.isArray(parsed))) {
      this.scrubbedRawText.push(scrubbed);
      return;
    }
    if (isObject(parsed) && typeof parsed.type === "string") this.handleEvent(parsed);
    const found = findResult(parsed);
    if (found) this.result = found;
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

  /**
   * Drops tool_result bodies, tool_use_result mirrors, assistant tool_use inputs, and permission_denials[].tool_input
   * from stdout.log; every other line is kept verbatim. Handles single-line JSON events, buffered JSON arrays, and
   * pretty-printed multi-line JSON (including single-line items nested inside multi-line arrays and key/colon line breaks).
   */
  sanitizeLogLine(line: string): string {
    return this.scrubWith(this.denialScrubber, line);
  }

  private scrubWith(scrubber: DenialInputScrubber, line: string): string {
    const trimmed = line.trim();
    // Only take the standalone single-line JSON fast path when no outer multi-line container is open; otherwise a single-line
    // denial object nested inside a multi-line `permission_denials: [` array would lose its outer context.
    if (!scrubber.active && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
      const parsed = tryParseJson(line);
      if (parsed !== undefined) {
        const scrubbed = scrubParsedClaudePayload(parsed, CLAUDE_SCRUB_MARKERS);
        return scrubbed.changed ? JSON.stringify(scrubbed.value) : line;
      }
    }
    if (
      !scrubber.active
      && !line.includes('"permission_denials"')
      && !line.includes('"tool_result"')
      && !line.includes('"tool_use_result"')
      && !line.includes('"tool_use"')
      && !line.includes('"content"')
      && !line.includes("{")
      && !line.includes("[")
    ) {
      return line;
    }
    return scrubber.scrub(line, CLAUDE_SCRUB_MARKERS);
  }

  private handleEvent(event: JsonObject): void {
    const type = event.type as string;
    if (STREAM_EVENT_TYPES.has(type)) this.streamEvents += 1;
    if (type === "system" && event.subtype === "init") {
      this.tracker.setSessionId(asString(event.session_id));
    } else if (type === "assistant") {
      this.handleAssistant(event);
    } else if (type === "user") {
      this.flushTurn();
      // Tool results only update the step status and the stall detector's outcome; their content is never stored.
      for (const block of contentBlocks(event)) {
        const id = block.type === "tool_result" ? asString(block.tool_use_id) : undefined;
        if (!id) continue;
        this.tracker.recordToolEnd(id, block.is_error !== true);
        this.noteRestrictedError(id, block);
        this.recordToolResult(block);
      }
    } else if (type === "result") {
      this.flushTurn();
      this.tracker.setSessionId(asString(event.session_id));
    }
  }

  private handleAssistant(event: JsonObject): void {
    const message = isObject(event.message) ? event.message : {};
    const messageId = asString(message.id);
    // stream-json emits one assistant event per content block, all sharing one message id.
    const newMessage = messageId === undefined || messageId !== this.lastMessageId;
    if (newMessage) {
      this.tracker.noteTurn();
      this.flushTurn();
      this.pendingTurn = { textLength: 0, hadToolCall: false };
    }
    this.lastMessageId = messageId;
    const turn = this.pendingTurn ??= { textLength: 0, hadToolCall: false };
    const texts: string[] = [];
    for (const block of contentBlocks(event)) {
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
        this.tracker.appendText(block.text);
        turn.textLength += block.text.length;
      } else if (block.type === "tool_use") {
        const name = asString(block.name) ?? "tool";
        const target = safeToolTarget(block.input, this.extraSecrets);
        const variant = safeToolVariant(block.input);
        const id = asString(block.id);
        this.tracker.recordToolStart(name, target, id, variant);
        turn.hadToolCall = true;
        if (id !== undefined) this.rememberToolCall(id, { tool: name, ...(target ? { target } : {}), ...(variant ? { variant } : {}) });
      }
    }
    if (texts.length > 0) {
      // Blocks of one message share its id and are concatenated; a new message replaces the previous one's text.
      if (newMessage) this.lastAssistantText.clear();
      this.lastAssistantText.append(texts.join(""));
    }
    const errorKind = asString(event.error);
    if (errorKind && this.assistantErrorBytes < MAX_ASSISTANT_ERROR_BYTES) {
      const detail = `${errorKind}${texts.length ? `: ${texts.join("")}` : ""}`;
      const clipped = truncateUtf8(redactSecrets(detail), MAX_ASSISTANT_ERROR_BYTES - this.assistantErrorBytes).text;
      this.assistantErrors.push(clipped);
      this.assistantErrorBytes += Buffer.byteLength(clipped);
    }
  }

  private rememberToolCall(id: string, call: { tool: string; target?: string; variant?: string }): void {
    if (this.openToolCalls.size >= MAX_OPEN_TOOL_CALLS) this.openToolCalls.delete(this.openToolCalls.keys().next().value!);
    this.openToolCalls.set(id, call);
  }

  finish(input: FinishParseInput): ParsedAdapterResult {
    this.flushTurn();
    const streamMode = this.streamEvents > 0;
    // Pretty-printed or multi-line single JSON payload.
    if (!this.result && !streamMode && this.lines.length > 1) this.result = findResult(tryParseJson(this.lines.text()));
    const warnings = streamWarnings(input);
    const result = this.result;

    if (!result) {
      const scrubbedRaw = this.scrubbedRawText.text().trim();
      const scrubbedLines = this.scrubbedLines.text().trim();
      if (!exitedCleanly(input)) {
        // In stream-json mode the raw lines carry tool output (file contents), so only explicit CLI/assistant errors
        // and stderr may reach the classifier; otherwise a file that mentions "rate limit" would trigger a cooldown.
        const reported = streamMode
          ? this.assistantErrors.join("\n").trim() || scrubbedRaw || undefined
          : scrubbedRaw || scrubbedLines || undefined;
        return classifiedFailure(LABEL, input, reported, "NON_ZERO_EXIT", { warnings, summary: streamMode ? this.lastAssistantText.text() : undefined });
      }
      return degradedOrParseError(LABEL, input, streamMode ? this.lastAssistantText.text() : scrubbedRaw, "no result object", {
        // Typed assistant messages arrived, so the text is the model's own prose, never a CLI diagnostic.
        allowStdoutErrorClassification: !streamMode,
      });
    }

    const usage = claudeUsage(result);
    // An empty or missing final result must not discard the assistant text already streamed.
    const resultText = asString(result.result) ?? "";
    const text = resultText || this.lastAssistantText.text();
    const subtype = asString(result.subtype) ?? "";
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials : [];
    const accessDenials = classifyDenials(denials, this.cwd, this.restrictedErrorIds, this.extraSecrets, this.mode);
    if (denials.length > 0) warnings.push(describeDenials(denials, this.extraSecrets));
    if (accessDenials.some((denial) => denial.kind === "outside_cwd")) warnings.push(describeOutsideCwd(accessDenials));
    const isError = result.is_error === true || subtype.startsWith("error");

    if (isError || !exitedCleanly(input)) {
      // The answer text is only diagnostic evidence when the CLI itself flagged an error; with a bare non-zero exit
      // it is model prose (a review may mention "quota" or "rate limit") and must not drive failure classification.
      const assistantErrors = this.assistantErrors.join("\n").trim();
      // error_during_execution carries its reasons in `errors[]` with an empty `result`; earlier assistant errors are the last resort.
      const message = isError
        ? resultText || resultErrorMessages(result) || assistantErrors || (subtype ? `result subtype ${subtype}` : undefined)
        : assistantErrors || undefined;
      // When the CLI flagged an error and no assistant text was streamed, `text` is only the error message itself; keeping
      // it out of the summary leaves the shared/write safe_to_reroute decision to real partial output.
      const assistantText = this.lastAssistantText.text();
      const summary = isError ? (assistantText.trim() === (message ?? "").trim() ? "" : assistantText) : text;
      return {
        ...classifiedFailure(LABEL, input, message, "NON_ZERO_EXIT", {
          usage,
          warnings,
          summary,
          details: {
            subtype: safeDetailLabel(subtype),
            is_error: result.is_error === true,
            ...(denials.length > 0 ? { permission_denials: denials.length } : {}),
          },
        }),
        ...(accessDenials.length > 0 ? { accessDenials } : {}),
      };
    }

    return {
      ok: true,
      summary: redactSecrets(text),
      ...(usage ? { usage } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(accessDenials.length > 0 ? { accessDenials } : {}),
    };
  }
}

export interface ClaudeAdapterOptions {
  /** The managed MCP config file (default: the platform's, see `claudeManagedMcpPath`); tests point it elsewhere. */
  managedMcpPath?: string;
}

/**
 * Claude Code with a managed MCP config loads only its servers and refuses `--strict-mcp-config`, so a run that must
 * switch MCP off or select an allowlist cannot; an inheriting run may go ahead unless a managed server is the orchestrator.
 * Returns true when the managed config decides the run's MCP servers (nothing else is passed then).
 */
async function assertManagedMcpPolicy(path: string, input: BuildInvocationInput): Promise<boolean> {
  const policy = mcpRunPolicy(input).kind;
  const managed = await readClaudeManagedMcpServers(path, policy);
  if (managed === undefined) return false;
  if (policy !== "inherit") {
    throw mcpPolicyViolation(
      `${LABEL} has a managed MCP config (${path}), which takes exclusive control of MCP servers: Claude refuses ` +
      "--strict-mcp-config and --mcp-config while it exists, so this run cannot " +
      (policy === "off" ? "switch its MCP servers off (readonly runs and inherit_mcp = false need that)." : "load only the mcp_allowlist servers.") +
      " Ask the administrator to change it, or use another harness.",
    );
  }
  const orchestrator = managed.filter((server) => isOrchestratorMcpServer(server.name, server.definition)).map((server) => server.name);
  if (orchestrator.length > 0) {
    throw mcpPolicyViolation(
      `${LABEL}'s managed MCP config (${path}) defines the agent-router orchestrator (${orchestrator.map((name) => JSON.stringify(name)).join(", ")}), ` +
      "and Claude cannot switch a managed server off for one run (inherit_mcp = false cannot either while that config exists); " +
      "a worker may never load it. Ask the administrator to remove it, or use another harness.",
      { servers: orchestrator },
    );
  }
  return true;
}

export class ClaudeAdapter implements CliAdapter {
  readonly driver = "claude" as const;
  constructor(private readonly options: ClaudeAdapterOptions = {}) {}
  readonly securityGuarantees: Record<RunMode, SecurityGuarantee> = {
    readonly: "tool_allowlist",
    write: "tool_allowlist",
  };
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "cwd_only", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
  };
  /**
   * Readonly: `--restricted` and `--tools Read,Glob,Grep` leave no skill or subagent tool, and `--strict-mcp-config` with
   * `--disallowed-tools mcp__*` loads no MCP server. Write: subagent depth is clamped through `--settings`, and MCP is either
   * off (`--strict-mcp-config`) or limited to a per-job `--mcp-config` holding only the allowlisted servers.
   */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "native", skills: "readonly_disabled", native_subagents: "disabled_in_mode", mcp_isolation: "enforced" },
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

    const auth = await execProbe(binary.binaryPath!, ["auth", "status", "--json"], timeoutMs);
    const loggedIn = parseAuthStatus(auth.stdout);
    let authStatus: HarnessHealth["auth_status"] = "unknown";
    let note: string | undefined;
    if (loggedIn === true && auth.ok) authStatus = "ready";
    else if (loggedIn === false) {
      authStatus = "unauthenticated";
      note = "Run `claude auth login` (or `claude /login`) to authenticate.";
    } else if (auth.timedOut) note = "`claude auth status --json` timed out.";
    else note = `Could not determine auth status (exit ${auth.exitCode ?? "n/a"}).`;

    return healthNow(base, {
      installed: true,
      binary_path: binary.binaryPath,
      version: binary.version,
      auth_status: authStatus,
      ...(note ? { note } : {}),
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    const nativeEffort = this.mapEffort(input.effort);
    const tempFiles: string[] = [];
    const userArgs = input.harness.extra_args ?? [];
    assertSandboxExtraArgs(LABEL, userArgs, {
      mode: input.mode,
      allowUnsandboxedWrite: input.allowUnsandboxedWrite,
      readonlyForbidden: FORBIDDEN_READONLY_ARGS,
      writeForbidden: FORBIDDEN_WRITE_BYPASS_ARGS,
    });
    await assertWriteMcpConfigArgs(input, userArgs);
    const launch = requireLaunch(input.harness.binary);
    const managedMcp = await assertManagedMcpPolicy(this.options.managedMcpPath ?? claudeManagedMcpPath(), input);
    // stream-json lets a timed-out job keep its partial progress; extra_args may still pick another format.
    const formatChosen = userArgs.some((arg) => arg === "--output-format" || arg.startsWith("--output-format="));
    const args = [
      "-p",
      ...(formatChosen ? [] : ["--output-format", "stream-json", "--verbose"]),
      "--no-session-persistence",
      "--model", input.model.cli_model,
      ...(isExplicitEffort(nativeEffort) ? ["--effort", nativeEffort] : []),
    ];

    // A readonly run always carries the readonly instruction, after any caller context.
    const systemPrompt = input.mode === "readonly"
      ? (input.systemContext ? `${input.systemContext}\n\n${CLAUDE_READONLY_INSTRUCTION}` : CLAUDE_READONLY_INSTRUCTION)
      : input.systemContext;
    if (systemPrompt) {
      const systemFile = await writePrivateFile(input.jobDir, SYSTEM_PROMPT_FILE, systemPrompt);
      tempFiles.push(systemFile);
      args.push("--append-system-prompt-file", systemFile);
    }

    if (input.mode === "readonly") {
      args.push(
        "--tools", READONLY_TOOLS,
        "--restricted",
        "--permission-mode", "plan",
        "--permission-prompts", "none",
        "--strict-mcp-config",
        "--disallowed-tools", "mcp__*",
      );
    } else {
      args.push(
        "--permission-mode", input.harness.write_permission_mode ?? "acceptEdits",
        "--permission-prompts", "none",
      );
    }

    let extraArgs = userArgs;
    const control = input.nativeSubagents;
    const lowersDepth = control !== undefined && control.discoveredMaxDepth !== undefined && control.maxDepth < control.discoveredMaxDepth;
    // Depth 0 means no native subagents at all, whether the policy or the configured depth limit asks for it.
    const disablesSubagents = control !== undefined && (control.policy === "off" || control.maxDepth === 0);
    const clampDepth = input.mode === "write" && control !== undefined && (disablesSubagents || lowersDepth);
    let envOverrides: Record<string, string> | undefined;
    const warnings: string[] = [];
    let secrets: string[] | undefined;
    if (input.mode === "readonly") {
      // `--restricted` skips the user's settings.json, so its allowlisted auth/endpoint variables are forwarded as env.
      const forwarded = await inspectClaudeReadonlyForwardedEnv(input.env ?? process.env, input.cwd, {
        extraRepoRoots: input.sourceCwd !== undefined ? [input.sourceCwd] : [],
      });
      warnings.push(...forwarded.warnings);
      if (forwarded.names.length > 0) envOverrides = { ...forwarded.env };
      if (forwarded.secrets.length > 0) secrets = forwarded.secrets;
    }
    if (input.mode === "write") {
      const policy = mcpRunPolicy(input);
      if (policy.kind === "off") args.push("--strict-mcp-config");
      if (policy.kind === "allowlist") {
        // Only the allowlisted servers go into a private per-job config; `--strict-mcp-config` makes Claude ignore every other source.
        const projectDirs = [input.cwd, ...(input.sourceCwd !== undefined ? [input.sourceCwd] : [])];
        const allowlisted = await writeClaudeMcpAllowlistConfig(input.jobDir, input.env ?? process.env, projectDirs, policy.names);
        tempFiles.push(allowlisted.path);
        args.push("--strict-mcp-config", "--mcp-config", allowlisted.path);
        warnings.push(...allowlisted.warnings);
        if (allowlisted.secrets.length > 0) secrets = [...(secrets ?? []), ...allowlisted.secrets];
      }
      if (policy.kind === "inherit" && !managedMcp) {
        // A worker never loads the orchestrator: when the config defines it, or plugins may declare servers that cannot be
        // inspected, only the other verified servers are handed over (`--strict-mcp-config` then skips every plugin server).
        const projectDirs = [input.cwd, ...(input.sourceCwd !== undefined ? [input.sourceCwd] : [])];
        const env = input.env ?? process.env;
        const inherited = await writeClaudeInheritMcpConfig(input.jobDir, env, projectDirs, {
          pluginMcpUnverified: await mayLoadClaudePluginMcp(env, userArgs),
        });
        if (inherited?.path) {
          tempFiles.push(inherited.path);
          args.push("--strict-mcp-config", "--mcp-config", inherited.path);
          if (inherited.secrets.length > 0) secrets = [...(secrets ?? []), ...inherited.secrets];
        }
        warnings.push(...inherited?.warnings ?? []);
      }
    }
    if (clampDepth) {
      const depth = String(disablesSubagents ? 0 : control.maxDepth);
      // The env block of the user's settings.json outranks the process environment, so the clamp also goes through
      // a per-job `--settings` file; the environment variable stays as a second layer.
      const settingsFile = await writePrivateFile(input.jobDir, SETTINGS_FILE, JSON.stringify({ env: { [SUBAGENT_DEPTH_ENV]: depth } }));
      tempFiles.push(settingsFile);
      args.push("--settings", settingsFile);
      if (disablesSubagents) {
        const denied = denyNativeSubagentTools(userArgs);
        extraArgs = denied.args;
        if (!denied.merged) args.push("--disallowed-tools", NATIVE_SUBAGENT_TOOLS);
      }
      envOverrides = { ...envOverrides, [SUBAGENT_DEPTH_ENV]: depth };
    }
    args.push(...extraArgs);

    return {
      command: launch.command,
      args: [...launch.prefixArgs, ...args],
      stdin: input.prompt,
      // extra_args may force buffered `json` output; only the final args decide whether events stream.
      outputMode: outputModeFor(args, ["--output-format"], "stream-json"),
      ...(envOverrides ? { envOverrides } : {}),
      ...(secrets ? { secrets } : {}),
      tempFiles,
      warnings,
      nativeEffort,
    };
  }

  createStreamParser(options?: StreamParserOptions): AdapterStreamParser {
    return new ClaudeStreamParser(options?.extraSecrets, options?.cwd, options?.mode);
  }
}
