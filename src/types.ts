import type { DefaultsConfig } from "./config/schema.js";
import type { DriverContract, DriverKind, McpIsolation } from "./drivers.js";

export { DRIVER_KINDS, DRIVER_METADATA, isDriverKind } from "./drivers.js";
export type { DriverContract, DriverKind, DriverMetadata, EffortSupport, McpIsolation, PromptDelivery } from "./drivers.js";

export type RunMode = "readonly" | "write";
export type IsolationMode = "shared" | "worktree";
export type ModelTier = "deep" | "standard" | "light" | "specialist";
export type CostTier = "low" | "medium" | "high" | "premium";
export type SecurityGuarantee = "os_sandbox" | "tool_allowlist" | "unsandboxed";
/** What a run can read: only its working directory, anything the host user can read, or not known / not offered at all. */
export type ReadScope = "cwd_only" | "host_readable" | "unknown" | "unsupported";
/** What shell access a run has, and under which containment. */
export type ShellAccess = "none" | "readonly_sandboxed" | "workspace_sandboxed" | "unsandboxed" | "unknown";
/** Truthful per-driver and per-mode access envelope; `verified: "flags"` means the built argv enforces it, `"unverified"` means it is declared only. */
export type ExecutionEnvelope = {
  read_scope: ReadScope;
  shell: ShellAccess;
  host_secrets_readable?: boolean;
  verified: "flags" | "unverified";
};
/** Whether the CLI loads its own instruction files (AGENTS.md, CLAUDE.md, ...): kept, switched off by flags, or not known. */
export type EcosystemInstructionsSupport = "native" | "stripped" | "unknown";
/** Whether the CLI's own skills load: kept, switched off by flags, off only because readonly drops them, or not known. */
export type EcosystemSkillsSupport = "native" | "stripped" | "readonly_disabled" | "unknown";
/** How native subagents are bounded: depth clamped by flags, disabled in this mode, never available, or not verified. */
export type EcosystemNativeSubagentsSupport = "enforced_clamp" | "disabled_in_mode" | "always_off" | "unverified";
/** What MCP isolation the built argv enforces: all servers off, a selective allowlist, or nothing verified. */
export type EcosystemMcpIsolationSupport = "enforced" | "selective_allowlist" | "unverified";

/** Truthful per-driver and per-mode statement of which parts of a CLI's own ecosystem a worker run keeps or loses. */
export interface EcosystemEnvelope {
  instructions: EcosystemInstructionsSupport;
  skills: EcosystemSkillsSupport;
  native_subagents: EcosystemNativeSubagentsSupport;
  mcp_isolation: EcosystemMcpIsolationSupport;
}
/** Access a subtask needs from its harness; checked against the envelope before any worker is spawned. */
export type SubtaskRequirements = {
  read_scope?: "cwd_only" | "host_readable";
  external_read_paths?: string[];
  shell?: "none" | "readonly";
};
export type AccessDenialKind = "outside_cwd" | "tool_not_allowed" | "permission_denied";
/** One group of denied tool calls; `sample_target` is a redacted, truncated path or pattern, never a command body. */
export type AccessDenial = { kind: AccessDenialKind; tool: string; count: number; sample_target?: string };
export type JobStatus = "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled";
export type FieldProvenance = "default" | "overridden" | "custom";

export type ErrorCode =
  | "CLI_NOT_FOUND"
  | "AUTH_REQUIRED"
  | "QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  | "PROVIDER_OVERLOADED"
  | "RECURSION_BLOCKED"
  | "CONCURRENCY_LIMIT"
  | "QUEUE_FULL"
  | "INVALID_CWD"
  | "MODEL_UNSUPPORTED"
  | "HARNESS_UNAVAILABLE"
  | "DELEGATION_UNAVAILABLE"
  | "SANDBOX_POLICY_VIOLATION"
  | "SANDBOX_UNAVAILABLE"
  | "CAPABILITY_MISMATCH"
  | "PROMPT_TOO_LARGE"
  | "PLAN_REQUIRED"
  | "PLAN_NOT_FOUND"
  | "INVALID_INPUT"
  | "CONFIG_INVALID"
  | "IDEMPOTENCY_CONFLICT"
  | "TIMEOUT"
  | "NON_ZERO_EXIT"
  | "PARSE_ERROR"
  | "WORKTREE_ERROR"
  | "ARTIFACT_COLLECTION_FAILED"
  | "DEPENDENCY_PENDING"
  | "INTEGRATION_CONFLICT"
  | "TARGET_DIRTY"
  | "CANCELLED"
  /** The provider declined the content itself (for example a cybersecurity classifier); an identical retry is refused again. */
  | "CONTENT_REFUSAL"
  /** A multi-round review ran out of rounds before it approved. */
  | "REVIEW_EXHAUSTED"
  /** Apply refused: `defaults.require_verified_apply` is on and a matching passing verification is missing or stale. */
  | "VERIFICATION_REQUIRED"
  /** The plan reached 100% of a configured plan budget limit. */
  | "BUDGET_EXHAUSTED"
  /** The plan was halted by its consecutive-failure circuit breaker. */
  | "PLAN_HALTED"
  /**
   * A shared write (or an apply) targets a checkout that an earlier job's unconfirmed process tree may still be changing. Durable
   * across restarts and runners; only the local operator clears it (`agrmcp worktrees quarantine clear`). Never retryable.
   */
  | "CHECKOUT_QUARANTINED"
  /** Integration refused: a server-owned review or judge gate of the candidate is missing, skipped, or its plan ledger is gone. */
  | "INTEGRATION_GATE_BLOCKED"
  /** Integration refused: the candidate is not the proven, unanimous winner of its tournament. */
  | "TOURNAMENT_NOT_WINNER"
  /** A node-level reroute (`orch_run` with `reroute: true`) is not possible for the node's current state or the requested route. */
  | "REROUTE_NOT_ALLOWED"
  /** The node already spent `defaults.max_node_reroutes` reroutes (manual and auto_advance ones share the counter). */
  | "REROUTE_LIMIT_EXCEEDED"
  /** `orch_cancel` with `skip: true` named a node that may not be skipped (not an idle optional readonly leaf, or already completed). */
  | "SKIP_NOT_ALLOWED"
  /** The plan node was skipped (`orch_cancel` with `skip: true`); it is terminal and is never launched again. */
  | "NODE_SKIPPED"
  | "INTERNAL_ERROR";

/** What to do after a CONTENT_REFUSAL: reroute to one independent model once, or stop and tell the user. */
export type ContentRefusalRemediation = "reroute_independent_once" | "stop";
/** Which provider policy declined the content. */
export type RefusalKind = "cybersecurity" | "content_policy";

/** How the reviewers of a workflow run: one after another, side by side, or merged into one unified pass. */
export type ReviewMode = "sequential" | "parallel" | "unified";
/** How much ceremony a workflow gets. */
export type WorkflowTier = "fast" | "standard" | "high_stakes";
/** How hard a subtask is, which steers the effort tier it is routed to. */
export type SubtaskComplexity = "fast" | "standard" | "deep";
/**
 * Why a route was picked for a subtask. New plans use "override" (the subtask named it), "route" (the plan's `routes[role]` or a
 * tournament's `candidate_routes`), "pool" (picked from the model pool) and "reroute" (a runtime replacement).
 */
export type PlanSelectionSource = "override" | "route" | "pool" | "reroute";
/** Sources only plans stored before pool-first routing carry; still read, never written by a new preview. */
export type LegacySelectionSource = "preset" | "catalog_match" | "fallback";
export type SelectionSource = PlanSelectionSource | LegacySelectionSource;
/**
 * Why a route is being judged at admission. Only the legacy "preset" (an unchanged preset pick of a historical plan) is exempt
 * from role floors; a new preview never produces it.
 */
export type RouteAdmissionSource = SelectionSource;
/** Whether a model card's facts are current: checked within `stale_after_days`, older than that, or never dated. */
export type ModelFreshness = "fresh" | "stale" | "unknown";
/** What an `orch_status` hold waits for; `quorum` wakes once enough of the selected jobs are terminal. */
export type StatusWaitUntil = "any_change" | "any_terminal" | "all_terminal" | "quorum";
/** Severity of one reviewer finding. */
export type FindingSeverity = "critical" | "high" | "medium" | "low" | "advisory";

export type FailureScope = "model" | "harness" | "job";

/** Why a job was stopped for time: its soft limit, an idle stall, the absolute hard cap, or a detected stall loop. */
export type TimeoutKind = "soft" | "idle" | "hard" | "loop";

/** Whether the files a worker changed were captured completely into a commit. */
export type ArtifactStatus = "complete" | "incomplete" | "failed";
/** The kind of structured output a job is contracted to return. */
export type ContractKind = "findings" | "verdict" | "patch_report" | "plan" | "judge";
/** Result of checking a job's output against its contract. */
export type ContractStatus = "valid" | "invalid" | "missing";
/**
 * The kind of unproductive behaviour the stall detector recognised. `polling_wait` is the runner's own diagnostic: a polling
 * shell command (`sleep`, `pgrep`, `watch`, a `while` loop) kept running or repeating without any owned file change.
 */
export type StallPattern = "repeated_action_outcome" | "repeated_error" | "alternating_loop" | "progressless_monologue" | "polling_wait";
/** Why a job runs on another route than the one its plan item (or its parent job) named; `selection_source` is unchanged by it. */
export type OverrideReason = "user_override" | "continuation_model_switch" | "fallback_reroute" | "plan_mismatch";

export type StallSignal = {
  pattern: StallPattern;
  /** How many times the pattern repeated when it was detected. */
  count: number;
  action: "warn" | "terminate";
  /** ISO-8601 timestamp. */
  detected_at: string;
  summary: string;
  high_confidence?: boolean;
};

/** One recorded verification of a candidate change; `source` says who ran the check and so how far to trust it. */
export type VerificationEvidence = {
  status: "passed" | "failed" | "blocked" | "unverified";
  source: "host" | "delegated_sandbox" | "self_reported";
  candidate_sha?: string;
  /** Digest of the exact artifact the check ran against; evidence with a different digest than the staged integration is stale. */
  artifact_digest?: string;
  check_id?: string;
  /** Exit code of the verification command, when it produced one. */
  exit_code?: number;
  /** Job that ran the check, when it ran as a delegated job. */
  source_job_id?: string;
  summary?: string;
  /** ISO-8601 timestamp. */
  recorded_at: string;
};

/** How much of a plan's spend is covered by CLI-reported cost: every job, some jobs, or none. */
export type CostCoverage = "complete" | "partial" | "none";
/** The plan-level resource a budget limit measures. */
export type PlanBudgetMetric = "jobs" | "wall_clock_sec" | "output_tokens" | "cost_usd";
/** Plan budget position: under the wind-down ratio, between wind-down and the limit, or at/over a limit. */
export type PlanBudgetState = "ok" | "wind_down" | "exhausted";

/** Resolved plan-level budget; an absent limit is not enforced. */
export interface PlanBudgetPolicy {
  max_jobs?: number;
  max_wall_clock_sec?: number;
  max_output_tokens?: number;
  max_cost_usd?: number;
  /** Fraction of any limit at which unstarted nodes stop being launched so in-flight work finishes cleanly. */
  wind_down_ratio: number;
}

/** Durable accounting behind a plan budget and its consecutive-failure circuit breaker. */
export interface PlanBudgetUsage {
  first_admitted_at?: string;
  admitted_jobs: number;
  admitted_job_ids: string[];
  counted_job_ids: string[];
  output_tokens: number;
  cost_usd: number;
  jobs_with_cost: number;
  jobs_without_cost: number;
  /** Terminal jobs that reported `usage.output_tokens`; absent in plans recorded before token coverage existed. */
  jobs_with_output_tokens?: number;
  /** Terminal jobs that reported no `usage.output_tokens`; absent in plans recorded before token coverage existed. */
  jobs_without_output_tokens?: number;
  consecutive_failures: number;
  recent_failure_job_ids: string[];
}

/** Derived budget position of a plan, reported in `plan_progress.budget`. */
export interface PlanBudgetStatus {
  state: PlanBudgetState;
  limits: Omit<PlanBudgetPolicy, "wind_down_ratio">;
  wind_down_ratio: number;
  used: { jobs: number; wall_clock_sec: number; output_tokens: number; cost_usd: number };
  max_ratio: number;
  triggering_metric?: PlanBudgetMetric;
  cost_coverage: CostCoverage;
  jobs_with_cost: number;
  jobs_without_cost: number;
  /** How many terminal jobs reported `usage.output_tokens`, computed like `cost_coverage`: output tokens are best effort too. */
  token_coverage: CostCoverage;
  jobs_with_output_tokens: number;
  jobs_without_output_tokens: number;
}

/** Why a plan stopped launching work; it stays halted until the user decides. */
export interface PlanHaltState {
  reason: "consecutive_failures" | "budget_exhausted";
  message: string;
  threshold?: number;
  count?: number;
  triggering_metric?: PlanBudgetMetric;
  failing_job_ids?: string[];
  /** ISO-8601 timestamp. */
  halted_at: string;
  next_step: "ask_user";
}

/**
 * A notice that an old user config still carries retired keys. They are ignored, never an error: the config loads as if they
 * were absent, and `config_warnings` and `quarantined` stay untouched.
 */
export interface ConfigDeprecation {
  code: "LEGACY_PRESETS_IGNORED";
  /** The retired keys found in the user file: `presets.<id>` per preset table, `defaults.default_preset`, `defaults.auto_presets`. */
  keys: string[];
  message: string;
}

/**
 * How a plan stored before presets were retired chose its preset. The `PresetSelection*` types below describe such stored plans
 * only; a new plan never records a preset.
 */
export type PresetSelectionMode = "explicit" | "default" | "auto";

/** A candidate preset that a selection rule considered and passed over, with why. */
export interface PresetSelectionSkipped {
  preset: string;
  rule: string;
  reason: string;
}

/** The structured plan facts auto selection classifies on; never the prompt text or the title. */
export interface PresetSelectionSignals {
  /** Sorted unique resolved role IDs of every expanded subtask (plus the workflow's author role). */
  roles: string[];
  /** Sorted unique resolved role IDs of the subtasks that run in write mode. */
  write_roles: string[];
  workflow_kind?: string;
  /** The workflow tier in force (the caller's, or the computed floor when a tier policy applies). */
  tier?: WorkflowTier;
  /** Floor computed from the declared product scope paths and the security role only. */
  scope_floor: WorkflowTier;
  visual_review: boolean;
  /** Resolved role ID of the workflow's author (`workflow.author_task_type`), when the caller set one. */
  author_role?: string;
  /** Sorted unique `complexity` values the expanded subtasks declare. */
  complexities: SubtaskComplexity[];
  /** True when there is at least one expanded subtask and every one declares complexity "fast". */
  all_subtasks_fast: boolean;
  /** Normalized host vendor family, when known. */
  host_vendor?: string;
}

/** Why the plan runs on its preset; `preset` is always the concrete preset ID, never "auto". */
export interface PresetSelectionInfo {
  mode: PresetSelectionMode;
  /** What the caller passed as `preset` (trimmed), or null when it was omitted. */
  requested: string | null;
  preset: string;
  /** The rule that picked the preset ("explicit", "default_preset", an auto class, or "first_enabled"). */
  rule: string;
  reason: string;
  skipped: PresetSelectionSkipped[];
  /** Present for auto selection only: the signals the rules were evaluated on. */
  signals?: PresetSelectionSignals;
}

export type ConcurrencyScope = DefaultsConfig["concurrency_scope"];

export interface SuggestedAlternative {
  harness: string;
  model: string;
  effort?: string;
  tier?: ModelTier;
  cost_tier?: CostTier;
  reason: string;
}

export interface StructuredError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  raw_error?: string;
  failure_scope?: FailureScope;
  safe_to_reroute?: boolean;
  suggested_alternatives?: SuggestedAlternative[];
  /** Whether any enabled delegation model is still usable; "exhausted" means stop main work and notify the user. */
  delegation_state?: "available" | "exhausted" | "unknown";
  /** True when the failure is best recovered by retrying the SAME harness/model (for example a TIMEOUT). Always false for CONTENT_REFUSAL. */
  retry_same_model?: boolean;
  /** Set on CONTENT_REFUSAL: the recommended next step. */
  remediation?: ContentRefusalRemediation;
  /** Set on TIMEOUT: "soft" = limit reached, "idle" = the CLI stalled, "hard" = the absolute cap was reached. */
  timeout_kind?: TimeoutKind;
  /** Larger `timeout_sec` to retry the same harness/model with. */
  suggested_timeout_sec?: number;
  details?: Record<string, unknown>;
  stderr_tail?: string;
  /** True when the failed job left saved partial progress (tool steps, text, or file changes). */
  has_partial_progress?: boolean;
  /** Ready-to-send `orch_run` call that continues the failed job from its saved progress. */
  resume?: { tool: "orch_run"; args: Record<string, unknown> };
}

export interface ProgressToolStep {
  tool: string;
  target?: string;
  /**
   * In-memory only (`sanitizeCheckpoint` drops it): the numeric arguments (offset, limit, line range) that tell two calls
   * on the same target apart, so reading one file in pages is not mistaken for repeating one call.
   */
  variant?: string;
  /** In-memory only: assistant text arrived after this step started, so the model was still working after the call. */
  followedByText?: boolean;
  status: "started" | "ok" | "error" | "unknown";
}

/** Coarse in-memory lifecycle phase of a live job; never persisted and never part of `JobRecord`. */
export type JobPhase = "queued" | "preparing" | "executing" | "stopping" | "finalizing";

/** O(1) live counters read from a running parser: no partial text, no session id, only the latest tool step. */
export interface LiveProgressStats {
  turns: number;
  /** Monotonic count of tool starts in this attempt (not capped at the checkpoint's tool trail size). */
  tool_calls: number;
  last_tool?: ProgressToolStep;
}

/** Bounded, redacted snapshot of what a job did before it stopped; persisted as `checkpoint.json`. */
export interface ProgressCheckpoint {
  partial_text?: string;
  partial_text_truncated?: boolean;
  tool_trail: ProgressToolStep[];
  turns: number;
  changed_files?: string[];
  diff_excerpt?: string;
  pre_existing_dirty?: boolean;
  /** Opaque provider session id; kept inside checkpoint.json only. */
  provider_session_id?: string;
}

export interface JobProgressSummary {
  has_partial_progress: boolean;
  partial_text_bytes: number;
  tool_calls: number;
  turns: number;
  files_touched: number;
  checkpoint_saved: boolean;
}

export interface UsageStats {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cost_usd?: number;
  incomplete?: boolean;
}

/** The commit that froze a dirty source checkout so a worktree can start from the working state instead of HEAD. */
export interface WorktreeSnapshotInfo {
  commit: string;
  tree: string;
  /** HEAD of the source checkout when the snapshot was taken. */
  head: string;
  /** ISO-8601 timestamp. */
  created_at: string;
  /** Ref that keeps the snapshot commit reachable. */
  ref?: string;
  /** Ref that restores the source checkout's previous state. */
  undo_ref?: string;
}

/** Where a job's wall time went; every field is optional because a phase may not have run. */
export interface PhaseTimings {
  queue_ms?: number;
  exec_ms?: number;
  capture_ms?: number;
  /** Per command name: how often it ran and how long it took in total and at most. */
  command_durations_ms?: Record<string, { count: number; total_ms: number; max_ms: number }>;
}

/** A warning that a running job is close to one of its budgets. */
export interface BudgetPressure {
  level: "warn";
  reason: string;
  /** Used share of the budget; 1 means fully spent. */
  ratio: number;
  metric: "extensions" | "turns" | "tool_calls" | "wall_time";
}

/** Progress of a multi-round review loop. */
export interface ReviewRoundState {
  round: number;
  max_rounds: number;
  mode: ReviewMode;
  /** Decision of the latest round, when one has finished. */
  last_decision?: "approve" | "request_changes" | "block";
  /** Findings from earlier rounds that are still open. */
  open_blocking?: number;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  base_commit: string;
  dirty?: boolean;
  diff_stat?: string;
  changed_files?: string[];
  relative_cwd?: string;
  /** Commit that captured the worker's final state on the worktree branch. */
  result_commit?: string;
  /** Tree object ID of `result_commit`: identifies the exact file content independently of commit metadata. */
  artifact_digest?: string;
  artifact_status?: ArtifactStatus;
  /** True when the captured change contains binary files (the textual diff cannot reproduce them). */
  has_binary_files?: boolean;
  /** Paths that were untracked in the worktree before they were captured into `result_commit`. */
  untracked_files?: string[];
  /** True once `result_commit` has been integrated into its target checkout. */
  integrated?: boolean;
  /** Present when the worktree was seeded from a snapshot of a dirty source checkout. */
  snapshot?: WorktreeSnapshotInfo;
}

export interface JobResult {
  summary: string;
  truncated: boolean;
  total_output_bytes: number;
  exit_code: number;
  duration_ms: number;
  usage?: UsageStats;
  parse_degraded?: boolean;
  /** Parsed structured output when the job was contracted to return one. */
  structured?: unknown;
  contract?: ContractStatus;
  contract_errors?: string[];
  /** Ready-to-send `orch_run` call that asks the same job to repair a missing or invalid contract output. */
  contract_repair?: { tool: "orch_run"; args: Record<string, unknown> };
  /** Changed paths that fall outside the job's declared `scope`. */
  scope_violations?: string[];
  /** Redacted, bounded groups of tool calls the harness denied (outside cwd, tool not allowed, other). */
  access_denials?: AccessDenial[];
  /** Concise next-step advice built from `access_denials`. */
  remediation?: string;
  /** Evidence class of a verdict result: the reviewer ran checks, could not run some, or did not say. */
  approval_evidence?: ApprovalEvidenceClass;
  /** Repository paths a shared-checkout write job changed (normalized, forward slashes). */
  touched_paths?: string[];
  /** Redacted, bounded excerpt of the diff a shared-checkout write job produced. */
  diff_excerpt?: string;
  /** The full REVIEW_EXHAUSTED escalation packet when THIS review's outcome exhausted its lineage (the verdict is kept too). */
  review_exhausted?: ReviewExhaustedDetails;
}

/** Evidence class of a verdict (see `verdictApprovalEvidence`). */
export type ApprovalEvidenceClass = "verified" | "unverified" | "unspecified";

/** Why a review lineage stopped without an approval. */
export type LineageExhaustedReason = "budget_exhausted" | "no_op_repair" | "stalled" | "confirmation_failed";

/** Whether a lineage earned its single confirmation round after the base review budget. */
export type EarnedRoundStatus = "not_evaluated" | "eligible" | "used" | "ineligible";

/** One reviewer of an exhausted lineage, as reported in a REVIEW_EXHAUSTED escalation packet. */
export type ReviewExhaustedReviewerSummary = {
  round: number;
  job_id: string;
  subtask_id?: string;
  harness: string;
  model: string;
  vendor?: string;
  decision?: string;
  contract?: string;
};

/** Structured `details` of a REVIEW_EXHAUSTED error: everything the user needs to decide the next step. */
export interface ReviewExhaustedDetails {
  lineage_id: string;
  reason: LineageExhaustedReason;
  rounds_used: number;
  base_rounds: number;
  ceiling: number;
  earned_round: {
    status: EarnedRoundStatus;
    ineligible_because: string[];
  };
  blockers_per_round: number[];
  closed_per_round: number[];
  open_blockers: Array<{
    finding_id: string;
    severity: string;
    file?: string;
    line?: number;
    requirement_id?: string;
    description: string;
    grounded: boolean;
  }>;
  /** Fingerprint of the last reviewed artifact version; `"unavailable"` when the lineage never recorded one. */
  last_fingerprint: string;
  reviewers: ReviewExhaustedReviewerSummary[];
  /** Absolute path of the durable lineage store holding the full packet (attached on read, never persisted). */
  ledger_path?: string;
  /**
   * Set on a packet carried by a job result that was cut to its byte bound (long descriptions shortened, blockers or reviewers
   * capped); the complete packet is in `ledger_path` and, when it could be saved, in `full_packet_path`.
   */
  details_truncated?: boolean;
  /** Open blockers the packet had before it was cut (present only when `details_truncated`). */
  open_blockers_total?: number;
  /** Job-directory copy of the complete packet (`review-exhausted.json`), when a cut packet's full copy was saved. */
  full_packet_path?: string;
  /** An exhausted lineage is never approved automatically: the host asks the user. */
  next_step: "ask_user";
}

/** Live timeout state of a job; `effective_sec` grows when activity-based extensions are granted. */
export interface JobTimeoutInfo {
  /** The limit the job started with, seconds. */
  soft_sec: number;
  /** The current soft limit including extensions, seconds. */
  effective_sec: number;
  /** Absolute cap, seconds. */
  hard_sec: number;
  /** 0 when idle detection is off or does not apply to this CLI. */
  idle_sec: number;
  extensions_used: number;
  max_extensions: number;
  /** Whether this job can be extended or idle-killed at all (streaming CLI, auto_extend_timeout, not strict). */
  auto_extend: boolean;
  strict: boolean;
  output_mode: "streaming" | "buffered";
}

/** Which role brief a job ran with: never the text itself, only its source and fingerprint. */
export interface JobPersonaMeta {
  /** Canonical role whose brief was injected. */
  role: string;
  /** "builtin": the shipped charter; "file": an operator-owned persona file from the user config directory. */
  source: "builtin" | "file";
  /** SHA-256 (hex) of the exact text inside `<role_brief>`. */
  sha256: string;
  /** UTF-8 size of that text. */
  bytes: number;
  /** Set when a persona file was cut to its size cap. */
  truncated?: boolean;
  /** Skill hints that reached the brief; absent when none were configured or the harness cannot load skills natively. */
  skill_hints_applied?: string[];
}

/** A plan node whose integration gates a continuation inherited from a job it continues (see `JobRecord.origin_gate_targets`). */
export interface OriginGateTarget {
  plan_id: string;
  /** Absent when the continued job ran under the plan but named none of its nodes. */
  subtask_id?: string;
  /** The continued job that ran under that node: the attempt the node's gates are judged on. */
  job_id: string;
}

export interface JobRecord {
  job_id: string;
  version: number;
  status: JobStatus;
  harness: string;
  driver: DriverKind;
  model: string;
  cli_model: string;
  effort: string;
  /**
   * Only when the model name pins another effort (Antigravity `<model>-high`): the effort the CLI really runs at, which the
   * admission gate judged. Absent when it equals `effort`. The same value `orch_plan_preview` shows on the row.
   */
  native_effort?: string;
  mode: RunMode;
  isolation: IsolationMode;
  security_guarantee: SecurityGuarantee;
  /** Canonical role id (aliases resolved, lower case). */
  role?: string;
  /** The role exactly as the caller passed it; present only when it differs from the canonical `role`. */
  role_requested?: string;
  /** The role brief injected ahead of the system context; absent for role-less jobs or when briefs are off. */
  persona?: JobPersonaMeta;
  /** Why the route differs from the planned or inherited one; absent when the job runs the route it was given. */
  override_reason?: OverrideReason;
  /**
   * The orchestrator process that owns this job while it is queued or running: its PID and a non-reversible host id. Lets a
   * later process prove a persisted `running` job orphaned (owner and CLI gone) before it marks it failed.
   */
  owner?: { pid: number; host_id: string };
  label?: string;
  plan_id?: string;
  /**
   * Set (true or false) on every plan-bound job. True: the plan had a durable budget or failure circuit breaker. False: the plan was
   * read and carried neither. Propagated to continuations: only an explicit `false` lets a bare continuation outlive an absent plan
   * ledger; `true` or an absent value (unknown, such as a legacy record) fails closed.
   */
  plan_governed?: boolean;
  /**
   * Whether the plan node this job runs binds its result to an integration gate (a required review or judge, a tournament), read
   * from the plan ledger under its lock at admission. Only an explicit `false` lets the job's result be integrated after the
   * plan ledger aged out; `true` or an absent value (a job of no node, a legacy record) fails closed. Says nothing about budgets:
   * that is `plan_governed`.
   */
  integration_gated?: boolean;
  /**
   * Set (possibly empty) on every continuation: the plan nodes of the jobs it continues, other than the node it runs itself,
   * nearest ancestor first and one entry per node. A continuation carries the work of those jobs (it may run in their worktree),
   * so integrating it needs every listed job to pass the integration gates of its own node as well. Written at admission from the
   * parent's record and never rebuilt from a parent that may be gone later; a continuation record without it (saved by an older
   * version) is resolved by walking `continued_from`, and fails closed when that chain cannot be read.
   */
  origin_gate_targets?: OriginGateTarget[];
  /**
   * The Git checkout a delegated readonly/testing job ran in and verified unchanged from its start to its finish: the real working
   * directory with the HEAD commit and working-tree digest it observed. `record_verification` binds a delegated source to it.
   */
  verified_checkout?: { cwd: string; head: string; tree: string };
  subtask_id?: string;
  /** Task-scoped ID shared by plans of one user prompt; gates opt-in `continue_from_job_id` handoffs. */
  context_id?: string;
  /** Job whose result was handed off to this job as portable context. */
  continued_from?: string;
  /** Exclusions inherited from the plan so reroute suggestions survive plan-cache eviction. */
  exclude_harnesses?: string[];
  exclude_models?: string[];
  /** Harnesses/models named by an explicit subtask override; keep them selectable when judging delegation availability. */
  explicit_harnesses?: string[];
  explicit_models?: string[];
  client_request_id?: string;
  cwd: string;
  effective_cwd: string;
  /** Concurrency session this job counts against; contains local paths, so tool output shows `session_id` instead. */
  session_key?: string;
  /** Short non-reversible label of `session_key`. */
  session_id?: string;
  timeout?: JobTimeoutInfo;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  pid?: number;
  pgid?: number;
  log_path: string;
  warnings: string[];
  worktree?: WorktreeInfo;
  result?: JobResult;
  error?: StructuredError;
  progress?: JobProgressSummary;
  stall_signal?: StallSignal;
  /** Whether the CLI streams events the stall detector can read; "unavailable" means semantic stalls cannot be detected. */
  semantic_visibility?: "streaming" | "unavailable";
  verification?: VerificationEvidence;
  contract_kind?: ContractKind;
  /** Paths or path prefixes the job is allowed to change. */
  scope?: string[];
  /** Access the subtask required from its harness (validated against the execution envelope). */
  requires?: SubtaskRequirements;
  /** Where the job's wall time went. */
  phase_timings?: PhaseTimings;
  /** Why this harness/model was chosen for the subtask. */
  selection_source?: SelectionSource;
  /** Set while the job is close to one of its budgets. */
  budget_pressure?: BudgetPressure;
  /** Repo-scoped review lineage (`LineageLedger`) the job was linked to as author, repair or reviewer. */
  lineage_id?: string;
  /** EVERY review lineage the job was bound to (a multi-artifact review holds several); `lineage_id` is the first. */
  lineage_ids?: string[];
  /** Generation of `lineage_id` a write job was linked in (its integration is gated against that review cycle only). */
  lineage_generation?: number;
  /**
   * Set when the job's durable lineage accounting (a verdict's round outcome, a write's lineage link) could not be written: the
   * job is failed closed, so its verdict or candidate is never consumed downstream unaccounted.
   */
  lineage_settlement?: "incomplete";
}

export type NativeSubagentsState = "enabled" | "disabled_by_config" | "disabled_by_invocation" | "disabled_by_policy" | "unknown";

/** How many jobs one harness may run in parallel and how deep its native subagents may nest. */
export interface HarnessConcurrencyInfo {
  /** Parallel jobs of this harness per session (repository), already limited by the session cap. */
  effective_cap: number;
  /** The per-session cap (`max_concurrency`); kept under this name for compatibility. */
  global_cap: number;
  /** Ceiling on running jobs across all sessions. */
  host_cap?: number;
  scope?: ConcurrencyScope;
  discovered_limit?: number;
  limit_source: "harness_override" | "cli_config" | "fallback";
  fallback_used: boolean;
  native_subagents: NativeSubagentsState;
  native_max_depth?: number;
  discovered_max_depth?: number;
  config_files?: string[];
  warnings?: string[];
}

export interface HarnessHealth {
  harness: string;
  driver: DriverKind;
  enabled: boolean;
  installed: boolean;
  binary_path?: string;
  version?: string;
  auth_status: "ready" | "unauthenticated" | "unknown";
  security_guarantees: Record<RunMode, SecurityGuarantee>;
  /** Access envelope per run mode (what the harness can read and run); see `ExecutionEnvelope`. */
  execution_envelopes?: Record<RunMode, ExecutionEnvelope>;
  /** Which parts of the CLI's own ecosystem (instructions, skills, native subagents, MCP) a run keeps, per mode. */
  ecosystem_envelopes?: Record<RunMode, EcosystemEnvelope>;
  contract?: DriverContract;
  version_supported?: boolean;
  mcp_isolation?: McpIsolation;
  checked_at: string;
  note?: string;
  /** Set when the probe could not run (error or full queue); the installed/auth fields are placeholders, not facts. */
  probe_inconclusive?: boolean;
  runtime_warning?: string;
  /** Set by `agrmcp doctor` and the full MCP catalog; the 8000-byte brief catalog omits it. */
  concurrency?: HarnessConcurrencyInfo;
}
