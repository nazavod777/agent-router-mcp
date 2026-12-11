import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createSecretRedactor } from "../logging.js";
import type {
  ContractKind, ContractStatus, IsolationMode, JobRecord, JobStatus, PhaseTimings, RunMode, SelectionSource, StallSignal, UsageStats,
  VerificationEvidence,
} from "../types.js";
import { isInsidePath } from "./guard.js";
import { JobStore, openRegularFile, type LogChunk, type StoredJob, type WorktreeRef } from "./job-store.js";
import { redactionLookahead } from "./output.js";
import { computePlanProgress, PlanLedger, type PersistedPlanNode, type PersistedPlanRecord, type PlanNodeState, type PlanProgressSummary } from "./plan-ledger.js";
import { listWorktreeManifests, type WorktreeManifest } from "./worktree.js";

/*
 * Read-only telemetry over what the runner already persisted (job metadata, plan ledger, worktree manifests). Shared by the
 * CLI (`runs`, `stats`, `worktrees`) and the settings UI. Published views redact secrets; persisted records go through
 * the bounded, link-refusing readers of `JobStore` and `PlanLedger`.
 */

/** Hard ceiling on stored jobs one call looks at (the `JobStore.listStoredJobs` maximum). */
const MAX_SCANNED_JOBS = 1_000;
const DEFAULT_RUN_LIMIT = 50;
const DEFAULT_PLAN_LIMIT = 20;
const MAX_PLAN_ROWS = 100;
const DAY_MS = 86_400_000;
const MAX_LABEL_CHARS = 200;
const MAX_ERROR_CHARS = 500;
const MAX_SUMMARY_CHARS = 500;
const MAX_DIFF_STAT_CHARS = 2_000;
const MAX_PATH_CHARS = 1_024;
const NO_ROLE_KEY = "(none)";
const COST_PRECISION = 1_000_000;
const OMITTED_FILES_ENTRY = /^\[\.\.\. (\d+) more file\(s\) omitted \.\.\.\]$/;
const LOG_PARTS = ["summary", "diff", "stderr", "checkpoint"] as const;
const JOB_STATUSES: ReadonlySet<string> = new Set<JobStatus>(["queued", "running", "completed", "failed", "timed_out", "cancelled"]);
const ACTIVE_STATUSES: ReadonlySet<string> = new Set<JobStatus>(["queued", "running"]);
const MAX_WORKTREE_REF_BYTES = 16 * 1024;

export interface TelemetryOptions {
  runsDir?: string;
  worktreesDir?: string;
  locksDir?: string;
  /** Clock override (epoch milliseconds) for offline tests. */
  now?: number;
}

export interface TelemetryRunItem {
  job_id: string;
  status: JobStatus;
  harness: string;
  model: string;
  effort?: string;
  /** The effort the CLI really runs at; present only when the record carries one that differs from `effort`. */
  native_effort?: string;
  role?: string;
  mode?: RunMode;
  isolation?: IsolationMode;
  plan_id?: string;
  subtask_id?: string;
  label?: string;
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  duration_ms?: number;
  exit_code?: number;
  usage?: UsageStats;
  contract?: ContractStatus;
  stall_signal?: StallSignal;
  semantic_visibility?: "streaming" | "unavailable";
  verification?: VerificationEvidence;
  /** Where the run's wall time went; command keys are redacted prefixes, never full command lines. */
  phase_timings?: PhaseTimings;
  /** Why the route of the run's plan subtask was chosen. */
  selection_source?: SelectionSource;
  worktree?: {
    path: string;
    branch: string;
    base_commit: string;
    dirty?: boolean;
    result_commit?: string;
    artifact_status?: string;
    integrated?: boolean;
    changed_files_count: number;
    diff_stat?: string;
  };
  error_code?: string;
  error_message?: string;
  warnings_count: number;
}

export interface TelemetryPlanNode {
  id: string;
  title: string;
  task_type: string;
  mode: RunMode;
  isolation: IsolationMode;
  harness: string;
  model: string;
  effort: string;
  wave: number;
  depends_on?: string[];
  scope?: string[];
  output?: ContractKind;
  selection_source?: SelectionSource;
  state: PlanNodeState;
}

export interface TelemetryPlanItem {
  plan_id: string;
  /** Set only for a plan saved before presets were retired. */
  preset?: string;
  workflow_kind?: string;
  auto_advance?: boolean;
  created_at: string;
  updated_at: string;
  waves: string[][];
  total_nodes: number;
  completed_nodes: number;
  running_nodes: number;
  failed_nodes: number;
  pending_nodes: number;
  unintegrated_count: number;
  unverified_count: number;
  total_cost_usd: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cached_tokens: number;
  total_duration_ms: number;
  progress: PlanProgressSummary;
  nodes: TelemetryPlanNode[];
}

export interface TelemetryBreakdownRow {
  key: string;
  runs: number;
  completed: number;
  failed: number;
  timed_out: number;
  cancelled: number;
  stalls: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  total_duration_ms: number;
  avg_duration_ms: number;
}

export interface TelemetryStats {
  /** The requested window in days, or null for all time. */
  window_days: number | null;
  generated_at: string;
  /** How many stored runs were read; at most 1000 (the newest) are, and `truncated` says the cap was reached. */
  runs_scanned: number;
  truncated: boolean;
  totals: {
    runs: number;
    active: number;
    completed: number;
    failed: number;
    timed_out: number;
    cancelled: number;
    stalls: number;
    plans: number;
    input_tokens: number;
    cached_input_tokens: number;
    output_tokens: number;
    cost_usd: number;
    total_duration_ms: number;
  };
  by_harness: TelemetryBreakdownRow[];
  by_model: TelemetryBreakdownRow[];
  by_role: TelemetryBreakdownRow[];
  by_plan: Array<{
    plan_id: string;
    workflow_kind?: string;
    runs: number;
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    duration_ms: number;
    created_at?: string;
  }>;
}

export interface TelemetryWorktreeEntry {
  job_id: string;
  path: string;
  branch: string;
  base_commit: string;
  git_common_dir: string;
  result_commit?: string;
  artifact_digest?: string;
  exists_on_disk: boolean;
  job_status?: JobStatus;
  integrated?: boolean;
  cleanable: boolean;
  /** Why the worktree is not cleanable by a plain `clean`; absent when it is. */
  blocked_reason?: string;
}

type Redactor = (text: string) => string;

// ---------------------------------------------------------------------------------------------------------------------
// Sanitizing helpers: stored JSON is untrusted, so every field is type-checked before use.
// ---------------------------------------------------------------------------------------------------------------------

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function text(value: unknown, redact: Redactor, max = MAX_PATH_CHARS): string | undefined {
  return typeof value === "string" ? clip(redact(value), max) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isoTime(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function isStatus(value: unknown): value is JobStatus {
  return typeof value === "string" && JOB_STATUSES.has(value);
}

function roundCost(value: number): number {
  return Math.round(value * COST_PRECISION) / COST_PRECISION;
}

function only<T extends object>(value: T): T | undefined {
  return Object.keys(value).length > 0 ? value : undefined;
}

function sanitizeUsage(usage: unknown): UsageStats | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const source = usage as Record<string, unknown>;
  const result: UsageStats = {};
  for (const key of ["input_tokens", "output_tokens", "cached_input_tokens", "cost_usd"] as const) {
    const value = count(source[key]);
    if (value !== undefined) result[key] = value;
  }
  if (typeof source.incomplete === "boolean") result.incomplete = source.incomplete;
  return only(result);
}

function sanitizeStall(signal: unknown, redact: Redactor): StallSignal | undefined {
  if (typeof signal !== "object" || signal === null) return undefined;
  const source = signal as Partial<StallSignal>;
  if (typeof source.pattern !== "string") return undefined;
  return {
    pattern: source.pattern,
    count: count(source.count) ?? 0,
    action: source.action === "terminate" ? "terminate" : "warn",
    detected_at: text(source.detected_at, redact) ?? "",
    summary: text(source.summary, redact, MAX_SUMMARY_CHARS) ?? "",
    ...(source.high_confidence === true ? { high_confidence: true } : {}),
  };
}

function sanitizeVerification(evidence: unknown, redact: Redactor): VerificationEvidence | undefined {
  if (typeof evidence !== "object" || evidence === null) return undefined;
  const source = evidence as Partial<VerificationEvidence>;
  if (typeof source.status !== "string" || typeof source.source !== "string") return undefined;
  return {
    status: source.status,
    source: source.source,
    ...(source.candidate_sha !== undefined ? { candidate_sha: text(source.candidate_sha, redact) } : {}),
    ...(source.artifact_digest !== undefined ? { artifact_digest: text(source.artifact_digest, redact) } : {}),
    ...(source.check_id !== undefined ? { check_id: text(source.check_id, redact) } : {}),
    ...(typeof source.exit_code === "number" && Number.isInteger(source.exit_code) && source.exit_code >= 0 ? { exit_code: source.exit_code } : {}),
    ...(source.source_job_id !== undefined ? { source_job_id: text(source.source_job_id, redact) } : {}),
    ...(source.summary !== undefined ? { summary: text(source.summary, redact, MAX_SUMMARY_CHARS) } : {}),
    recorded_at: text(source.recorded_at, redact) ?? "",
  };
}

/** Real changed files plus the number the store dropped to stay within its size cap (see `capChangedFiles`). */
function changedFilesCount(files: unknown): number {
  if (!Array.isArray(files)) return 0;
  let total = 0;
  for (const entry of files) {
    if (typeof entry !== "string") continue;
    const omitted = OMITTED_FILES_ENTRY.exec(entry);
    total += omitted ? Number(omitted[1]) : 1;
  }
  return total;
}

function sanitizeRunWorktree(worktree: unknown, redact: Redactor): TelemetryRunItem["worktree"] {
  if (typeof worktree !== "object" || worktree === null) return undefined;
  const source = worktree as Record<string, unknown>;
  const path = text(source.path, redact);
  if (path === undefined) return undefined;
  return {
    path,
    branch: text(source.branch, redact) ?? "",
    base_commit: text(source.base_commit, redact) ?? "",
    ...(typeof source.dirty === "boolean" ? { dirty: source.dirty } : {}),
    ...(typeof source.result_commit === "string" ? { result_commit: text(source.result_commit, redact) } : {}),
    ...(typeof source.artifact_status === "string" ? { artifact_status: text(source.artifact_status, redact) } : {}),
    ...(typeof source.integrated === "boolean" ? { integrated: source.integrated } : {}),
    changed_files_count: changedFilesCount(source.changed_files),
    ...(typeof source.diff_stat === "string" && source.diff_stat
      ? { diff_stat: text(source.diff_stat, redact, MAX_DIFF_STAT_CHARS) } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase and per-command timings (v0.4.0). Only numbers and short redacted command prefixes are ever kept.
// ---------------------------------------------------------------------------------------------------------------------

/** Most distinct command prefixes one job records; later ones fold into `OTHER_COMMAND_KEY`. */
export const MAX_COMMAND_TIMING_KEYS = 32;
/** Real command prefixes one job records; the one remaining slot of the cap holds the overflow entry, so a sanitizer with the same cap keeps all of them. */
const MAX_COMMAND_NAMED_KEYS = MAX_COMMAND_TIMING_KEYS - 1;
const MAX_COMMAND_KEY_CHARS = 48;
export const OTHER_COMMAND_KEY = "(other)";
/** Tools whose `target` is a command line; every other tool is recorded under its own name. */
const SHELL_TOOLS = /^(?:bash|shell|sh|exec|exec_command|run_command|run_shell_command|command_execution|terminal|powershell)$/i;
const COMMAND_WORD = /^[A-Za-z][A-Za-z0-9_.:-]{0,23}$/;
/**
 * The only second words a command key keeps, per executable. Anything else after the executable (a script path, a file, a
 * package, a target, a URL or a value) is a positional argument and never reaches the key: `node build.js` and
 * `python tool.py` stay bare `node` and `python`, and an executable without an entry is always bare.
 */
const SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(["add", "apply", "bisect", "blame", "branch", "checkout", "cherry-pick", "clean", "clone", "commit", "config", "describe", "diff",
    "fetch", "grep", "init", "log", "ls-files", "merge", "mv", "pull", "push", "rebase", "remote", "reset", "restore", "rev-parse", "rm", "show",
    "stash", "status", "switch", "tag", "worktree"]),
  npm: new Set(["audit", "build", "ci", "exec", "install", "lint", "pack", "publish", "remove", "run", "start", "test", "update"]),
  pnpm: new Set(["add", "audit", "build", "exec", "install", "lint", "remove", "run", "start", "test", "update"]),
  yarn: new Set(["add", "audit", "build", "install", "lint", "remove", "run", "start", "test", "upgrade"]),
  bun: new Set(["add", "build", "install", "remove", "run", "test", "update"]),
  deno: new Set(["check", "fmt", "lint", "run", "task", "test"]),
  cargo: new Set(["add", "bench", "build", "check", "clean", "clippy", "doc", "fmt", "install", "run", "test", "update"]),
  go: new Set(["build", "fmt", "generate", "get", "install", "mod", "run", "test", "vet"]),
  docker: new Set(["build", "compose", "exec", "images", "logs", "ps", "pull", "push", "run"]),
  kubectl: new Set(["apply", "delete", "describe", "exec", "get", "logs"]),
  pip: new Set(["freeze", "install", "list", "show", "uninstall"]),
  pip3: new Set(["freeze", "install", "list", "show", "uninstall"]),
  uv: new Set(["add", "lock", "pip", "run", "sync"]),
  poetry: new Set(["add", "build", "install", "run"]),
  dotnet: new Set(["build", "publish", "restore", "run", "test"]),
  gradle: new Set(["build", "check", "clean", "test"]),
  mvn: new Set(["clean", "compile", "install", "package", "test", "verify"]),
  gh: new Set(["api", "issue", "pr", "repo", "run", "workflow"]),
  terraform: new Set(["apply", "destroy", "fmt", "init", "plan", "validate"]),
};
const SELECTION_SOURCES: ReadonlySet<string> = new Set<SelectionSource>(["override", "route", "pool", "reroute", "preset", "catalog_match", "fallback"]);

function executableName(token: string): string {
  const base = token.slice(token.search(/[^\\/]*$/));
  return base.replace(/\.(?:exe|cmd|bat)$/i, "");
}

/** Shells whose `-c` argument is the real command (`bash -lc '...'`, `sh -c "..."`). */
const WRAPPER_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** A shell option cluster that ends the options with `-c` (`-c`, `-lc`, `-ic`, `-lic`, `-ec`). */
const SHELL_COMMAND_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;
/** `timeout` options that take a separate value (`-s KILL`, `-k 5s`). */
const TIMEOUT_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-s", "--signal", "-k", "--kill-after"]);
const TIMEOUT_DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
/** Unwrapping stops after this many layers, so a crafted command line costs bounded work. */
const MAX_UNWRAP_DEPTH = 8;
/** Only this much of a command line is ever parsed. */
const MAX_PARSED_COMMAND_CHARS = 4_096;
/** Most tokens one command line yields; the rest is ignored. */
const MAX_SHELL_TOKENS = 256;
const ASSIGNMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Unquoted control operators, longest first. A newline is reported as `;`. */
const CONTROL_OPERATORS = ["&&", "||", ";;", "|&", ";", "|", "&", "(", ")"] as const;
/** Unquoted redirection operators, longest first. */
const REDIRECT_OPERATORS = ["&>>", "<<<", ">>", ">|", "&>", ">&", "<<", "<>", "<&", ">", "<"] as const;

/** One word of a shell command line after quote removal, or an unquoted operator. */
export interface ShellToken {
  text: string;
  /** Set for an unquoted control operator (`&&`, `||`, `;`, `|`, `&`, `(`, `)`) or redirection (`>`, `>>`, `<`, `&>` ...). */
  op?: "control" | "redirect";
  /** A `NAME=value` word whose name was written without any quote or escape: a shell assignment, never a command. */
  assignment?: boolean;
  /** The word holds an unterminated quote or expansion: where it (and so the next word) really ends is unknown. */
  uncertain?: boolean;
}

/** Result of scanning one expansion or quoted part: where it ends (exclusive), and whether it was closed before the input ended. */
interface ScanEnd {
  end: number;
  closed: boolean;
}

/** End of a double-quoted string whose opening quote is at `open`: `\` escapes, and nested `$(...)`, `${...}` and backticks are skipped. */
function doubleQuoteEnd(input: string, open: number): ScanEnd {
  for (let index = open + 1; index < input.length; index++) {
    const char = input[index];
    if (char === "\\") {
      index++;
    } else if (char === '"') {
      return { end: index + 1, closed: true };
    } else if (char === "$" && (input[index + 1] === "(" || input[index + 1] === "{")) {
      const inner = expansionEnd(input, index + 1);
      if (!inner.closed) return inner;
      index = inner.end - 1;
    } else if (char === "`") {
      const close = input.indexOf("`", index + 1);
      if (close < 0) return { end: input.length, closed: false };
      index = close;
    }
  }
  return { end: input.length, closed: false };
}

/**
 * End of a `$(...)` / `${...}` expansion starting at `open` (the `(` or `{`). Single-quoted, double-quoted (with their own nested
 * expansions) and backquoted parts are skipped whole, so a `)` inside `"...")"` never ends the substitution early.
 */
function expansionEnd(input: string, open: number): ScanEnd {
  const closeChar = input[open] === "(" ? ")" : "}";
  const openChar = input[open];
  let depth = 0;
  for (let index = open; index < input.length; index++) {
    const char = input[index];
    if (char === "\\") {
      index++;
    } else if (char === "'") {
      const close = input.indexOf("'", index + 1);
      if (close < 0) return { end: input.length, closed: false };
      index = close;
    } else if (char === '"') {
      const quoted = doubleQuoteEnd(input, index);
      if (!quoted.closed) return quoted;
      index = quoted.end - 1;
    } else if (char === "`") {
      const close = input.indexOf("`", index + 1);
      if (close < 0) return { end: input.length, closed: false };
      index = close;
    } else if (char === openChar) {
      depth++;
    } else if (char === closeChar && --depth === 0) {
      return { end: index + 1, closed: true };
    }
  }
  return { end: input.length, closed: false };
}

/**
 * Splits a command line into words and operators the way a POSIX shell would before expansion: single quotes, double quotes
 * (with `\"`, `\\`, `\$` and `` \` `` escapes), backslash escapes, `$(...)`, `${...}` and backticks stay inside one word, so a
 * quoted path or a multi-word value never splits into fake words. An unbalanced quote takes the rest of the line into its word.
 * Pure parsing of a bounded prefix: nothing is executed or expanded.
 */
export function tokenizeShell(text: string): ShellToken[] {
  const input = text.slice(0, MAX_PARSED_COMMAND_CHARS);
  const tokens: ShellToken[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  /** False once a quote or escape appeared before the first `=` (a quoted name is never an assignment). */
  let plainName = true;
  let equalsAt = -1;
  let uncertain = false;
  const flush = () => {
    if (inWord && tokens.length < MAX_SHELL_TOKENS) {
      const assignment = equalsAt > 0 && plainName && ASSIGNMENT_NAME.test(word.slice(0, equalsAt));
      tokens.push({ text: word, ...(assignment ? { assignment: true } : {}), ...(uncertain ? { uncertain: true } : {}) });
    }
    word = "";
    inWord = false;
    quoted = false;
    plainName = true;
    equalsAt = -1;
    uncertain = false;
  };
  const appendQuoted = (part: string) => {
    if (equalsAt < 0) plainName = false;
    word += part;
    inWord = true;
    quoted = true;
  };
  for (let index = 0; index < input.length && tokens.length < MAX_SHELL_TOKENS; index++) {
    const char = input[index];
    if (char === "'") {
      const close = input.indexOf("'", index + 1);
      const end = close < 0 ? input.length : close;
      if (close < 0) uncertain = true;
      appendQuoted(input.slice(index + 1, end));
      index = end;
    } else if (char === '"') {
      let part = "";
      let cursor = index + 1;
      for (; cursor < input.length && input[cursor] !== '"'; cursor++) {
        if (input[cursor] === "\\" && cursor + 1 < input.length && '"\\$`\n'.includes(input[cursor + 1])) {
          cursor++;
          if (input[cursor] !== "\n") part += input[cursor];
        } else if (input[cursor] === "$" && (input[cursor + 1] === "(" || input[cursor + 1] === "{")) {
          const { end, closed } = expansionEnd(input, cursor + 1);
          if (!closed) uncertain = true;
          part += input.slice(cursor, end);
          cursor = end - 1;
        } else {
          part += input[cursor];
        }
      }
      if (cursor >= input.length) uncertain = true;
      appendQuoted(part);
      index = cursor;
    } else if (char === "\\") {
      if (index + 1 < input.length && input[index + 1] !== "\n") appendQuoted(input[index + 1]);
      index++;
    } else if (char === "$" && (input[index + 1] === "(" || input[index + 1] === "{")) {
      const { end, closed } = expansionEnd(input, index + 1);
      if (!closed) uncertain = true;
      if (equalsAt < 0) plainName = false;
      word += input.slice(index, end);
      inWord = true;
      index = end - 1;
    } else if (char === "`") {
      const close = input.indexOf("`", index + 1);
      const end = close < 0 ? input.length : close + 1;
      if (close < 0) uncertain = true;
      if (equalsAt < 0) plainName = false;
      word += input.slice(index, end);
      inWord = true;
      index = end - 1;
    } else if (char === "#" && !inWord) {
      const newline = input.indexOf("\n", index);
      index = newline < 0 ? input.length : newline - 1;
    } else if (char === "\n") {
      flush();
      if (tokens.length < MAX_SHELL_TOKENS) tokens.push({ text: ";", op: "control" });
    } else if (/\s/.test(char)) {
      flush();
    } else if (";&|<>()".includes(char)) {
      // `2>file`: an unquoted all-digit word right before a redirection is its file descriptor, not a word.
      if ((char === ">" || char === "<") && inWord && !quoted && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      flush();
      const redirect = REDIRECT_OPERATORS.find((operator) => input.startsWith(operator, index));
      const control = redirect === undefined ? CONTROL_OPERATORS.find((operator) => input.startsWith(operator, index)) : undefined;
      const operator = redirect ?? control ?? char;
      if (tokens.length < MAX_SHELL_TOKENS) tokens.push({ text: operator, op: redirect !== undefined ? "redirect" : "control" });
      index += operator.length - 1;
    } else {
      if (char === "=" && equalsAt < 0) equalsAt = word.length;
      word += char;
      inWord = true;
    }
  }
  flush();
  return tokens;
}

/**
 * Drops leading `NAME=value` assignments (written unquoted, so a quoted word is never mistaken for one). A dropped assignment whose
 * value is unterminated makes the rest uncertain: `uncertain.value` is set, since its true end (and so the command) is unknown.
 */
function withoutAssignments(tokens: ShellToken[], uncertain: { value: boolean }): ShellToken[] {
  let start = 0;
  while (start < tokens.length && tokens[start].assignment === true) {
    if (tokens[start].uncertain === true) uncertain.value = true;
    start++;
  }
  return start === 0 ? tokens : tokens.slice(start);
}

/** A `cd` argument whose directory cannot be known without expansion (`$HOME`, `~`, `-`, a substitution). */
function knownDirectory(argument: string | undefined): string | undefined {
  if (argument === undefined || argument === "" || argument === "-" || argument.startsWith("~") || /[$`]/.test(argument)) return undefined;
  return argument;
}

/** Redirection operators that only read (`<`, `<<`, `<<<`, `<&`); every other one may write a file. */
const SHELL_READ_REDIRECTS: ReadonlySet<string> = new Set(["<", "<<", "<<<", "<&"]);
/** Targets that duplicate/close a descriptor or discard output when paired with `>&` (`2>&1`, `>&-`, `>&/dev/null`). */
const SHELL_DUP_HARMLESS_TARGET = /^(?:\/dev\/null|-|\d+)$/;

/** True when `operator target` only reads, discards to `/dev/null`, or duplicates/closes an fd (`2>&1`, `>&-`), never creating a file like `> 123`. */
export function isHarmlessRedirect(operator: string, target: string): boolean {
  if (SHELL_READ_REDIRECTS.has(operator)) return true;
  if (operator === ">&") return SHELL_DUP_HARMLESS_TARGET.test(target);
  return target === "/dev/null";
}

/** True when `tail` contains an output redirection that may persist to a file (not `/dev/null` or an fd duplicate). */
function tailHasWriteRedirect(tail: readonly ShellToken[]): boolean {
  let pendingRedirect: string | undefined;
  for (const token of tail) {
    if (token.op === "redirect") {
      pendingRedirect = token.text;
      continue;
    }
    if (pendingRedirect !== undefined) {
      if (token.op !== undefined || !isHarmlessRedirect(pendingRedirect, token.text)) {
        return true;
      }
      pendingRedirect = undefined;
    }
  }
  return pendingRedirect !== undefined && !SHELL_READ_REDIRECTS.has(pendingRedirect);
}

/** One unwrapping step on tokens: the inner command of a shell wrapper, after `cd <dir> &&`, or after `timeout`. */
function unwrapTokens(
  tokens: ShellToken[], dirs: Array<string | undefined>, outerWriteRedirect: { value: boolean },
): ShellToken[] | undefined {
  const head = tokens[0];
  if (!head || head.op) return undefined;
  const name = executableName(head.text).toLowerCase();
  if (WRAPPER_SHELLS.has(name)) {
    for (let index = 1; index < Math.min(tokens.length, 9); index++) {
      const option = tokens[index];
      if (option.op || !option.text.startsWith("-")) return undefined;
      if (SHELL_COMMAND_FLAG.test(option.text)) {
        const script = tokens[index + 1];
        const tail = tokens.slice(index + 2);
        // `bash -c 'sleep 1' && npm test`: the outer tail is another command, so the wrapper is not the whole command line and
        // is never replaced by its script (that would silently drop `npm test`). Positional `$0 $1` words and redirections may follow.
        if (tail.some((token) => token.op === "control")) return undefined;
        if (tailHasWriteRedirect(tail)) outerWriteRedirect.value = true;
        return script && !script.op && !script.uncertain ? tokenizeShell(script.text) : undefined;
      }
    }
    return undefined;
  }
  if (name === "cd") {
    const separator = tokens.findIndex((token) => token.op === "control" && (token.text === "&&" || token.text === ";" || token.text === "||"));
    if (separator < 0) return undefined;
    const args = tokens.slice(1, separator).filter((token) => !token.op && token.text !== "--" && !/^-[LPe@]+$/.test(token.text));
    // After `cd x || ...` the rest only runs when the cd failed, so its directory is unknown.
    dirs.push(args.length === 1 && tokens[separator].text !== "||" && !args[0].op ? knownDirectory(args[0].text) : undefined);
    return tokens.slice(separator + 1);
  }
  if (name === "timeout") {
    for (let index = 1; index < Math.min(tokens.length, 9); index++) {
      const word = tokens[index];
      if (word.op) return undefined;
      if (TIMEOUT_VALUE_OPTIONS.has(word.text)) {
        index++;
      } else if (!word.text.startsWith("-")) {
        // The first non-option word is the duration; the command follows it.
        return TIMEOUT_DURATION.test(word.text) ? tokens.slice(index + 1) : undefined;
      }
    }
    return undefined;
  }
  return undefined;
}

/** What a shell tool really ran: the innermost command's tokens and the directories its leading `cd`s moved to, in order. */
export interface ShellCommandAnalysis {
  /** Tokens of the unwrapped command, operators included, leading assignments dropped. */
  words: ShellToken[];
  /** Each leading `cd` target in order; undefined where the directory cannot be known without expansion. */
  dirs: Array<string | undefined>;
  /**
   * True when a dropped leading assignment or the executable word itself holds an unterminated quote or expansion: where the
   * executable really starts is unknown, so it must never be taken as a command name.
   */
  headUncertain: boolean;
  /** True when an unwrapped shell wrapper carried an outer file-writing redirection (`bash -c '...' > report`). */
  outerWriteRedirect: boolean;
}

/**
 * Peels `bash -lc '...'` / `sh -c "..."` wrappers, leading `cd <dir> &&` (recording the directory) and a `timeout [options]
 * <duration>` prefix off a command line, on quote-aware tokens. A wrapper followed by another command (`bash -c 'x' && y`) is
 * kept whole. Pure string parsing over a bounded prefix: nothing is executed.
 */
export function analyzeShellCommand(command: string): ShellCommandAnalysis {
  const uncertain = { value: false };
  const outerWriteRedirect = { value: false };
  let tokens = withoutAssignments(tokenizeShell(command), uncertain);
  const dirs: Array<string | undefined> = [];
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const inner = unwrapTokens(tokens, dirs, outerWriteRedirect);
    if (inner === undefined) break;
    const next = withoutAssignments(inner, uncertain);
    if (next.length === 0) break;
    tokens = next;
  }
  return {
    words: tokens, dirs, headUncertain: uncertain.value || tokens[0]?.uncertain === true,
    outerWriteRedirect: outerWriteRedirect.value,
  };
}

/** The unwrapped command as plain words separated by spaces (see `analyzeShellCommand`); for display and tests. */
export function unwrapShellCommand(command: string): string {
  return analyzeShellCommand(command).words.map((token) => token.text).join(" ").slice(0, MAX_PARSED_COMMAND_CHARS);
}

/** The executable of an unwrapped command, when its first token is a plain command word (never an assignment or operator). */
function commandExecutable(words: readonly ShellToken[]): string | undefined {
  const head = words[0];
  if (!head || head.op || head.assignment) return undefined;
  const executable = executableName(head.text);
  return COMMAND_WORD.test(executable) ? executable : undefined;
}

/** The lower-case executable word of a shell tool's command (after unwrapping), or undefined for a non-shell tool. */
export function shellCommandHead(tool: string, target: string | undefined): string | undefined {
  if (!SHELL_TOOLS.test(tool) || target === undefined) return undefined;
  return commandExecutable(analyzeShellCommand(target).words)?.toLowerCase();
}

/** Whether a tool is a shell whose `target` is a command line. */
export function isShellTool(tool: string): boolean {
  return SHELL_TOOLS.test(tool);
}

/**
 * The aggregation key of one tool event: the executable plus at most one plain subcommand word for a shell command
 * (`npm test`, `git diff`), or the tool name otherwise. Shell wrappers (`bash -lc`, `sh -c`), `cd <dir> &&` and `timeout`
 * prefixes are unwrapped first on quote-aware tokens, so a quoted path or a multi-word value of an assignment can never become
 * the key; anything ambiguous falls back to the tool name. Arguments, paths, environment assignments and URLs never reach it.
 */
export function commandTimingKey(tool: string, target: string | undefined, redact: Redactor): string {
  let key = tool.trim() || "tool";
  if (SHELL_TOOLS.test(tool) && target !== undefined) {
    const { words, headUncertain } = analyzeShellCommand(target);
    // An unterminated quote or substitution before or in the executable leaves its start unknown: the tool name is kept.
    const executable = headUncertain ? undefined : commandExecutable(words);
    if (executable) {
      const allowed = Object.hasOwn(SUBCOMMANDS, executable.toLowerCase()) ? SUBCOMMANDS[executable.toLowerCase()] : undefined;
      const second = words[1];
      key = second !== undefined && !second.op && !second.uncertain && allowed?.has(second.text) ? `${executable} ${second.text}` : executable;
    }
  }
  return clip(redact(key), MAX_COMMAND_KEY_CHARS);
}

/** Tool starts awaiting their end; the oldest is forgotten beyond this. */
const MAX_OPEN_COMMAND_STARTS = 64;

/**
 * Attributes wall time to the tool events a streaming CLI reports. A call whose start was observed under a correlation id
 * (`noteStart`) and whose end carries the same id is measured exactly: monotonic end minus start. Calls are never paired by their
 * key, so concurrent calls of one command cannot borrow each other's start. Without a matching start (the CLI reported the call
 * only once it finished), the time since the previous recorded end is used as an upper bound of the call's duration (it includes
 * the model's thinking time). Totals are only aggregated once a call ended.
 */
export class CommandTimingCollector {
  private readonly totals = new Map<string, { count: number; total_ms: number; max_ms: number }>();
  /** Correlation id -> monotonic start of a call not yet ended, oldest first (insertion order). */
  private readonly openStarts = new Map<string, number>();
  private lastAt: number;
  private named = 0;

  constructor(startedAt: number, private readonly redact: Redactor = createSecretRedactor()) {
    this.lastAt = startedAt;
  }

  /** Records that the call `correlationId` started at monotonic `at`; a later `record` with the same id measures start -> end. */
  noteStart(correlationId: string, at: number): void {
    this.openStarts.delete(correlationId);
    this.openStarts.set(correlationId, at);
    if (this.openStarts.size > MAX_OPEN_COMMAND_STARTS) this.openStarts.delete(this.openStarts.keys().next().value!);
  }

  /** Records the end of one call at monotonic `at`. */
  record(tool: string, target: string | undefined, at: number, correlationId?: string): void {
    let key = commandTimingKey(tool, target, this.redact);
    const start = correlationId === undefined ? undefined : this.openStarts.get(correlationId);
    if (correlationId !== undefined) this.openStarts.delete(correlationId);
    const duration = Math.max(0, Math.round(at - (start !== undefined && start <= at ? start : this.lastAt)));
    this.lastAt = Math.max(this.lastAt, at);
    if (!this.totals.has(key) && key !== OTHER_COMMAND_KEY && this.named >= MAX_COMMAND_NAMED_KEYS) key = OTHER_COMMAND_KEY;
    if (!this.totals.has(key) && key !== OTHER_COMMAND_KEY) this.named += 1;
    const entry = this.totals.get(key) ?? { count: 0, total_ms: 0, max_ms: 0 };
    entry.count += 1;
    entry.total_ms += duration;
    entry.max_ms = Math.max(entry.max_ms, duration);
    this.totals.set(key, entry);
  }

  snapshot(): PhaseTimings["command_durations_ms"] | undefined {
    return this.totals.size === 0 ? undefined : Object.fromEntries(this.totals);
  }
}

/** Validates and redacts stored phase timings: stored JSON is untrusted. */
export function sanitizePhaseTimings(value: unknown, redact: Redactor): PhaseTimings | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const source = value as Record<string, unknown>;
  const result: PhaseTimings = {};
  for (const key of ["queue_ms", "exec_ms", "capture_ms"] as const) {
    const ms = count(source[key]);
    if (ms !== undefined) result[key] = Math.round(ms);
  }
  const commands = source.command_durations_ms;
  if (typeof commands === "object" && commands !== null && !Array.isArray(commands)) {
    const clean: NonNullable<PhaseTimings["command_durations_ms"]> = {};
    // The overflow entry is always kept: it is the only evidence that more commands ran than the cap allows.
    const entries = Object.entries(commands);
    const overflow = entries.filter(([name]) => name === OTHER_COMMAND_KEY);
    const ordered = [...entries.filter(([name]) => name !== OTHER_COMMAND_KEY).slice(0, MAX_COMMAND_TIMING_KEYS - overflow.length), ...overflow];
    for (const [name, entry] of ordered) {
      if (typeof entry !== "object" || entry === null || name === "__proto__") continue;
      const { count: runs, total_ms, max_ms } = entry as Record<string, unknown>;
      const safeRuns = count(runs);
      const total = count(total_ms);
      const max = count(max_ms);
      if (safeRuns === undefined || total === undefined || max === undefined) continue;
      Object.defineProperty(clean, clip(redact(name), MAX_COMMAND_KEY_CHARS), {
        value: { count: Math.round(safeRuns), total_ms: Math.round(total), max_ms: Math.round(max) },
        enumerable: true, writable: true, configurable: true,
      });
    }
    if (Object.keys(clean).length > 0) result.command_durations_ms = clean;
  }
  return only(result);
}

function sanitizeSelectionSource(value: unknown): SelectionSource | undefined {
  return typeof value === "string" && SELECTION_SOURCES.has(value) ? value as SelectionSource : undefined;
}

function durationOf(meta: Partial<JobRecord>): number | undefined {
  const recorded = count(meta.result?.duration_ms);
  if (recorded !== undefined) return recorded;
  const start = Date.parse(meta.started_at ?? "");
  const end = Date.parse(meta.finished_at ?? "");
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
}

function toRunItem(stored: StoredJob, redact: Redactor): TelemetryRunItem | undefined {
  const { meta } = stored;
  if (!isStatus(meta.status)) return undefined;
  const nativeEffort = text(meta.native_effort, redact);
  const optional = {
    effort: text(meta.effort, redact),
    native_effort: nativeEffort !== undefined && nativeEffort !== text(meta.effort, redact) ? nativeEffort : undefined,
    role: text(meta.role, redact),
    mode: meta.mode === "readonly" || meta.mode === "write" ? meta.mode : undefined,
    isolation: meta.isolation === "shared" || meta.isolation === "worktree" ? meta.isolation : undefined,
    plan_id: text(meta.plan_id, redact),
    subtask_id: text(meta.subtask_id, redact),
    label: text(meta.label, redact, MAX_LABEL_CHARS),
    created_at: isoTime(meta.created_at),
    started_at: isoTime(meta.started_at),
    finished_at: isoTime(meta.finished_at),
    duration_ms: durationOf(meta),
    exit_code: typeof meta.result?.exit_code === "number" ? meta.result.exit_code : undefined,
    usage: sanitizeUsage(meta.result?.usage),
    contract: meta.result?.contract,
    stall_signal: sanitizeStall(meta.stall_signal, redact),
    semantic_visibility: meta.semantic_visibility,
    verification: sanitizeVerification(meta.verification, redact),
    phase_timings: sanitizePhaseTimings(meta.phase_timings, redact),
    selection_source: sanitizeSelectionSource(meta.selection_source),
    worktree: sanitizeRunWorktree(meta.worktree, redact),
    error_code: text(meta.error?.code, redact, MAX_LABEL_CHARS),
    error_message: text(meta.error?.message, redact, MAX_ERROR_CHARS),
  };
  const defined = Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined));
  return {
    job_id: stored.job_id,
    status: meta.status,
    harness: text(meta.harness, redact) ?? "unknown",
    model: text(meta.model, redact) ?? "unknown",
    ...defined,
    warnings_count: Array.isArray(meta.warnings) ? meta.warnings.length : 0,
  };
}

function createdMs(item: TelemetryRunItem, fallback: number): number {
  return item.created_at ? Date.parse(item.created_at) : fallback;
}

interface LoadedRun {
  item: TelemetryRunItem;
  stored: StoredJob;
  sortKey: number;
}

/**
 * Before a read reports `running`/`queued` jobs, persisted jobs whose owner process and CLI are provably gone are marked failed
 * (see `JobStore.reconcileOrphanedJobs`; throttled, never touching a job that may be live). Best effort: a read never fails on it.
 */
async function reconcileOrphans(store: JobStore): Promise<void> {
  try {
    // The plan node of a reconciled job is reconciled too, so plan progress never shows a dead attempt as running.
    const ledger = new PlanLedger(store.getPlansDir());
    await store.reconcileOrphanedJobs({ onReconciled: (record) => ledger.reconcileInterruptedJob(record) });
  } catch {
    // Reconciliation is an optimisation of what the read reports; the read itself proceeds.
  }
}

async function loadRuns(store: JobStore, limit: number, redact: Redactor): Promise<{ runs: LoadedRun[]; capped: boolean }> {
  await reconcileOrphans(store);
  const { jobs: stored, scan_truncated: scanTruncated } = await store.listStoredJobsWithMeta({ limit });
  const runs: LoadedRun[] = [];
  for (const job of stored) {
    const item = toRunItem(job, redact);
    if (item) runs.push({ item, stored: job, sortKey: createdMs(item, job.mtimeMs) });
  }
  runs.sort((left, right) => right.sortKey - left.sortKey || (left.item.job_id < right.item.job_id ? -1 : 1));
  // Capped when the record limit was reached OR the directory scan hit its cap: either way older jobs were never looked at, even if
  // fewer than `limit` readable records came back (unreadable directories count against the scan, not against the limit).
  return { runs, capped: scanTruncated || stored.length >= Math.min(limit, MAX_SCANNED_JOBS) };
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_SCANNED_JOBS, Math.max(1, Math.floor(value)));
}

// ---------------------------------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The newest runs first, with secrets redacted, plus whether the underlying global scan hit its cap. `scan_truncated` is decided
 * BEFORE the `planId` / `activeOnly` filters run, so a few matching runs never hide that other jobs fell outside the scan.
 */
export async function collectRunsWithMeta(
  opts: TelemetryOptions & { planId?: string; activeOnly?: boolean; limit?: number } = {},
): Promise<{ runs: TelemetryRunItem[]; scan_truncated: boolean }> {
  const limit = clampLimit(opts.limit, DEFAULT_RUN_LIMIT);
  const filtered = opts.planId !== undefined || opts.activeOnly === true;
  const { runs, capped } = await loadRuns(new JobStore(opts.runsDir), filtered ? MAX_SCANNED_JOBS : limit, createSecretRedactor());
  return {
    runs: runs
      .map(({ item }) => item)
      .filter((item) => opts.planId === undefined || item.plan_id === opts.planId)
      .filter((item) => !opts.activeOnly || ACTIVE_STATUSES.has(item.status))
      .slice(0, limit),
    scan_truncated: capped,
  };
}

/** The newest runs first, with secrets redacted. Filters are applied within the bounded recent history. */
export async function collectRuns(
  opts: TelemetryOptions & { planId?: string; activeOnly?: boolean; limit?: number } = {},
): Promise<TelemetryRunItem[]> {
  return (await collectRunsWithMeta(opts)).runs;
}

// ---------------------------------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------------------------------

function asJobRecord(meta: Partial<JobRecord>, jobId: string): JobRecord | undefined {
  if (!isStatus(meta.status) || typeof meta.created_at !== "string") return undefined;
  return { ...meta, job_id: jobId, version: typeof meta.version === "number" ? meta.version : 0 } as JobRecord;
}

/** Progress without the ready-to-send `orch_run` prompts and working directories, which have no place in a summary. */
function compactProgress(progress: PlanProgressSummary, redact: Redactor): PlanProgressSummary {
  const blocked: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const [id, reasons] of Object.entries(progress.blocked)) blocked[id] = reasons.map((reason) => clip(redact(reason), MAX_SUMMARY_CHARS));
  return {
    ...progress,
    blocked,
    next_actions: progress.next_actions.map((action) => ({
      tool: action.tool,
      args: Object.fromEntries(Object.entries(action.args).filter(([key]) => key !== "prompt" && key !== "cwd")),
      reason: redact(action.reason),
    })),
  };
}

/** A recorded attempt has priority. Only nodes without a ledger reference infer an attempt from recent runs. */
async function planJobsByNode(
  plan: PersistedPlanRecord, jobs: ReadonlyMap<string, JobRecord>, store: JobStore,
): Promise<Map<string, JobRecord>> {
  const newest = new Map<string, JobRecord>();
  for (const job of jobs.values()) {
    if (job.plan_id !== plan.plan_id || job.subtask_id === undefined) continue;
    const current = newest.get(job.subtask_id);
    if (!current || (Date.parse(job.created_at) - Date.parse(current.created_at) || job.version - current.version ||
      job.job_id.localeCompare(current.job_id)) > 0) newest.set(job.subtask_id, job);
  }
  const selected = new Map<string, JobRecord>();
  for (const id of plan.node_order) {
    const state = plan.nodes[id].state;
    const latest = state.latest_job_id ?? state.job_ids?.at(-1);
    let job = latest === undefined ? newest.get(id) : jobs.get(latest);
    if (latest !== undefined && job === undefined) {
      const meta = await store.readStoredJobMeta(latest);
      if (meta) job = asJobRecord(meta, latest);
    }
    if (job && (job.plan_id === undefined || job.plan_id === plan.plan_id) &&
      (job.subtask_id === undefined || job.subtask_id === id)) selected.set(id, job);
  }
  return selected;
}

function planNode(node: PersistedPlanNode, job: JobRecord | undefined, redact: Redactor): TelemetryPlanNode {
  const state: PlanNodeState = { ...node.state };
  if (job) {
    state.latest_job_id = job.job_id;
    state.status = job.status;
    state.contract = job.result?.contract ?? state.contract;
    state.verification_status = job.verification?.status ?? state.verification_status;
    state.integrated = state.integrated || job.worktree?.integrated || undefined;
  }
  if (state.blocked_reason !== undefined) state.blocked_reason = clip(redact(state.blocked_reason), MAX_SUMMARY_CHARS);
  return {
    id: node.id,
    title: clip(redact(node.title), MAX_LABEL_CHARS),
    task_type: redact(node.task_type),
    mode: node.mode,
    isolation: node.isolation,
    harness: redact(node.harness),
    model: redact(node.model),
    effort: redact(node.effort),
    wave: node.wave,
    ...(node.depends_on ? { depends_on: [...node.depends_on] } : {}),
    ...(node.scope ? { scope: node.scope.map((entry) => clip(redact(entry), MAX_PATH_CHARS)) } : {}),
    ...(node.output ? { output: node.output } : {}),
    ...(sanitizeSelectionSource(node.selection_source) ? { selection_source: node.selection_source } : {}),
    state,
  };
}

/** Persisted plans, newest first, with live DAG progress and usage from the bounded recent run history. */
export async function collectPlans(opts: TelemetryOptions & { limit?: number } = {}): Promise<TelemetryPlanItem[]> {
  const store = new JobStore(opts.runsDir);
  const redact = createSecretRedactor();
  const limit = clampLimit(opts.limit, DEFAULT_PLAN_LIMIT);
  const plans = await new PlanLedger(store.getPlansDir()).listPlans(limit);
  if (plans.length === 0) return [];
  const { runs } = await loadRuns(store, MAX_SCANNED_JOBS, redact);
  const jobs = new Map<string, JobRecord>();
  for (const { stored } of runs) {
    const record = asJobRecord(stored.meta, stored.job_id);
    if (record) jobs.set(stored.job_id, record);
  }
  const items: TelemetryPlanItem[] = [];
  for (const plan of plans) {
    const selected = await planJobsByNode(plan, jobs, store);
    const selectedByJob = new Map([...selected.values()].map((job) => [job.job_id, job]));
    const progress = computePlanProgress(plan, selectedByJob);
    const usage = { cost: 0, input: 0, output: 0, cached: 0, duration: 0 };
    for (const { item } of runs) {
      if (item.plan_id !== plan.plan_id) continue;
      usage.cost += item.usage?.cost_usd ?? 0;
      usage.input += item.usage?.input_tokens ?? 0;
      usage.output += item.usage?.output_tokens ?? 0;
      usage.cached += item.usage?.cached_input_tokens ?? 0;
      usage.duration += item.duration_ms ?? 0;
    }
    items.push({
      plan_id: plan.plan_id,
      ...(plan.preset !== undefined ? { preset: redact(plan.preset) } : {}),
      ...(plan.workflow_kind ? { workflow_kind: plan.workflow_kind } : {}),
      ...(plan.auto_advance !== undefined ? { auto_advance: plan.auto_advance } : {}),
      created_at: plan.created_at,
      updated_at: plan.updated_at,
      waves: plan.waves.map((wave) => [...wave]),
      total_nodes: progress.total_nodes,
      completed_nodes: progress.completed_nodes,
      running_nodes: progress.running_nodes,
      failed_nodes: progress.failed_nodes,
      pending_nodes: progress.pending_nodes,
      unintegrated_count: progress.unintegrated.length,
      unverified_count: progress.unverified.length,
      total_cost_usd: roundCost(usage.cost),
      total_input_tokens: usage.input,
      total_output_tokens: usage.output,
      total_cached_tokens: usage.cached,
      total_duration_ms: usage.duration,
      progress: compactProgress(progress, redact),
      nodes: plan.node_order.map((id) => planNode(plan.nodes[id], selected.get(id), redact)),
    });
  }
  return items;
}

// ---------------------------------------------------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------------------------------------------------

interface Accumulator {
  runs: number;
  completed: number;
  failed: number;
  timed_out: number;
  cancelled: number;
  stalls: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  total_duration_ms: number;
  timedRuns: number;
}

function emptyAccumulator(): Accumulator {
  return {
    runs: 0, completed: 0, failed: 0, timed_out: 0, cancelled: 0, stalls: 0, input_tokens: 0, cached_input_tokens: 0,
    output_tokens: 0, cost_usd: 0, total_duration_ms: 0, timedRuns: 0,
  };
}

function addRun(accumulator: Accumulator, item: TelemetryRunItem): void {
  accumulator.runs++;
  if (item.status === "completed" || item.status === "failed" || item.status === "timed_out" || item.status === "cancelled") {
    accumulator[item.status]++;
  }
  if (item.stall_signal) accumulator.stalls++;
  accumulator.input_tokens += item.usage?.input_tokens ?? 0;
  accumulator.cached_input_tokens += item.usage?.cached_input_tokens ?? 0;
  accumulator.output_tokens += item.usage?.output_tokens ?? 0;
  accumulator.cost_usd += item.usage?.cost_usd ?? 0;
  if (item.duration_ms !== undefined) {
    accumulator.total_duration_ms += item.duration_ms;
    accumulator.timedRuns++;
  }
}

function byCostThenRuns(left: { cost_usd: number; runs: number }, right: { cost_usd: number; runs: number }): number {
  return right.cost_usd - left.cost_usd || right.runs - left.runs;
}

function breakdown(items: readonly TelemetryRunItem[], keyOf: (item: TelemetryRunItem) => string): TelemetryBreakdownRow[] {
  const groups = new Map<string, Accumulator>();
  for (const item of items) {
    const key = keyOf(item);
    let accumulator = groups.get(key);
    if (!accumulator) groups.set(key, accumulator = emptyAccumulator());
    addRun(accumulator, item);
  }
  return [...groups].map(([key, { timedRuns, ...row }]) => ({
    key,
    ...row,
    cost_usd: roundCost(row.cost_usd),
    avg_duration_ms: timedRuns > 0 ? Math.round(row.total_duration_ms / timedRuns) : 0,
  })).sort((left, right) => byCostThenRuns(left, right) || (left.key < right.key ? -1 : 1));
}

async function planDetails(
  ledger: PlanLedger, planId: string,
): Promise<{ workflow_kind?: string; created_at?: string } | undefined> {
  try {
    const plan = await ledger.loadPlan(planId);
    return plan ? { ...(plan.workflow_kind ? { workflow_kind: plan.workflow_kind } : {}), created_at: plan.created_at } : undefined;
  } catch {
    return undefined; // A plan ID that is not a valid ledger name has no plan record.
  }
}

/**
 * Usage, cost, duration, stall and outcome totals by harness, model, role and plan. `days > 0` keeps only runs created
 * within that many days before `now`; otherwise all stored runs count. At most the newest 1000 runs are read.
 */
export async function collectStats(opts: TelemetryOptions & { days?: number } = {}): Promise<TelemetryStats> {
  const now = opts.now ?? Date.now();
  const store = new JobStore(opts.runsDir);
  const days = opts.days !== undefined && Number.isFinite(opts.days) && opts.days > 0 ? opts.days : null;
  const { runs, capped } = await loadRuns(store, MAX_SCANNED_JOBS, createSecretRedactor());
  const cutoff = days === null ? undefined : now - days * DAY_MS;
  const items = runs
    .filter(({ sortKey }) => cutoff === undefined || sortKey >= cutoff)
    .map(({ item }) => item);

  const total = emptyAccumulator();
  for (const item of items) addRun(total, item);
  const planGroups = new Map<string, { runs: number; cost: number; input: number; output: number; duration: number; first: number }>();
  for (const item of items) {
    if (item.plan_id === undefined) continue;
    let group = planGroups.get(item.plan_id);
    if (!group) planGroups.set(item.plan_id, group = { runs: 0, cost: 0, input: 0, output: 0, duration: 0, first: Infinity });
    group.runs++;
    group.cost += item.usage?.cost_usd ?? 0;
    group.input += item.usage?.input_tokens ?? 0;
    group.output += item.usage?.output_tokens ?? 0;
    group.duration += item.duration_ms ?? 0;
    if (item.created_at) group.first = Math.min(group.first, Date.parse(item.created_at));
  }

  const ledger = new PlanLedger(store.getPlansDir());
  const rankedPlans = [...planGroups]
    .map(([plan_id, group]) => ({ plan_id, ...group, cost_usd: roundCost(group.cost) }))
    .sort((left, right) => byCostThenRuns(left, right) || (left.plan_id < right.plan_id ? -1 : 1))
    .slice(0, MAX_PLAN_ROWS);
  const by_plan = await Promise.all(rankedPlans.map(async (plan) => {
    const details = await planDetails(ledger, plan.plan_id);
    const created_at = details?.created_at ?? (Number.isFinite(plan.first) ? new Date(plan.first).toISOString() : undefined);
    return {
      plan_id: plan.plan_id,
      ...(details?.workflow_kind ? { workflow_kind: details.workflow_kind } : {}),
      runs: plan.runs,
      cost_usd: plan.cost_usd,
      input_tokens: plan.input,
      output_tokens: plan.output,
      duration_ms: plan.duration,
      ...(created_at ? { created_at } : {}),
    };
  }));

  return {
    window_days: days,
    generated_at: new Date(now).toISOString(),
    runs_scanned: runs.length,
    truncated: capped,
    totals: {
      runs: total.runs,
      active: items.filter((item) => ACTIVE_STATUSES.has(item.status)).length,
      completed: total.completed,
      failed: total.failed,
      timed_out: total.timed_out,
      cancelled: total.cancelled,
      stalls: total.stalls,
      plans: planGroups.size,
      input_tokens: total.input_tokens,
      cached_input_tokens: total.cached_input_tokens,
      output_tokens: total.output_tokens,
      cost_usd: roundCost(total.cost_usd),
      total_duration_ms: total.total_duration_ms,
    },
    by_harness: breakdown(items, (item) => item.harness),
    by_model: breakdown(items, (item) => item.model),
    by_role: breakdown(items, (item) => item.role ?? NO_ROLE_KEY),
    by_plan,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------------------------------------------------

/** One bounded page of a run's stored output, redacted again on the way out. Offsets count raw stored bytes. */
export async function readRunLogExcerpt(
  jobId: string,
  part: "summary" | "diff" | "stderr" | "checkpoint",
  opts: { runsDir?: string; offsetBytes?: number; limitBytes?: number } = {},
): Promise<LogChunk> {
  if (!LOG_PARTS.includes(part)) throw new Error(`Unsupported log part ${JSON.stringify(part)}.`);
  const store = new JobStore(opts.runsDir);
  const chunk = await store.readLogChunk(jobId, part, opts.offsetBytes, opts.limitBytes);
  return redactRunLogChunk(store, chunk);
}

/** Read the adjacent context through the same bounded, link-refusing store reader as the page. */
async function readLogContext(
  store: JobStore, page: LogChunk, start: number, end: number, alignEnd = false,
): Promise<string | undefined> {
  const chunks: string[] = [];
  let offset = start;
  while (offset < end) {
    const chunk = await store.readLogChunk(page.job_id, page.part, offset, end - offset);
    if (chunk.next_offset_bytes <= offset) return undefined;
    if (chunk.next_offset_bytes > end) return alignEnd ? chunks.join("") : undefined;
    chunks.push(chunk.text);
    offset = chunk.next_offset_bytes;
  }
  return chunks.join("");
}

/** Maps a raw boundary to the stable prefix of the redacted window. */
function redactedPrefixLength(redacted: string, rawPrefix: string, redact: Redactor): number {
  const prefix = redact(rawPrefix);
  let end = 0;
  while (end < prefix.length && end < redacted.length && prefix[end] === redacted[end]) end++;
  return end;
}

/** Redact the complete context before exposing any byte of a page. Cursors always refer to the stored data. */
export async function redactRunLogChunk(store: JobStore, page: LogChunk, redact = createSecretRedactor()): Promise<LogChunk> {
  if (page.text.length === 0) return page;
  const lookahead = redactionLookahead([]);
  const start = Math.max(0, page.offset_bytes - lookahead);
  const end = Math.min(page.total_bytes, page.next_offset_bytes + lookahead);
  const before = await readLogContext(store, page, start, page.offset_bytes);
  const after = await readLogContext(store, page, page.next_offset_bytes, end, true);
  if (before === undefined || after === undefined) return { ...page, text: "" };

  const window = before + page.text + after;
  // The opening line might continue a credential header that begins outside the window. The last token may be incomplete.
  const firstNewline = window.indexOf("\n");
  const openingBoundary = start === 0 ? 0 : firstNewline < 0 ? window.length : firstNewline + 1;
  let closingBoundary = window.length;
  if (end < page.total_bytes) {
    while (closingBoundary > openingBoundary && /\S/u.test(window[closingBoundary - 1])) closingBoundary--;
  }
  const complete = window.slice(openingBoundary, closingBoundary);
  if (complete.length === 0) return { ...page, text: "" };
  const rawStart = Math.max(0, before.length - openingBoundary);
  const rawEnd = Math.max(0, before.length + page.text.length - openingBoundary);
  const sanitized = redact(complete);
  if (sanitized === complete) return { ...page, text: complete.slice(rawStart, rawEnd) };
  const startIndex = redactedPrefixLength(sanitized, complete.slice(0, rawStart), redact);
  const endIndex = redactedPrefixLength(sanitized, complete.slice(0, rawEnd), redact);
  return { ...page, text: sanitized.slice(startIndex, endIndex) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------------------------------------------------

type Disposition = "free" | "needs_force" | "active";

interface InspectedWorktree {
  manifest: WorktreeManifest;
  meta?: Partial<JobRecord>;
  existsOnDisk: boolean;
  /** True only when the manifest's latest captured commit was integrated and no later job of the checkout is unintegrated. */
  integrated: boolean;
  /** Some job of this checkout records an `integrated` flag at all (so the listing reports one). */
  integrationKnown: boolean;
  disposition: Disposition;
  reason?: string;
  /**
   * Wall-clock ms the checkout was last used: the newest `finished_at` (else `created_at`) of its owner and of every job that
   * continued in it or read from it. +Infinity when any of them has no readable timestamp, so age-based cleanup never guesses.
   */
  lastUsedAt: number;
}

interface WorktreeActivity {
  manifest: WorktreeManifest;
  owner?: Partial<JobRecord>;
  activeUserId?: string;
  hasCapture: boolean;
  hasChanges: boolean;
  integrationKnown: boolean;
  integratedAt: number;
  unintegratedAt: number;
  lastUsedAt: number;
}

async function existsOnDisk(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"; // Unknown state counts as present: nothing is removed on a guess.
  }
}

/** Creation time in ms; an unreadable one counts as the newest, so it can only ever block a removal. */
function createdAtMs(meta: Partial<JobRecord>): number {
  const parsed = typeof meta.created_at === "string" ? Date.parse(meta.created_at) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** When a job last used its checkout: its finish time, else its creation time; unreadable counts as the newest. */
function lastUseMs(meta: Partial<JobRecord>): number {
  const parsed = typeof meta.finished_at === "string" ? Date.parse(meta.finished_at) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : createdAtMs(meta);
}

/** Notes that a job (the owner, a continuation or a reader) used the checkout. */
function recordWorktreeUse(activity: WorktreeActivity, meta: Partial<JobRecord>): void {
  activity.lastUsedAt = Math.max(activity.lastUsedAt, lastUseMs(meta));
}

function recordWorktreeJob(activity: WorktreeActivity, meta: Partial<JobRecord>): void {
  const { worktree } = meta;
  recordWorktreeUse(activity, meta);
  activity.hasCapture ||= worktree?.result_commit !== undefined;
  activity.hasChanges ||= worktree?.dirty === true || changedFilesCount(worktree?.changed_files) > 0;
  activity.integrationKnown ||= typeof worktree?.integrated === "boolean";
  if (worktree?.integrated !== true) {
    activity.unintegratedAt = Math.max(activity.unintegratedAt, createdAtMs(meta));
  } else if (activity.manifest.resultCommit !== undefined && worktree.result_commit === activity.manifest.resultCommit) {
    activity.integratedAt = Math.max(activity.integratedAt, createdAtMs(meta));
  }
}

function judge(
  activity: WorktreeActivity, integrated: boolean, exists: boolean,
): { disposition: Disposition; reason?: string } {
  const { manifest, owner: meta, activeUserId, hasCapture, hasChanges } = activity;
  if (isStatus(meta?.status) && ACTIVE_STATUSES.has(meta.status)) return { disposition: "active", reason: `job is ${meta.status}` };
  if (activeUserId) return { disposition: "active", reason: `in use by active job ${activeUserId}` };
  if (!exists) return { disposition: "free" }; // Only stale metadata and a branch are left to clean up.
  if (!meta) return { disposition: "needs_force", reason: "job metadata is unavailable, so its state is unknown" };
  if (!isStatus(meta.status)) return { disposition: "needs_force", reason: "job status is unknown" };
  if (integrated) return { disposition: "free" };
  if (manifest.resultCommit !== undefined || hasCapture) {
    return { disposition: "needs_force", reason: "holds a captured result that was not integrated" };
  }
  if (hasChanges) {
    return { disposition: "needs_force", reason: "holds changes that were not integrated" };
  }
  return { disposition: "free" };
}

/** The JobStore writes this sidecar first so a failed or oversized meta.json cannot hide an active checkout. */
async function activeWorktreeRef(directory: string): Promise<string | undefined> {
  try {
    const { handle, size } = await openRegularFile(join(directory, "worktree-ref.json"), directory);
    try {
      if (size > MAX_WORKTREE_REF_BYTES) return undefined;
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (bytesRead === 0) return undefined;
        offset += bytesRead;
      }
      const ref = JSON.parse(bytes.toString("utf8")) as Partial<WorktreeRef> | null;
      return ref && ACTIVE_STATUSES.has(ref.status ?? "") && typeof ref.worktree_path === "string" ? ref.worktree_path : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Streams the full store for safety decisions while retaining only checkout-owned state. Every job that used a checkout (its
 * owner, a continuation, a reader whose working directory lies inside it) moves the checkout's `lastUsedAt`; unreadable metadata
 * of a job directory makes it unknown (+Infinity) for the checkouts it might have used, so age-based cleanup keeps them.
 */
/** Sidecar persisted in an owner's run dir when a recent reader's run record is pruned while the checkout still lives (M12). */
export const WORKTREE_LAST_USED_FILE = "worktree-last-used.json";

async function readWorktreeLastUsedMs(ownerDir: string): Promise<number | undefined> {
  try {
    const raw = await readFile(join(ownerDir, WORKTREE_LAST_USED_FILE), "utf8");
    const parsed = JSON.parse(raw) as { last_used_at?: unknown } | null;
    const ms = typeof parsed?.last_used_at === "number" ? parsed.last_used_at : Number.NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  } catch {
    return undefined;
  }
}

async function scanWorktreeActivity(store: JobStore, activities: readonly WorktreeActivity[]): Promise<void> {
  let dir;
  let runsDir: string;
  try {
    runsDir = await realpath(dirname(store.getPlansDir()));
    dir = await opendir(runsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const byJob = new Map(activities.map((activity) => [activity.manifest.jobId, activity]));
  const byPath = new Map(activities.map((activity) => [activity.manifest.path, activity]));
  for await (const entry of dir) {
    if (!entry.isDirectory() || entry.name === "plans" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(entry.name)) continue;
    const meta = await store.readStoredJobMeta(entry.name);
    if (!meta) {
      const path = await activeWorktreeRef(join(runsDir, entry.name));
      const activity = path === undefined ? undefined : byPath.get(path);
      if (activity && (activity.activeUserId === undefined || activity.activeUserId > entry.name)) activity.activeUserId = entry.name;
      // A job of unknown state may have used any checkout recently: none of them is old enough for age-based cleanup.
      const unknownOwner = byJob.get(entry.name);
      for (const candidate of unknownOwner ? [unknownOwner] : activities) candidate.lastUsedAt = Number.POSITIVE_INFINITY;
      continue;
    }
    const owner = byJob.get(entry.name);
    if (owner) {
      owner.owner = {
        status: meta.status,
        ...(typeof meta.created_at === "string" ? { created_at: meta.created_at } : {}),
        ...(typeof meta.finished_at === "string" ? { finished_at: meta.finished_at } : {}),
      };
      recordWorktreeJob(owner, meta);
      const preservedUse = await readWorktreeLastUsedMs(join(runsDir, entry.name));
      if (preservedUse !== undefined) owner.lastUsedAt = Math.max(owner.lastUsedAt, preservedUse);
    }
    const checkout = meta.worktree?.path === undefined ? undefined : byPath.get(meta.worktree.path);
    if (checkout && checkout !== owner) recordWorktreeJob(checkout, meta);
    const paths = [meta.effective_cwd, meta.cwd, meta.worktree?.path];
    const active = ACTIVE_STATUSES.has(meta.status ?? "");
    for (const activity of activities) {
      const { manifest } = activity;
      const uses = owner === activity || meta.continued_from === manifest.jobId ||
        paths.some((path) => typeof path === "string" && isInsidePath(manifest.path, path));
      if (!uses) continue;
      if (activity !== owner && activity !== checkout) recordWorktreeUse(activity, meta);
      if (active && (activity.activeUserId === undefined || activity.activeUserId > entry.name)) activity.activeUserId = entry.name;
    }
  }
}

/**
 * Every worktree with an ownership manifest, judged against the whole job store. `onlyJobIds` narrows the result (the store is
 * still scanned in full, since any job may use any checkout); `reconcile: false` skips the orphan reconciliation of the read.
 */
export async function inspectWorktrees(
  opts: TelemetryOptions & { onlyJobIds?: ReadonlySet<string>; reconcile?: boolean },
): Promise<InspectedWorktree[]> {
  const manifests = (await listWorktreeManifests(opts.worktreesDir))
    .filter((manifest) => opts.onlyJobIds === undefined || opts.onlyJobIds.has(manifest.jobId));
  if (manifests.length === 0) return [];
  const activities = manifests.map((manifest): WorktreeActivity => ({
    manifest, hasCapture: false, hasChanges: false, integrationKnown: false,
    integratedAt: Number.NEGATIVE_INFINITY, unintegratedAt: Number.NEGATIVE_INFINITY, lastUsedAt: Number.NEGATIVE_INFINITY,
  }));
  const store = new JobStore(opts.runsDir);
  if (opts.reconcile !== false) await reconcileOrphans(store);
  await scanWorktreeActivity(store, activities);
  const inspected: InspectedWorktree[] = [];
  for (const activity of activities) {
    const { manifest, owner: meta, integrationKnown, integratedAt, unintegratedAt } = activity;
    const exists = await existsOnDisk(manifest.path);
    // A continuation at or after the integration of this capture can still hold unintegrated work.
    const integrated = integratedAt > unintegratedAt;
    // A checkout no job record mentions has no known last use: it is never old enough for age-based cleanup.
    const lastUsedAt = activity.lastUsedAt === Number.NEGATIVE_INFINITY ? Number.POSITIVE_INFINITY : activity.lastUsedAt;
    inspected.push({
      manifest, meta, existsOnDisk: exists, integrated, integrationKnown, lastUsedAt,
      ...judge(activity, integrated, exists),
    });
  }
  return inspected;
}

/** Every worktree with an ownership manifest, and whether a plain `clean` may remove it. */
export async function collectWorktrees(opts: TelemetryOptions = {}): Promise<TelemetryWorktreeEntry[]> {
  const redact = createSecretRedactor();
  return (await inspectWorktrees(opts)).map(({ manifest, meta, existsOnDisk: exists, integrated, integrationKnown, disposition, reason }) => ({
    job_id: manifest.jobId,
    path: redact(manifest.path),
    branch: redact(manifest.branch),
    base_commit: manifest.baseCommit,
    git_common_dir: redact(manifest.gitCommonDir),
    ...(manifest.resultCommit ? { result_commit: manifest.resultCommit } : {}),
    ...(manifest.artifactDigest ? { artifact_digest: manifest.artifactDigest } : {}),
    exists_on_disk: exists,
    ...(isStatus(meta?.status) ? { job_status: meta.status } : {}),
    ...(integrated || integrationKnown ? { integrated } : {}),
    cleanable: disposition === "free",
    ...(disposition !== "free" && reason ? { blocked_reason: clip(redact(reason), MAX_SUMMARY_CHARS) } : {}),
  }));
}
