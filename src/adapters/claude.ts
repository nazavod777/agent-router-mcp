import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { HarnessConfig } from "../config/schema.js";
import { redactSecrets, registeredMultilineSecretPieces } from "../logging.js";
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
/**
 * Appended as the last line of every write run's prompt (stdin), so the argv and the caller's system prompt stay exactly as
 * configured. A file rewritten through Bash is not an edit event, so the write-progress gate of the soft timeout misses it.
 */
export const CLAUDE_WRITE_EDIT_HINT =
  "Tool note: change source files with the Edit and Write tools, not with shell sed, python3, or redirection rewrites.";
const DISALLOWED_TOOLS_FLAGS = ["--disallowed-tools", "--disallowedTools"] as const;
/**
 * Flags that would widen tools, permissions, MCP servers or settings beyond the readonly profile built below: plugins and
 * custom agents add tools and instructions, `--betas` and `--setting-sources` change what the CLI loads, `--worktree`/`-w`
 * writes a git worktree, and `--resume`/`-r` continues a session whose earlier tool grants are unknown.
 */
const FORBIDDEN_READONLY_ARGS = new RegExp(`^(?:${[
  "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode", "--tools",
  "--allowedTools", "--allowed-tools", "--mcp-config", "--settings", "--add-dir", ...DISALLOWED_TOOLS_FLAGS,
  "--plugin-dir", "--agents", "--agent", "--betas", "--setting-sources", "--worktree", "-w", "--resume", "-r",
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

/** The effort Claude really runs a route at; the adapter's argv and every routing decision share this one mapping. */
export function claudeNativeEffort(effort: string): string {
  return mapEffortWith(EFFORT_SYNONYMS, effort);
}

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

/**
 * Event types that only `--output-format stream-json` emits; a lone `result` object is also valid legacy output. The
 * partial-message events (`--include-partial-messages`: the `stream_event` envelope and the bare Messages API stream
 * events) count too, so a run that starts with deltas and dies before `system.init` is still judged in stream mode and
 * its raw event lines never become the fallback error message.
 */
const STREAM_EVENT_TYPES: ReadonlySet<string> = new Set([
  "system", "assistant", "user",
  "stream_event", "message_start", "message_delta", "message_stop", "content_block_start", "content_block_delta", "content_block_stop",
]);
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Content block types that carry model reasoning. Only a fingerprint of their payload is kept, never the text. */
const THINKING_BLOCK_TYPES: ReadonlySet<string> = new Set(["thinking", "redacted_thinking", "reasoning"]);
/** Stands in for a redacted_thinking block without `data`: the block itself still shows the model is reasoning. */
const REDACTED_THINKING_PAYLOAD = "[redacted_thinking]";
/**
 * Reasoning fingerprints remembered per run; a block or delta seen among them again is a replay, not new progress. Large
 * enough that one message with hundreds of thinking blocks never evicts its own first block before a replay of it.
 */
const MAX_THINKING_FINGERPRINTS = 512;
/** Assistant message payloads remembered per run, so a replayed message (with or without an id) counts nothing. */
const MAX_ASSISTANT_MESSAGE_FINGERPRINTS = 512;
/**
 * Reasoning blocks and deltas that may refresh liveness between two real progress events (text, a tool call, a tool
 * result, or the result). The fingerprint memory is bounded, so a wrapper replaying a cycle longer than it would otherwise
 * look like new reasoning forever; a genuine thinking phase stays alive for this many fresh blocks or deltas.
 */
const MAX_THINKING_REFRESHES_WITHOUT_PROGRESS = 1_024;
/** What a reasoning payload is replaced with in stdout.log and in fallback diagnostics. */
const THINKING_OMITTED = "[thinking omitted from log]";
/** The fields that hold the reasoning payload, per reasoning block or delta type. */
const THINKING_PAYLOAD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  thinking: ["thinking"],
  thinking_delta: ["thinking"],
  redacted_thinking: ["data"],
  reasoning: ["text", "reasoning", "summary"],
};
/** Deeper subtrees are left to `scrubParsedClaudePayload`, which runs next and replaces them (it fails closed at depth 32). */
const MAX_THINKING_SCRUB_DEPTH = 64;

/**
 * The reasoning payload fields of a block or delta type, or undefined. Only the table's own keys count, so an event typed
 * `constructor` or `toString` never resolves to an inherited Object.prototype member.
 */
function thinkingPayloadFields(type: unknown): readonly string[] | undefined {
  return typeof type === "string" && Object.hasOwn(THINKING_PAYLOAD_FIELDS, type) ? THINKING_PAYLOAD_FIELDS[type] : undefined;
}

/**
 * Replaces every reasoning payload in a parsed Claude value (assistant thinking blocks, redacted_thinking data, reasoning
 * blocks, and `thinking_delta` deltas, bare or inside a `stream_event` envelope) with `THINKING_OMITTED`.
 */
function scrubThinkingPayloads(value: unknown): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (node: unknown, depth: number): unknown => {
    if (depth > MAX_THINKING_SCRUB_DEPTH) return node;
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    if (!isObject(node)) return node;
    const fields = thinkingPayloadFields(node.type);
    // A null-prototype copy keeps a parsed `__proto__` member as an ordinary own key instead of a prototype change.
    const out = Object.create(null) as JsonObject;
    for (const [key, child] of Object.entries(node)) {
      if (fields?.includes(key) && child !== undefined && child !== null && child !== THINKING_OMITTED) {
        changed = true;
        out[key] = THINKING_OMITTED;
      } else {
        out[key] = walk(child, depth + 1);
      }
    }
    return out;
  };
  const result = walk(value, 0);
  return { value: result, changed };
}

/** Every payload field of any reasoning type: what a member may hide while its object's `type` is not known yet. */
const ANY_THINKING_PAYLOAD_FIELD: ReadonlySet<string> = new Set(Object.values(THINKING_PAYLOAD_FIELDS).flat());

/**
 * Whether a member's value is reasoning: `thinking` text anywhere, and the payload fields of a reasoning-typed object. Before
 * the object's `type` member was seen (a writer that prints `data` ahead of `"type": "redacted_thinking"`), every field some
 * reasoning type carries is dropped too: the line is persisted before the type could be known, so it fails closed.
 */
function reasoningMemberScrub(objectType: string | undefined, typeSeen: boolean, key: string): "none" | "string" | "any" {
  if (thinkingPayloadFields(objectType)?.includes(key)) return "any";
  if (!typeSeen && ANY_THINKING_PAYLOAD_FIELD.has(key)) return "any";
  return key === "thinking" ? "string" : "none";
}

interface ReasoningFrame {
  kind: "object" | "array";
  /** The object's `type` member, once its value was seen. */
  type?: string;
  /** The object's `type` key was already seen, whatever its value. */
  typeSeen?: boolean;
  lastKey?: string;
  expectingKey: boolean;
  expectingValue: boolean;
}

type ReasoningSkip =
  | { kind: "none" }
  /** After `"key":` of a reasoning member, before its value; `nested` also drops an object or array value. */
  | { kind: "awaiting"; nested: boolean }
  | { kind: "container"; depth: number; inString: boolean; escaped: boolean };

/**
 * Line-by-line scrubber of reasoning members in pretty-printed JSON, where no single line parses on its own. It follows
 * the JSON structure across line breaks, so a `"thinking"` key, its colon, and its value on separate lines are still
 * found, and it remembers each object's `type` so `redacted_thinking.data` and `reasoning.text|reasoning|summary` are
 * dropped as well (when `type` comes before the payload, the order Claude prints). Bounded: nesting deeper than
 * `MAX_THINKING_SCRUB_DEPTH` is not tracked.
 */
class ReasoningMemberScrubber {
  private readonly stack: ReasoningFrame[] = [];
  /** Containers opened past the depth limit, so their closing brackets do not pop tracked frames. */
  private untracked = 0;
  private skip: ReasoningSkip = { kind: "none" };
  /** The latest string seen outside any tracked object on the current line: the key of a loose `"thinking": ...` member. */
  private looseKey?: string;

  /** True when no multi-line structure is open, so a complete single-line JSON value may be scrubbed on its own. */
  get settled(): boolean {
    return this.skip.kind === "none" && this.stack.length === 0 && this.untracked === 0;
  }

  scrub(line: string): string {
    // Plain text with no quote and no bracket can neither hold a member nor change the structure.
    if (this.settled && !/["{}[\]]/.test(line)) return line;
    this.looseKey = undefined;
    let out = "";
    let index = 0;
    while (index < line.length) {
      if (this.skip.kind === "awaiting") {
        const start = index;
        while (index < line.length && /\s/.test(line[index])) index += 1;
        out += line.slice(start, index);
        if (index >= line.length) break;
        const char = line[index];
        if (char === '"') {
          // A JSON string never spans lines; an unterminated one is dropped to the end of the line.
          index = readJsonString(line, index).nextIndex;
          out += JSON.stringify(THINKING_OMITTED);
          this.skip = { kind: "none" };
          this.valueDone();
          continue;
        }
        if ((char === "{" || char === "[") && this.skip.nested) {
          out += JSON.stringify(THINKING_OMITTED);
          this.skip = { kind: "container", depth: 1, inString: false, escaped: false };
          index += 1;
          continue;
        }
        // A scalar or a nested value that is not reasoning text: parsed normally.
        this.skip = { kind: "none" };
        continue;
      }
      if (this.skip.kind === "container") {
        index = this.consumeContainer(line, index);
        continue;
      }
      const char = line[index];
      if (char === '"') {
        const { token, nextIndex } = readJsonString(line, index);
        out += token;
        index = nextIndex;
        this.noteString(token);
        continue;
      }
      out += char;
      index += 1;
      this.noteStructural(char);
    }
    return out;
  }

  private top(): ReasoningFrame | undefined {
    return this.stack[this.stack.length - 1];
  }

  private noteString(token: string): void {
    const top = this.top();
    if (top === undefined && this.untracked === 0) {
      // A member outside any tracked object (a pretty-printed fragment such as `"thinking": "...",` on its own line).
      this.looseKey = jsonStringValue(token);
      return;
    }
    if (top?.kind !== "object" || this.untracked > 0) return;
    if (top.expectingKey) {
      top.lastKey = jsonStringValue(token);
      top.expectingKey = false;
    } else if (top.expectingValue) {
      if (top.lastKey === "type") top.type = jsonStringValue(token);
      top.expectingValue = false;
    }
  }

  private noteStructural(char: string): void {
    const top = this.top();
    if (char === ":") {
      if (top === undefined && this.untracked === 0) {
        if (this.looseKey === "thinking") this.skip = { kind: "awaiting", nested: false };
        this.looseKey = undefined;
        return;
      }
      if (top?.kind !== "object" || this.untracked > 0 || top.lastKey === undefined) return;
      const scrub = reasoningMemberScrub(top.type, top.typeSeen === true, top.lastKey);
      if (top.lastKey === "type") top.typeSeen = true;
      if (scrub === "none") top.expectingValue = true;
      else this.skip = { kind: "awaiting", nested: scrub === "any" };
      return;
    }
    if (!/\s/.test(char)) this.looseKey = undefined;
    if (char === "{" || char === "[") {
      if (top) top.expectingValue = false;
      if (this.untracked > 0 || this.stack.length >= MAX_THINKING_SCRUB_DEPTH) {
        this.untracked += 1;
        return;
      }
      this.stack.push({ kind: char === "{" ? "object" : "array", expectingKey: char === "{", expectingValue: false });
      return;
    }
    if (char === "}" || char === "]") {
      if (this.untracked > 0) this.untracked -= 1;
      else if (top?.kind === (char === "}" ? "object" : "array")) this.stack.pop();
      return;
    }
    if (char === "," && top?.kind === "object" && this.untracked === 0) {
      top.expectingKey = true;
      top.expectingValue = false;
      top.lastKey = undefined;
    }
  }

  /** The value of the current member was replaced; the object waits for `,` or its end. */
  private valueDone(): void {
    const top = this.top();
    if (top?.kind === "object") {
      top.expectingValue = false;
      top.lastKey = undefined;
    }
  }

  /** Drops the replaced container value up to its closing bracket; returns where the rest of the line resumes. */
  private consumeContainer(line: string, from: number): number {
    const skip = this.skip as Extract<ReasoningSkip, { kind: "container" }>;
    for (let index = from; index < line.length; index += 1) {
      const char = line[index];
      if (skip.inString) {
        if (skip.escaped) skip.escaped = false;
        else if (char === "\\") skip.escaped = true;
        else if (char === '"') skip.inString = false;
      } else if (char === '"') skip.inString = true;
      else if (char === "{" || char === "[") skip.depth += 1;
      else if ((char === "}" || char === "]") && --skip.depth === 0) {
        this.skip = { kind: "none" };
        this.valueDone();
        return index + 1;
      }
    }
    // A JSON string never spans lines.
    skip.inString = false;
    skip.escaped = false;
    return line.length;
  }
}

/** The JSON string token starting at `start` (its quotes included), or the rest of the line when it is unterminated. */
function readJsonString(line: string, start: number): { token: string; nextIndex: number } {
  for (let index = start + 1; index < line.length; index += 1) {
    if (line[index] === "\\") index += 1;
    else if (line[index] === '"') return { token: line.slice(start, index + 1), nextIndex: index + 1 };
  }
  return { token: line.slice(start), nextIndex: line.length };
}

/** The decoded value of a JSON string token; the raw inner text when it does not decode. */
function jsonStringValue(token: string): string {
  try {
    const parsed: unknown = JSON.parse(token);
    if (typeof parsed === "string") return parsed;
  } catch {
    // Not a complete JSON string: fall through to the raw text.
  }
  return token.replace(/^"/, "").replace(/"$/, "");
}

/** A bounded set of fingerprints; the oldest one is forgotten first. */
class BoundedFingerprints {
  private readonly seen = new Set<string>();

  constructor(private readonly limit: number) {}

  /** Remembers the fingerprint; true only when it was not already known. */
  addIfNew(fingerprint: string): boolean {
    if (this.seen.has(fingerprint)) return false;
    this.seen.add(fingerprint);
    if (this.seen.size > this.limit) this.seen.delete(this.seen.values().next().value!);
    return true;
  }

  clear(): void {
    this.seen.clear();
  }
}

/** The payload that tells one reasoning block from another, or undefined for an empty block (no progress). */
function thinkingPayload(block: JsonObject): string | undefined {
  if (block.type === "thinking") return nonEmptyString(block.thinking);
  if (block.type === "redacted_thinking") return nonEmptyString(block.data) ?? REDACTED_THINKING_PAYLOAD;
  if (block.type === "reasoning") return nonEmptyString(block.text) ?? nonEmptyString(block.reasoning) ?? nonEmptyString(block.summary);
  return undefined;
}

/**
 * The non-empty thinking text of a `content_block_delta` with a `thinking_delta`, either bare or wrapped in the
 * `stream_event` envelope that `--include-partial-messages` emits; undefined for every other event.
 */
function thinkingDeltaText(event: JsonObject): string | undefined {
  const inner = partialEvent(event);
  if (inner?.type !== "content_block_delta" || !isObject(inner.delta)) return undefined;
  return inner.delta.type === "thinking_delta" ? nonEmptyString(inner.delta.thinking) : undefined;
}

/** The Messages API stream event inside a `stream_event` envelope, or the bare event itself. */
function partialEvent(event: JsonObject): JsonObject | undefined {
  const inner = event.type === "stream_event" ? event.event : event;
  return isObject(inner) ? inner : undefined;
}

/** A short one-way fingerprint, so reasoning can be compared without being stored. */
function fingerprintOf(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("base64url");
}

/** Lines that may start a standalone JSON value other than an object or a string: an array, a number, true, false, null. */
const JSON_VALUE_START = /^[[\-0-9tfn]/;

/** True when the whole trimmed text is one valid JSON value (scalars included). */
function parsesAsJson(trimmed: string): boolean {
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Plain text rather than JSON: not blank, not starting like a JSON object or string fragment, and not a whole valid JSON
 * value either (an array, a finite number, `true`, `false`, `null`); a `[wrapper] ...` prefix is plain text. Stream events
 * start with `{`, so they are never parsed here.
 */
function isPlainTextLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("{") || trimmed.startsWith('"')) return false;
  return !JSON_VALUE_START.test(trimmed) || !parsesAsJson(trimmed);
}

/** A run of identical wrapper lines is summarized at least this often, so the log never loses its count for long. */
const MAX_COALESCED_REPEATS = 1_000;
/**
 * Copies of a line persisted verbatim before later identical copies are suppressed. The runner redacts every secret the
 * process registered (`registerSecretValues`, also other jobs' secrets this parser is never told about) as one literal
 * over the joined log text, so dropping a copy would split a multi-line secret that repeats a line; such a secret survives
 * coalescing unless it holds more than this many identical lines in a row.
 */
export const CLAUDE_VERBATIM_COPIES = 8;

/**
 * What `sanitizeLogLine` returns for a suppressed repeat. A runner that persists sanitized lines can skip such a line (its
 * newline included) when `isSuppressedClaudeLogLine(parser)` is true right after the call, and append `flushLogSummary()`
 * after the last line; a runner that does not still writes a bare newline in its place, which leaks nothing. The empty
 * string alone proves nothing: a pretty-printed JSON line whose whole content was scrubbed is empty too.
 */
export const CLAUDE_SUPPRESSED_LOG_LINE = "";

/**
 * True only when the latest `sanitizeLogLine` call of this Claude parser suppressed its line as a repeat of the previous
 * non-JSON line (so neither it nor its newline should be persisted); false for every other parser and every other line.
 */
export function isSuppressedClaudeLogLine(parser: AdapterStreamParser): boolean {
  return parser instanceof ClaudeStreamParser && parser.lastLogLineSuppressed;
}

/** The log line that stands for `count` suppressed copies of the previous line. */
export function repeatedLinesSummary(count: number): string {
  return `[... repeated ${count} identical non-JSON line(s) ...]`;
}

/** A PEM-style armor line (`-----BEGIN PRIVATE KEY-----`, `-----END PGP MESSAGE-----`). */
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]+-----/;
const PEM_END = /-----END [A-Z0-9 ]+-----/;
/** One unbroken run of base64, base64url, or hex characters: what the body lines of a key or certificate look like. */
const KEY_MATERIAL_LINE = /^\s*[A-Za-z0-9+/=_-]{16,}\s*$/;

/**
 * The non-empty lines of every known secret that spans lines: the job's secrets and environment values with a line break.
 * The runner redacts each secret as one literal over the joined log text, so a copy of any such line must never be dropped.
 */
function multilineSecretPieces(extraSecrets: readonly string[]): string[] {
  const envValues = Object.values(process.env).filter((value): value is string => typeof value === "string");
  const pieces = new Set<string>();
  for (const secret of [...extraSecrets, ...envValues]) {
    if (!/[\r\n]/.test(secret)) continue;
    for (const piece of secret.split(/\r?\n|\r/)) if (piece.trim() !== "") pieces.add(piece);
  }
  return [...pieces];
}

/** What the coalescer persists for one line, and whether that line was suppressed as a repeat. */
interface CoalescedLine {
  output: string;
  suppressed: boolean;
}

/**
 * Collapses consecutive identical non-JSON lines (a chatty wrapper printing the same banner or keepalive) in the persisted
 * log: the first `CLAUDE_VERBATIM_COPIES` copies are kept verbatim, later ones are counted, and a summary line is written when
 * the run ends (a different line arrives) or reaches `MAX_COALESCED_REPEATS`. A repeat is only suppressed while `isSafe`
 * approves its line (re-checked on every repeat so mid-stream secret registration immediately flushes and stops suppressing).
 */
class RepeatedLineCoalescer {
  private last?: string;
  /** Copies of `last` in a row, the first one included. */
  private copies = 0;
  /** Suppressed copies not yet summarized. */
  private repeats = 0;

  /** `candidate` is the line when it may be coalesced, undefined otherwise; `output` is what would be persisted. */
  next(candidate: string | undefined, output: string, isSafe: (line: string) => boolean): CoalescedLine {
    if (candidate !== undefined && candidate === this.last) {
      this.copies += 1;
      if (this.copies <= CLAUDE_VERBATIM_COPIES) return { output, suppressed: false };
      if (!isSafe(candidate)) {
        const summary = this.flush();
        return { output: summary === undefined ? output : `${summary}\n${output}`, suppressed: false };
      }
      this.repeats += 1;
      if (this.repeats < MAX_COALESCED_REPEATS) return { output: CLAUDE_SUPPRESSED_LOG_LINE, suppressed: true };
      return { output: this.flush()!, suppressed: false };
    }
    const summary = this.flush();
    this.last = candidate;
    this.copies = candidate === undefined ? 0 : 1;
    return { output: summary === undefined ? output : `${summary}\n${output}`, suppressed: false };
  }

  /** The summary of the pending run of repeats, if any; the count starts over. */
  flush(): string | undefined {
    if (this.repeats === 0) return undefined;
    const summary = repeatedLinesSummary(this.repeats);
    this.repeats = 0;
    return summary;
  }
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
  /** Fingerprints of reasoning blocks and deltas already counted; bounded, no reasoning text kept. */
  private readonly seenThinking = new BoundedFingerprints(MAX_THINKING_FINGERPRINTS);
  /** Fingerprints of assistant message payloads with a message id already handled, so a replayed message counts nothing. */
  private readonly seenAssistantMessages = new BoundedFingerprints(MAX_ASSISTANT_MESSAGE_FINGERPRINTS);
  /**
   * Fingerprints of id-less assistant message payloads since the last turn boundary (a user or result event). Without an
   * id only a back-to-back copy is provably a replay: the same text after another turn is a new answer.
   */
  private readonly seenIdlessAssistantMessages = new BoundedFingerprints(MAX_ASSISTANT_MESSAGE_FINGERPRINTS);
  /** Reasoning refreshes still allowed before the next real progress event. */
  private thinkingRefreshesLeft = MAX_THINKING_REFRESHES_WITHOUT_PROGRESS;
  /** The current assistant message's turn is not counted yet (a thinking-only message past the refresh budget). */
  private turnUncounted = false;
  /** The message id of the latest partial-message `message_start`; scopes thinking deltas to their message. */
  private partialMessageId = "";
  private readonly logCoalescer = new RepeatedLineCoalescer();
  private readonly logReasoningScrubber = new ReasoningMemberScrubber();
  private readonly diagnosticReasoningScrubber = new ReasoningMemberScrubber();
  private suppressedLastLogLine = false;
  /** True while the persisted log is between a PEM BEGIN and END armor line. */
  private insidePemBlock = false;
  private readonly secretPieces: readonly string[];

  constructor(private readonly extraSecrets: string[] = [], private readonly cwd?: string, private readonly mode?: RunMode) {
    this.tracker = new ProgressTracker(extraSecrets);
    this.secretPieces = multilineSecretPieces(extraSecrets);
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
    const scrubbed = this.scrubWith(this.diagnosticScrubber, this.diagnosticReasoningScrubber, line);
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
   * Drops tool_result bodies, tool_use_result mirrors, assistant tool_use inputs, permission_denials[].tool_input, and
   * reasoning payloads (thinking, redacted_thinking, reasoning blocks and thinking deltas) from stdout.log; every other
   * line is kept verbatim. Handles single-line JSON events, buffered JSON arrays, and pretty-printed multi-line JSON
   * (including single-line items nested inside multi-line arrays and key/colon line breaks).
   *
   * Consecutive identical plain-text lines are coalesced: a suppressed copy returns `CLAUDE_SUPPRESSED_LOG_LINE` (see
   * `isSuppressedClaudeLogLine`) and the count follows as a summary line. The runner redacts secrets over the joined log
   * text afterwards, so no line a secret may span is ever suppressed: PEM armor and everything between it, key-like
   * base64/hex lines, lines of known multi-line secrets, and lines that hold a recognizable secret.
   */
  sanitizeLogLine(line: string): string {
    this.suppressedLastLogLine = false;
    const insideJson = this.denialScrubber.active || !this.logReasoningScrubber.settled;
    const scrubbed = this.scrubWith(this.denialScrubber, this.logReasoningScrubber, line);
    const secretArmor = this.trackPemArmor(line);
    // Only plain text outside any JSON document and any PEM block, left untouched by the scrubber, may be coalesced;
    // JSON events and pretty-printed JSON lines are always persisted one by one.
    const plainText = !secretArmor && !insideJson && !this.denialScrubber.active && this.logReasoningScrubber.settled
      && scrubbed === line && isPlainTextLine(line);
    const coalesced = this.logCoalescer.next(plainText ? line : undefined, scrubbed, (candidate) => this.safeToCoalesce(candidate));
    this.suppressedLastLogLine = coalesced.suppressed;
    return coalesced.output;
  }

  /** True only when the latest `sanitizeLogLine` call suppressed its line as a repeat (see `isSuppressedClaudeLogLine`). */
  get lastLogLineSuppressed(): boolean {
    return this.suppressedLastLogLine;
  }

  /**
   * The summary line for repeats still pending when stdout ends (undefined when none). Persisted only by a caller that
   * appends it to the log after the last line; without that call the final run of repeats keeps only its first copy.
   */
  flushLogSummary(): string | undefined {
    return this.logCoalescer.flush();
  }

  /** Advances the PEM state; true for an armor line and for every line inside a block (an unterminated one included). */
  private trackPemArmor(line: string): boolean {
    const begin = PEM_BEGIN.exec(line);
    const end = PEM_END.exec(line);
    const wasInside = this.insidePemBlock;
    if (begin) this.insidePemBlock = !end || end.index < begin.index;
    else if (end) this.insidePemBlock = false;
    return wasInside || begin !== null || end !== null;
  }

  /** A repeat of `line` may be dropped only when no secret can span it (see `sanitizeLogLine`). */
  private safeToCoalesce(line: string): boolean {
    if (KEY_MATERIAL_LINE.test(line)) return false;
    if (this.secretPieces.some((piece) => line.includes(piece))) return false;
    // Secrets other jobs registered process-wide are redacted over the joined log too, whatever this parser was told.
    if (registeredMultilineSecretPieces().some((piece) => line.includes(piece))) return false;
    return redactSecrets(line, this.extraSecrets) === line;
  }

  private scrubWith(scrubber: DenialInputScrubber, reasoning: ReasoningMemberScrubber, line: string): string {
    const trimmed = line.trim();
    // Only take the standalone single-line JSON fast path when no outer multi-line container is open; otherwise a single-line
    // denial object nested inside a multi-line `permission_denials: [` array would lose its outer context.
    if (!scrubber.active && reasoning.settled && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
      const parsed = tryParseJson(line);
      if (parsed !== undefined) {
        // Reasoning first: its null-prototype copy still holds a parsed `__proto__` member, which the tool scrubber's plain
        // copy turns into a prototype (left out of the output) instead of walking it.
        const thinking = scrubThinkingPayloads(parsed);
        const tools = scrubParsedClaudePayload(thinking.value, CLAUDE_SCRUB_MARKERS);
        return tools.changed || thinking.changed ? JSON.stringify(tools.value) : line;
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
      return reasoning.scrub(line);
    }
    return reasoning.scrub(scrubber.scrub(line, CLAUDE_SCRUB_MARKERS));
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
      this.seenIdlessAssistantMessages.clear();
      // Tool results only update the step status and the stall detector's outcome; their content is never stored.
      for (const block of contentBlocks(event)) {
        const id = block.type === "tool_result" ? asString(block.tool_use_id) : undefined;
        if (!id) continue;
        this.noteRealProgress();
        this.tracker.recordToolEnd(id, block.is_error !== true);
        this.noteRestrictedError(id, block);
        this.recordToolResult(block);
      }
    } else if (type === "result") {
      this.flushTurn();
      this.seenIdlessAssistantMessages.clear();
      this.noteRealProgress();
      this.tracker.setSessionId(asString(event.session_id));
    } else if (STREAM_EVENT_TYPES.has(type)) {
      this.handlePartialEvent(event);
    }
  }

  /**
   * Partial-message events: a thinking delta is liveness. Its fingerprint is the delta's message, block index and text,
   * never the envelope's per-event `uuid`, so a replay that only changes the uuid counts nothing.
   */
  private handlePartialEvent(event: JsonObject): void {
    const inner = partialEvent(event);
    if (inner?.type === "message_start") {
      this.partialMessageId = (isObject(inner.message) ? asString(inner.message.id) : undefined) ?? "";
      return;
    }
    const thinking = thinkingDeltaText(event);
    if (thinking === undefined) return;
    const index = typeof inner?.index === "number" ? String(inner.index) : "";
    this.noteThinking(["delta", this.partialMessageId, index, thinking]);
  }

  /**
   * Counts advancing model reasoning as liveness (`noteActivity`), never as text or as an edit. A block or delta whose
   * fingerprint was already counted is a replay (a stuck wrapper re-printing one line) and counts nothing; at most
   * `MAX_THINKING_REFRESHES_WITHOUT_PROGRESS` new ones count until real progress, so even a replayed cycle longer than the
   * fingerprint memory cannot keep a stalled run alive.
   */
  /** Counts new reasoning as activity while the refresh budget lasts; true only when it did. */
  private noteThinking(parts: readonly string[]): boolean {
    if (!this.seenThinking.addIfNew(fingerprintOf(parts)) || this.thinkingRefreshesLeft <= 0) return false;
    this.thinkingRefreshesLeft -= 1;
    this.tracker.noteActivity();
    return true;
  }

  /** Counts the current message's turn once, if it was not counted yet. */
  private noteDeferredTurn(): void {
    if (!this.turnUncounted) return;
    this.turnUncounted = false;
    this.tracker.noteTurn();
  }

  /** Text, a tool call, a tool result, or the result: reasoning may refresh liveness again (see `noteThinking`). */
  private noteRealProgress(): void {
    this.thinkingRefreshesLeft = MAX_THINKING_REFRESHES_WITHOUT_PROGRESS;
  }

  private handleAssistant(event: JsonObject): void {
    const message = isObject(event.message) ? event.message : {};
    const messageId = asString(message.id);
    // A byte-identical message payload was already handled: a replay (the envelope's uuid aside) is neither a new turn,
    // new text, a new tool call, nor new reasoning. With an id that holds for the whole run; without one only until the
    // next turn boundary.
    const seen = messageId === undefined ? this.seenIdlessAssistantMessages : this.seenAssistantMessages;
    if (!seen.addIfNew(fingerprintOf(["message", JSON.stringify(message), asString(event.error) ?? ""]))) return;
    // stream-json emits one assistant event per content block, all sharing one message id.
    const newMessage = messageId === undefined || messageId !== this.lastMessageId;
    const blocks = contentBlocks(event);
    // A message of reasoning blocks only counts as a turn when its reasoning still refreshes liveness (see `noteThinking`);
    // once that budget is spent, an endless stream of thinking-only messages is no progress. A later text or tool block of
    // the same message counts it after all.
    const thinkingOnly = blocks.length > 0 && blocks.every((block) => typeof block.type === "string" && THINKING_BLOCK_TYPES.has(block.type));
    if (newMessage) {
      this.turnUncounted = true;
      this.flushTurn();
      this.pendingTurn = { textLength: 0, hadToolCall: false };
    }
    this.lastMessageId = messageId;
    const turn = this.pendingTurn ??= { textLength: 0, hadToolCall: false };
    const texts: string[] = [];
    for (const block of blocks) {
      if (block.type === "text" && typeof block.text === "string") {
        this.noteDeferredTurn();
        if (block.text !== "") this.noteRealProgress();
        texts.push(block.text);
        this.tracker.appendText(block.text);
        turn.textLength += block.text.length;
      } else if (block.type === "tool_use") {
        const name = asString(block.name) ?? "tool";
        const target = safeToolTarget(block.input, this.extraSecrets);
        const variant = safeToolVariant(block.input);
        const id = asString(block.id);
        this.noteDeferredTurn();
        this.noteRealProgress();
        this.tracker.recordToolStart(name, target, id, variant);
        turn.hadToolCall = true;
        if (id !== undefined) this.rememberToolCall(id, { tool: name, ...(target ? { target } : {}), ...(variant ? { variant } : {}) });
      } else if (typeof block.type === "string" && THINKING_BLOCK_TYPES.has(block.type)) {
        const payload = thinkingPayload(block);
        if (payload !== undefined && this.noteThinking(["block", messageId ?? "", block.type, payload])) this.noteDeferredTurn();
      }
    }
    if (!thinkingOnly) this.noteDeferredTurn();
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

/** Claude CLI options that always take exactly one value as the next argument (whatever it looks like). */
const CLAUDE_SINGLE_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--model", "-m", "--name", "-n", "--append-system-prompt", "--append-system-prompt-file", "--system-prompt", "--system-prompt-file",
  "--output-format", "--effort", "--permission-mode", "--permission-prompt-tool", "--settings", "--session-id",
  "--fallback-model", "--agents", "--agent", "--setting-sources", "--max-turns", "--max-budget-usd", "--json-schema",
  "--debug-file",
]);
/** Claude CLI options that take an optional value: consume the next argument only when it does not look like another option (`-…`). */
const CLAUDE_OPTIONAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--resume", "-r", "--from-pr", "--worktree", "-w",
]);
/** Claude CLI options that take one or more values: the first argument after them always is one, later non-option ones too. */
const CLAUDE_VARIADIC_OPTIONS: ReadonlySet<string> = new Set([
  "--add-dir", "--tools", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--mcp-config",
  "--betas", "--plugin-dir", "--file",
]);

/**
 * The last `--input-format` value in `args` (either `--input-format X` or `--input-format=X`), if any. The value of another
 * option is never read as one (`--name --input-format=text` names the session), and the scan stops at the `--` option
 * terminator: everything after it is a positional argument, never an option the CLI reads.
 */
function inputFormatOf(args: readonly string[]): string | undefined {
  let format: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === "--input-format") {
      format = args[index + 1];
      index += 1;
    } else if (arg.startsWith("--input-format=")) {
      format = arg.slice("--input-format=".length);
    } else if (CLAUDE_SINGLE_VALUE_OPTIONS.has(arg)) {
      index += 1;
    } else if (CLAUDE_OPTIONAL_VALUE_OPTIONS.has(arg)) {
      if (index + 1 < args.length && !args[index + 1].startsWith("-")) index += 1;
    } else if (CLAUDE_VARIADIC_OPTIONS.has(arg)) {
      index += 1;
      while (index + 1 < args.length && !args[index + 1].startsWith("-")) index += 1;
    }
  }
  return format;
}

/** Options that pick the model a run (or its automatic fallback) really uses. */
const ROUTE_MODEL_OPTIONS: ReadonlySet<string> = new Set(["--model", "-m", "--fallback-model"]);
const ROUTE_EFFORT_OPTION = "--effort";

/**
 * Every value `args` gives one of `names`, in `--flag value`, `--flag=value` and attached short (`-mvalue`) spelling. The value
 * of another option is never read as a flag, and the scan stops at the `--` option terminator.
 */
function optionValuesOf(args: readonly string[], names: ReadonlySet<string>): Array<{ flag: string; value: string | undefined }> {
  const found: Array<{ flag: string; value: string | undefined }> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    const equals = arg.indexOf("=");
    const long = arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;
    const short = !arg.startsWith("--") && arg.length > 2 && names.has(arg.slice(0, 2)) ? arg.slice(0, 2) : undefined;
    if (names.has(long)) {
      if (long === arg) {
        found.push({ flag: long, value: args[index + 1] });
        index += 1;
      } else {
        found.push({ flag: long, value: arg.slice(equals + 1) });
      }
    } else if (short !== undefined) {
      found.push({ flag: short, value: arg.slice(2).replace(/^=/, "") });
    } else if (CLAUDE_SINGLE_VALUE_OPTIONS.has(arg)) {
      index += 1;
    } else if (CLAUDE_OPTIONAL_VALUE_OPTIONS.has(arg)) {
      if (index + 1 < args.length && !args[index + 1].startsWith("-")) index += 1;
    } else if (CLAUDE_VARIADIC_OPTIONS.has(arg)) {
      index += 1;
      while (index + 1 < args.length && !args[index + 1].startsWith("-")) index += 1;
    }
  }
  return found;
}

/**
 * The router admitted exactly one model and effort for this run (operator policy, role floor), and Claude honors the last
 * `--model` / `--effort` it is given, so an `extra_args` flag naming another model, a fallback model or another effort would
 * silently replace the admitted route. A flag that repeats the admitted value is harmless and kept; any other is refused.
 */
function assertExtraArgsKeepRoute(userArgs: readonly string[], cliModel: string, nativeEffort: string): void {
  const refuse = (flag: string, what: string): never => {
    const error: StructuredError = {
      code: "SANDBOX_POLICY_VIOLATION",
      message: `${LABEL} extra_args contains ${JSON.stringify(flag)} with ${what} than this run was admitted on; extra_args may not ` +
        "change the route. Remove the flag and select the model and effort through the catalog instead.",
      retryable: false,
    };
    throw error;
  };
  for (const { flag, value } of optionValuesOf(userArgs, ROUTE_MODEL_OPTIONS)) {
    if (value !== cliModel) refuse(flag, "another model");
  }
  const admittedEffort = isExplicitEffort(nativeEffort) ? nativeEffort : undefined;
  for (const { flag, value } of optionValuesOf(userArgs, new Set([ROUTE_EFFORT_OPTION]))) {
    if (value === undefined || value !== admittedEffort) refuse(flag, "another effort");
  }
}

/**
 * The prompt with the write-mode tool hint as its last line. With `--input-format stream-json` stdin is a sequence of JSON
 * messages that plain text would corrupt, and an extra JSON message would be a turn of its own, so the hint is left out.
 */
function writeRunStdin(input: BuildInvocationInput, args: readonly string[]): string {
  if (input.mode !== "write" || inputFormatOf(args) === "stream-json") return input.prompt;
  return `${input.prompt}\n\n${CLAUDE_WRITE_EDIT_HINT}`;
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
    return claudeNativeEffort(effort);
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
    assertExtraArgsKeepRoute(userArgs, input.model.cli_model, nativeEffort);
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
      stdin: writeRunStdin(input, args),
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
