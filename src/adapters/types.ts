import { createHash } from "node:crypto";
import type { HarnessConfig, ModelConfig } from "../config/schema.js";
import type { NormalizedActionEvent } from "../runtime/stuck-detector.js";
import type {
  AccessDenial,
  DriverKind,
  EcosystemEnvelope,
  ExecutionEnvelope,
  HarnessHealth,
  LiveProgressStats,
  ProgressCheckpoint,
  RunMode,
  SecurityGuarantee,
  StructuredError,
  UsageStats,
} from "../types.js";

/** Per-job native subagent control; adapters may only lower the CLI's own limits, never raise them. */
export interface NativeSubagentsControl {
  policy: "cli_limit" | "off";
  maxDepth: number;
  discoveredMaxDepth?: number;
  discoveredKeys?: readonly string[];
  /** DSH only: the depth each subagent plugin id (`subagent`, `tool-subagent`, ...) holds in the user's config. */
  discoveredPluginDepths?: Readonly<Record<string, number>>;
}

export interface BuildInvocationInput {
  harnessId: string;
  harness: HarnessConfig;
  modelId: string;
  model: ModelConfig;
  effort: string;
  mode: RunMode;
  prompt: string;
  systemContext?: string;
  cwd: string;
  /** The checkout the job was started for when `cwd` is a git worktree created from it; absent when both are the same. */
  sourceCwd?: string;
  /** Private 0700 directory for per-job temp files (system prompt, -o file, dsh patch). */
  jobDir: string;
  inheritMcp: boolean;
  /**
   * Write mode with `inheritMcp: true` only: load just these MCP servers and switch every other one off (the orchestrator
   * itself is never loaded). Absent means every configured server except the orchestrator; empty means none. A readonly
   * run ignores it and loads no MCP server at all. A driver that cannot filter servers one by one refuses a non-empty list.
   */
  mcpAllowlist?: readonly string[];
  /**
   * `defaults.allow_unsandboxed_write`. A write run refuses extra_args that drop the sandbox or approvals unless this is
   * `true`; omitted means "not allowed" (fail closed).
   */
  allowUnsandboxedWrite?: boolean;
  isGitRepo: boolean;
  nativeSubagents?: NativeSubagentsControl;
  /** Aborted when the job is cancelled, times out or the runner shuts down; the runner stops waiting for setup then. */
  signal?: AbortSignal;
  /**
   * The child environment snapshot (before `envOverrides`) the runner will spawn the CLI with, so adapters and the spawned
   * child see identical variables. Direct callers and tests may omit it; adapters then fall back to `process.env`.
   */
  env?: NodeJS.ProcessEnv;
  /** Draft-07 JSON Schema of the job's structured output contract; adapters with a native schema flag pass it to the CLI. */
  outputSchema?: Record<string, unknown>;
  /**
   * The job's expected runtime budget in seconds still ahead of it (the soft limit when the job cannot be extended, the hard
   * limit otherwise). Adapters that lease short-lived credentials use it to cover the whole run; absent means unknown.
   */
  expectedRunSec?: number;
}

/** One finished assistant message: how much text it carried and whether it called a tool. */
export interface AssistantTurnEvent {
  textLength: number;
  hadToolCall: boolean;
}

/** Most stall events a parser holds between two drains; the runner drains after every stdout line. */
const MAX_PENDING_STALL_EVENTS = 256;
/** Longest redacted error excerpt kept as an outcome signature; the detector canonicalizes and clips it further. */
const MAX_ERROR_SIGNATURE_CHARS = 400;

/** FIFO of stall-detector events that drops its oldest entry when full, so an undrained parser stays bounded. */
export class BoundedEventQueue<T> {
  private items: T[] = [];

  constructor(private readonly limit = MAX_PENDING_STALL_EVENTS) {}

  push(item: T): void {
    if (this.items.length >= this.limit) this.items.shift();
    this.items.push(item);
  }

  drain(): T[] {
    const drained = this.items;
    this.items = [];
    return drained;
  }
}

/**
 * Outcome signature of a tool result for the stall detector. Error text is redacted and bounded (the detector also
 * removes volatile numbers from it); successful output is only hashed, so no tool output is ever retained.
 */
export function actionOutcomeSignature(status: "ok" | "error", text: string, redact: (text: string) => string): string | undefined {
  if (!text) return undefined;
  if (status === "error") return redact(text).slice(0, MAX_ERROR_SIGNATURE_CHARS);
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

export interface BuiltInvocation {
  command: string;
  args: string[];
  stdin: string;
  envOverrides?: Record<string, string>;
  /** When set, only these environment variable names (plus `envOverrides` and reserved `ORCH_*` variables) reach the spawned CLI. */
  envAllowlist?: readonly string[];
  /** Secret values the adapter loaded from user config files; the runner redacts them from every log, result and error. */
  secrets?: string[];
  /** Optional path where the CLI writes its final message (e.g. codex -o). */
  outputFile?: string;
  /** Per-job temp files created with 0600 permissions; runner removes them after process exit. */
  tempFiles: string[];
  /**
   * Per-job temp directories (for example a scoped CLI home) that the runner removes recursively after process exit,
   * cancellation or a rebuild. Only a directory strictly inside the job directory is ever removed.
   */
  tempDirs?: string[];
  /**
   * True when `command` is a sandbox launcher (such as `bwrap`) wrapping the CLI: a spawn failure then means the sandbox
   * cannot start (SANDBOX_UNAVAILABLE), not that the CLI is missing.
   */
  sandboxLauncher?: boolean;
  /** True when the run uses a per-job ChatGPT credential lease that the worker cannot refresh itself. */
  usesChatGptLease?: boolean;
  warnings: string[];
  nativeEffort: string;
  /**
   * How the CLI reports progress on stdout. "streaming": it emits incremental NDJSON events during the run, so
   * prolonged silence means a stall. "buffered" (the default when omitted): it prints everything at the end, so silence
   * is normal and must never trigger an idle kill.
   */
  outputMode?: "streaming" | "buffered";
}

export interface FinishParseInput {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  outputFileContent?: string;
  stdoutTruncated: boolean;
  oversizedLinesDropped: number;
  /** Secret values of this job (environment credentials and adapter-loaded ones) to redact from anything the parser returns. */
  extraSecrets?: readonly string[];
}

export interface ParsedAdapterResult {
  ok: boolean;
  summary: string;
  usage?: UsageStats;
  parseDegraded?: boolean;
  error?: StructuredError;
  warnings?: string[];
  /** Redacted, bounded groups of denied tool calls, when the CLI reported typed denials. */
  accessDenials?: AccessDenial[];
}

export interface AdapterStreamParser {
  /** Called per LF-delimited stdout line (already length-bounded before JSON.parse). */
  pushLine(line: string): void;
  /** Optional: rewrite a raw stdout line before it is persisted to stdout.log (e.g. drop bulky tool_result bodies). */
  sanitizeLogLine?(line: string): string;
  /**
   * Optional: the log line still owed for lines `sanitizeLogLine` suppressed (a repeat count), or undefined when none is
   * pending. The runner calls it once when stdout ends and appends the result as the last line of stdout.log.
   */
  flushLogSummary?(): string | undefined;
  /** Called after child exits and streams close. */
  finish(input: FinishParseInput): ParsedAdapterResult;
  /** Bounded, not-yet-sanitized snapshot of what the CLI did so far; callable at any time, even after a failed run. */
  checkpoint?(): ProgressCheckpoint;
  /**
   * Monotonic counter of real semantic progress events seen so far (assistant text, turns, tool start/end). CLI
   * keepalives such as `system` or `api_retry` events never count. Only meaningful for `outputMode: "streaming"`.
   */
  progressEvents?(): number;
  /**
   * O(1) live counters (turns, monotonic tool calls, latest tool step) for status reads. Unlike `checkpoint()` it never
   * builds a snapshot and never exposes assistant text; the caller must still sanitize `last_tool` before showing it.
   */
  liveProgress?(): LiveProgressStats;
  /**
   * Completed tool actions since the previous call, normalized for the stall detector (no raw output: error text is
   * redacted and bounded, successful output is reduced to a hash). Bounded; the oldest events are dropped first.
   */
  drainActionEvents?(): NormalizedActionEvent[];
  /** Finished assistant messages since the previous call. Bounded; the oldest are dropped first. */
  drainAssistantTurns?(): AssistantTurnEvent[];
}

/** Job-scoped options for a stream parser. */
export interface StreamParserOptions {
  /** Job-scoped secrets redacted before any clip, in addition to the process-wide registry (which is bounded and can evict). */
  extraSecrets?: string[];
  /** The job's working directory; lets a parser tell a path inside it from one outside. */
  cwd?: string;
  /** The job's run mode; confinement classifications only apply to the readonly profile. */
  mode?: RunMode;
  /**
   * The environment the CLI process is spawned with. A parser that attributes a notice to the CLI's effective config (for
   * example its config directory) derives that identity from this job's environment, never from the server's own.
   */
  env?: NodeJS.ProcessEnv;
  /** The CLI's effective config file, when the caller already resolved it; takes precedence over `env`. */
  configPath?: string;
  /** The invocation's `usesChatGptLease`: a failed token refresh then means the job's lease expired (job-scoped, retryable). */
  usesChatGptLease?: boolean;
}

export interface CliAdapter {
  readonly driver: DriverKind;
  readonly securityGuarantees: Record<RunMode, SecurityGuarantee>;
  /**
   * True only for drivers whose readonly OS sandbox is verified dynamically at probe time (such as Linux bubblewrap for Freehand):
   * their static `readonly` guarantee may be `unsandboxed` and is then resolved from the probed health at admission.
   */
  readonly dynamicReadonlySandbox?: boolean;
  /** What a run of this driver can read and execute, per mode; declared next to `securityGuarantees`. */
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope>;
  /** Which parts of the CLI's own ecosystem a run keeps, per mode; declare only what the built argv enforces. */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope>;
  mapEffort(effort: string): string;
  probe(harnessId: string, harness: HarnessConfig, options?: { timeoutMs?: number }): Promise<HarnessHealth>;
  buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation>;
  createStreamParser(options?: StreamParserOptions): AdapterStreamParser;
}

export interface AdapterRegistryLike {
  get(driver: DriverKind): CliAdapter;
  probeHarness(
    harnessId: string,
    harness: HarnessConfig,
    options?: { refresh?: boolean; timeoutMs?: number },
  ): Promise<HarnessHealth>;
  /** Synchronous, probe-free lookup of a non-expired cached health entry. */
  getCachedHealth?(harnessId: string, harness: HarnessConfig): HarnessHealth | undefined;
}
