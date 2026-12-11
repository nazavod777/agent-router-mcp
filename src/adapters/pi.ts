import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { nodeToValue, parseJsonc } from "../cli/jsonc-edit.js";
import type { HarnessConfig, ModelConfig } from "../config/schema.js";
import { getEnvValue } from "../runtime/guard.js";
import { redactSecrets } from "../logging.js";
import { ProgressTracker } from "../runtime/checkpoint.js";
import type { EcosystemEnvelope, ExecutionEnvelope, HarnessHealth, LiveProgressStats, ProgressCheckpoint, RunMode, SecurityGuarantee, StructuredError, UsageStats } from "../types.js";
import { assertNoSelectiveMcpAllowlist, isOrchestratorMcpServer, mcpPolicyViolation, mcpRunPolicy, type ConfiguredMcpServer } from "./mcp-policy.js";
import { BoundedMessages, assertNoForbiddenReadonlyArgs, outputModeFor } from "./parsers.js";
import {
  BoundedLines,
  BoundedText,
  DEFAULT_PROBE_TIMEOUT_MS,
  asNumber,
  asString,
  classifiedFailure,
  degradedOrParseError,
  execProbe,
  exitedCleanly,
  healthNow,
  isExplicitEffort,
  isObject,
  mapEffortWith,
  probeBinaryAndVersion,
  readOptionalConfigText,
  requireLaunch,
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

const LABEL = "Pi";
const SYSTEM_PROMPT_FILE = "pi-system.txt";
const READONLY_TOOLS = "read,grep,find,ls";
/**
 * Tool, extension and MCP switches widen the tool set; `--export` writes the session to a file; `--skill` loads an explicit
 * skill that `--no-skills` does not stop.
 */
const FORBIDDEN_READONLY_ARGS = /^(?:--tools|-t|--extension|-e|--mcp|--export|--skill)(?:=|$)/;
export const PI_UNSANDBOXED_WRITE_WARNING =
  "Pi write mode runs without an OS filesystem sandbox (unsandboxed). Prefer isolation='worktree'.";
const FAILED_STOP_REASONS = new Set(["error", "aborted", "failed"]);
/** Pi keeps its MCP servers in `<agent dir>/mcp.json` and, for a trusted project, `<project>/.pi/mcp.json`. */
const PI_MCP_FILE = "mcp.json";
const MAX_PI_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_PI_MCP_SERVERS = 64;
const AGENT_DIR_ARG = /^--agent-dir(?:=|$)/;
const ROUTE_FLAGS = ["--model", "--provider", "--thinking"] as const;

/** Every value `extraArgs` gives `flag`, in `--flag value` and `--flag=value` spelling. */
function flagValues(extraArgs: readonly string[], flag: string): Array<string | undefined> {
  return extraArgs.flatMap((arg, index) =>
    arg === flag ? [extraArgs[index + 1]] : arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : []);
}

/**
 * The router admitted one model, provider and thinking level for the run and Pi honors the last `--model` / `--provider` /
 * `--thinking` it is given, so an `extra_args` flag with another value would silently replace the admitted route. A flag
 * repeating the admitted value is kept; a flag whose admitted value is undefined (none was admitted) is always refused.
 */
function assertExtraArgsKeepRoute(extraArgs: readonly string[], admitted: Record<(typeof ROUTE_FLAGS)[number], string | undefined>): void {
  for (const flag of ROUTE_FLAGS) {
    if (flagValues(extraArgs, flag).every((value) => value !== undefined && value === admitted[flag])) continue;
    const error: StructuredError = {
      code: "SANDBOX_POLICY_VIOLATION",
      message: `${LABEL} extra_args contains ${JSON.stringify(flag)} with another value than this run was admitted on; extra_args may ` +
        "not change the route. Remove the flag and select the model, provider and thinking level through the catalog instead.",
      retryable: false,
    };
    throw error;
  }
}
/** A project entry with one of these keys defines a server; without them it only overrides the global entry's switches. */
const SERVER_DEFINING_KEYS = ["command", "url", "type"] as const;
const EFFORT_SYNONYMS: Record<string, string> = {
  none: "off",
  "extra-high": "xhigh",
  "x-high": "xhigh",
  maximum: "max",
};

/**
 * Pi auth and model routing are per upstream provider; the probe and the invocation must name the same one.
 * A model's own `cli_provider` wins over the harness default; the probe has no model and uses the default alone.
 */
function resolveUpstreamProvider(harness: HarnessConfig, model?: ModelConfig): string | undefined {
  return (model ? effectivePiModelProvider(model) : undefined) ?? harness.default_upstream_provider;
}

/**
 * The provider a Pi model is routed to by its own configuration: `cli_provider`, else the prefix of a `provider/model`
 * `cli_model` (Pi reads that prefix as the provider). Undefined means the harness default provider applies.
 */
export function effectivePiModelProvider(model: Pick<ModelConfig, "cli_provider" | "cli_model">): string | undefined {
  if (model.cli_provider !== undefined) return model.cli_provider;
  const slash = model.cli_model.indexOf("/");
  return slash > 0 ? model.cli_model.slice(0, slash) : undefined;
}

function mapAuthCheck(stdout: string): { status: HarnessHealth["auth_status"]; note?: string } {
  const parsed = tryParseJson(stdout);
  const status = isObject(parsed) ? asString(parsed.status) : undefined;
  switch (status) {
    case "ready":
      return { status: "ready" };
    case "not_ready":
      return { status: "unauthenticated", note: "Pi has no credentials for the upstream provider; run `pi auth login`." };
    case "invalid":
      return { status: "unauthenticated", note: "Pi reports invalid credentials for the upstream provider." };
    default:
      return { status: "unknown", note: "Could not parse `pi auth check` output." };
  }
}

interface AssistantMessage {
  text: string;
  stopReason?: string;
  errorMessage?: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is JsonObject => isObject(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("");
}

class PiStreamParser implements AdapterStreamParser {
  private readonly tracker: ProgressTracker;
  private readonly rawText = new BoundedLines();
  private structuredEvents = 0;
  private lastAssistant?: AssistantMessage;
  /** Streamed text of the turn in progress: kept so a run cut off before `message_end` still returns what was received. */
  private readonly partialText = new BoundedText();
  private aborted = false;
  private readonly errors = new BoundedMessages();
  private usage?: UsageStats;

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
    switch (event.type) {
      case "session":
        this.tracker.setSessionId(asString(event.sessionId) ?? asString(event.id));
        break;
      case "message_update":
        this.trackPartialText(event);
        break;
      case "tool_execution_start":
        this.tracker.recordToolStart(
          asString(event.toolName) ?? "tool", safeToolTarget(event.args, this.extraSecrets), asString(event.toolCallId), safeToolVariant(event.args),
        );
        break;
      case "tool_execution_end":
        this.tracker.recordToolEnd(asString(event.toolCallId) ?? asString(event.toolName) ?? "tool", event.isError !== true);
        break;
      case "message_end":
        // Only finalized messages count; message_update carries partial usage snapshots.
        if (isObject(event.message) && event.message.role === "assistant") {
          this.recordAssistant(event.message);
          this.partialText.clear();
          // The finalized text replaces the streamed partial of this turn, so no delta is counted twice.
          this.tracker.setText(textOf(event.message.content));
          this.tracker.noteTurn();
        }
        break;
      case "agent_settled":
        if (event.aborted === true) this.aborted = true;
        break;
      case "error":
        this.errors.push(asString(event.message) ?? asString(event.errorMessage) ?? "unknown error");
        break;
      default:
        break;
    }
  }

  /** Streamed text for the checkpoint only; the final answer still comes from the finalized message_end. */
  private trackPartialText(event: JsonObject): void {
    const snapshot = isObject(event.message) && event.message.role === "assistant" ? textOf(event.message.content) : "";
    if (snapshot) {
      this.tracker.setText(snapshot);
      this.partialText.replace(snapshot);
      return;
    }
    const streamed = isObject(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
    const delta = streamed?.type === "text_delta" ? asString(streamed.delta) : undefined;
    if (delta) {
      this.tracker.appendText(delta);
      this.partialText.append(delta);
    }
    // Reasoning leaves nothing for the checkpoint, but a model that is only thinking is working, not idle.
    if (streamed?.type === "thinking_delta" && asString(streamed.delta)) this.tracker.noteActivity();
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

  private recordAssistant(message: JsonObject): void {
    this.lastAssistant = {
      // An empty finalized message keeps the text that was streamed for the turn.
      text: textOf(message.content) || this.partialText.text(),
      stopReason: asString(message.stopReason),
      errorMessage: asString(message.errorMessage),
    };
    if (!isObject(message.usage)) return;
    const usage = message.usage;
    const cost = isObject(usage.cost) ? asNumber(usage.cost.total) : undefined;
    const total = this.usage ?? {};
    this.usage = {
      input_tokens: (total.input_tokens ?? 0) + (asNumber(usage.input) ?? 0),
      output_tokens: (total.output_tokens ?? 0) + (asNumber(usage.output) ?? 0),
      cached_input_tokens: (total.cached_input_tokens ?? 0) + (asNumber(usage.cacheRead) ?? 0),
      ...(cost !== undefined || total.cost_usd !== undefined ? { cost_usd: (total.cost_usd ?? 0) + (cost ?? 0) } : {}),
    };
  }

  finish(input: FinishParseInput): ParsedAdapterResult {
    const warnings = streamWarnings(input);
    const last = this.lastAssistant;
    // A run cut off mid-turn has streamed text but no finalized message.
    const summary = last?.text ?? this.partialText.text();
    const stopReason = last?.stopReason;
    const failedStop = stopReason !== undefined && FAILED_STOP_REASONS.has(stopReason);

    // Pi exits 0 on provider/model errors in --mode json, so event state decides.
    if (this.aborted || failedStop || last?.errorMessage || this.errors.length > 0) {
      const message = [last?.errorMessage, ...this.errors.values()].filter(Boolean).join("\n") ||
        (this.aborted ? "run was aborted" : `stopReason ${JSON.stringify(stopReason)}`);
      return classifiedFailure(LABEL, input, message, "NON_ZERO_EXIT", {
        usage: this.usage,
        warnings,
        summary,
        details: { stop_reason: stopReason, aborted: this.aborted },
      });
    }
    if (!exitedCleanly(input)) {
      return classifiedFailure(LABEL, input, this.rawText.text().trim() || undefined, "NON_ZERO_EXIT", { usage: this.usage, warnings, summary });
    }
    if (last) {
      if (stopReason === "length") warnings.push("Pi stopped at the output length limit; the answer may be cut off.");
      return {
        ok: true,
        summary: redactSecrets(last.text),
        ...(this.usage ? { usage: this.usage } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    }
    if (this.structuredEvents === 0) return degradedOrParseError(LABEL, input, this.rawText.text(), "no JSONL events");
    return degradedOrParseError(LABEL, input, this.partialText.text(), "no finalized assistant message");
  }
}

/** Pi's agent directory: `--agent-dir` of `extra_args`, else `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
function piAgentDir(env: NodeJS.ProcessEnv, extraArgs: readonly string[], cwd: string): string {
  const index = extraArgs.findIndex((arg) => AGENT_DIR_ARG.test(arg));
  const fromArgs = index < 0 ? undefined : extraArgs[index].includes("=") ? extraArgs[index].slice(extraArgs[index].indexOf("=") + 1) : extraArgs[index + 1];
  const configured = fromArgs?.trim() || getEnvValue(env, "PI_CODING_AGENT_DIR")?.trim();
  if (!configured) return join(homedir(), ".pi", "agent");
  return isAbsolute(configured) ? configured : resolve(cwd, configured);
}

function refusePiMcpConfig(path: string, reason: string) {
  return mcpPolicyViolation(
    `inherit_mcp is true, but the Pi MCP config ${path} ${reason}, so an agent-router MCP server in it cannot be excluded. ` +
    `Repair the file (valid JSON, at most ${MAX_PI_MCP_SERVERS} servers) or set inherit_mcp = false for this harness or run.`,
  );
}

async function readPiMcpTable(path: string): Promise<Record<string, unknown>> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_PI_MCP_CONFIG_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return {};
    throw refusePiMcpConfig(path, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined || !text.trim()) return {};
  let config: unknown;
  try {
    config = nodeToValue(parseJsonc(text));
  } catch {
    throw refusePiMcpConfig(path, "is not valid JSON");
  }
  if (!isObject(config)) throw refusePiMcpConfig(path, "is not a JSON object");
  if (config.mcpServers === undefined) return {};
  if (!isObject(config.mcpServers)) throw refusePiMcpConfig(path, "has an mcpServers entry that is not an object");
  if (Object.keys(config.mcpServers).length > MAX_PI_MCP_SERVERS) throw refusePiMcpConfig(path, "defines too many MCP servers");
  return config.mcpServers;
}

/**
 * The MCP servers a write run of Pi would start: the global `mcp.json` plus the project one (inspected even though Pi
 * reads it only for a trusted project), a project entry with `command`, `url` or `type` replacing the global one and any
 * other project entry only overriding its switches (as Pi merges them). Servers with `enabled: false` are left out.
 * Extension servers never load, since every run passes `--no-extensions`. A file that cannot be read refuses the run.
 */
export async function readPiMcpServers(env: NodeJS.ProcessEnv, cwd: string, extraArgs: readonly string[] = []): Promise<ConfiguredMcpServer[]> {
  const globalPath = join(piAgentDir(env, extraArgs, cwd), PI_MCP_FILE);
  const projectPath = join(resolve(cwd), ".pi", PI_MCP_FILE);
  const merged = new Map<string, { final: Record<string, unknown>; layers: unknown[] }>();
  for (const [name, definition] of Object.entries(await readPiMcpTable(globalPath))) {
    merged.set(name, { final: isObject(definition) ? definition : {}, layers: [definition] });
  }
  for (const [name, definition] of Object.entries(await readPiMcpTable(projectPath))) {
    const entry = isObject(definition) ? definition : {};
    const known = merged.get(name);
    const defines = SERVER_DEFINING_KEYS.some((key) => entry[key] !== undefined);
    if (defines || known === undefined) merged.set(name, { final: entry, layers: [...(known?.layers ?? []), definition] });
    else merged.set(name, { final: { ...known.final, ...entry }, layers: [...known.layers, definition] });
  }
  return [...merged]
    .filter(([, { final }]) => final.enabled !== false)
    .map(([name, { final, layers }]) => ({ name, definition: [final, ...layers] }));
}

/**
 * A write run that inherits MCP starts every enabled server of Pi's config, and Pi has no flag to switch one server off for
 * a single run. So the run is refused when one of them is the agent-router orchestrator (by name or definition), or when
 * the config cannot be read: a worker never loads the orchestrator.
 */
async function assertPiInheritExcludesOrchestrator(input: BuildInvocationInput): Promise<void> {
  if (mcpRunPolicy(input).kind !== "inherit") return;
  const extraArgs = input.harness.extra_args ?? [];
  const servers = await readPiMcpServers(input.env ?? process.env, input.cwd, extraArgs);
  const orchestrator = servers.filter((server) => isOrchestratorMcpServer(server.name, server.definition)).map((server) => server.name);
  if (orchestrator.length === 0) return;
  throw mcpPolicyViolation(
    `${LABEL} would load the agent-router orchestrator as an MCP server (${orchestrator.map((name) => JSON.stringify(name)).join(", ")}), ` +
    "and Pi has no flag to switch one server off for a run. Set \"enabled\": false for it in Pi's mcp.json, or set inherit_mcp = false " +
    "for this harness or run.",
    { servers: orchestrator },
  );
}

export class PiAdapter implements CliAdapter {
  readonly driver = "pi" as const;
  readonly securityGuarantees: Record<RunMode, SecurityGuarantee> = {
    readonly: "tool_allowlist",
    write: "unsandboxed",
  };
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  };
  /**
   * `--no-context-files`, `--no-skills` and `--no-extensions` strip instructions, skills and extensions in both modes; Pi has
   * no native subagents; `--no-mcp` switches every MCP server off (there is no way to keep only some).
   */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "stripped", skills: "stripped", native_subagents: "always_off", mcp_isolation: "enforced" },
    write: { instructions: "stripped", skills: "stripped", native_subagents: "always_off", mcp_isolation: "enforced" },
  };

  mapEffort(effort: string): string {
    return mapEffortWith(EFFORT_SYNONYMS, effort);
  }

  async probe(harnessId: string, harness: HarnessConfig, options: { timeoutMs?: number } = {}): Promise<HarnessHealth> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const base = { harnessId, harness, driver: this.driver, securityGuarantees: this.securityGuarantees, executionEnvelopes: this.executionEnvelopes };
    const binary = await probeBinaryAndVersion(base, timeoutMs);
    if (binary.health) return binary.health;

    const provider = resolveUpstreamProvider(harness);
    let auth: { status: HarnessHealth["auth_status"]; note?: string };
    if (provider) {
      // Never pass --credentials: the probe must not print secrets.
      const check = await execProbe(
        binary.binaryPath!,
        ["auth", "check", "--provider", provider, "--json", "--no-refresh"],
        timeoutMs,
      );
      auth = check.timedOut ? { status: "unknown", note: "`pi auth check` timed out." } : mapAuthCheck(check.stdout);
      // A failed command cannot vouch for the credentials, even if it printed a ready-looking status.
      if (!check.ok && !check.timedOut && auth.status === "ready") {
        auth = { status: "unknown", note: `\`pi auth check\` exited with ${check.exitCode ?? "no exit code"}, so its "ready" status is not trusted.` };
      }
    } else {
      auth = {
        status: "unknown",
        note: "Pi auth is per upstream provider; set harness.default_upstream_provider to enable an auth check.",
      };
    }

    return healthNow(base, {
      installed: true,
      binary_path: binary.binaryPath,
      version: binary.version,
      auth_status: auth.status,
      ...(auth.note ? { note: auth.note } : {}),
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    assertNoSelectiveMcpAllowlist(LABEL, input);
    await assertPiInheritExcludesOrchestrator(input);
    const nativeEffort = this.mapEffort(input.effort);
    const launch = requireLaunch(input.harness.binary);
    const provider = resolveUpstreamProvider(input.harness, input.model);
    // A "provider/model" cli_model already names its provider; only the harness-wide default must not stack on top of it.
    const alreadyQualified = input.model.cli_provider === undefined && input.model.cli_model.includes("/");
    const modelSpec = provider && !alreadyQualified ? `${provider}/${input.model.cli_model}` : input.model.cli_model;
    const tempFiles: string[] = [];
    const warnings: string[] = [];
    const args = [
      "-p",
      "--mode", "json",
      "--no-session",
      "--model", modelSpec,
      ...(isExplicitEffort(nativeEffort) ? ["--thinking", nativeEffort] : []),
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
    ];
    if (mcpRunPolicy(input).kind === "off") args.push("--no-mcp");

    if (input.systemContext) {
      // Pi treats --append-system-prompt values as paths when they match a file, so always pass a file.
      const systemFile = await writePrivateFile(input.jobDir, SYSTEM_PROMPT_FILE, input.systemContext);
      tempFiles.push(systemFile);
      args.push("--append-system-prompt", systemFile);
    }

    const extraArgs = input.harness.extra_args ?? [];
    assertExtraArgsKeepRoute(extraArgs, {
      "--model": modelSpec, "--provider": provider, "--thinking": isExplicitEffort(nativeEffort) ? nativeEffort : undefined,
    });
    if (input.mode === "readonly") {
      assertNoForbiddenReadonlyArgs(LABEL, extraArgs, FORBIDDEN_READONLY_ARGS);
      args.push("--tools", READONLY_TOOLS);
    } else {
      warnings.push(PI_UNSANDBOXED_WRITE_WARNING);
    }

    args.push(...extraArgs);

    return {
      command: launch.command,
      args: [...launch.prefixArgs, ...args],
      // The prompt goes through stdin only, so Pi's @file argv expansion can never trigger.
      stdin: input.prompt,
      // extra_args may switch Pi to a non-JSON mode; only the final args decide whether events stream.
      outputMode: outputModeFor(args, ["--mode"], "json"),
      tempFiles,
      warnings,
      nativeEffort,
    };
  }

  createStreamParser(options?: StreamParserOptions): AdapterStreamParser {
    return new PiStreamParser(options?.extraSecrets);
  }
}
