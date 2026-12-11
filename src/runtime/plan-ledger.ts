import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, opendir, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";
import { z } from "zod";
import { redactSecrets } from "../logging.js";
import type { ArtifactInputEdge, PlanPreviewItem, PlanPreviewResult } from "../planner/preview.js";
import { MAX_EXTERNAL_READ_PATHS } from "../planner/capabilities.js";
import type { NativeSubagentPolicy } from "../config/schema.js";
import { COHERENCE_NODE_ID, WORKFLOW_KINDS, type WorkflowKind } from "../planner/workflows.js";
import { getRoleDefinition } from "../roles/registry.js";
import type {
  ContractKind, ContractStatus, CostCoverage, ErrorCode, FailureScope, IsolationMode, JobRecord, JobStatus, PlanBudgetMetric,
  PlanBudgetPolicy, PlanBudgetState, PlanBudgetStatus, PlanBudgetUsage, PlanHaltState, PresetSelectionInfo, RunMode, SelectionSource,
  SubtaskRequirements, VerificationEvidence,
} from "../types.js";
import { CONTRACT_KINDS, VERDICT_DECISIONS } from "./contracts.js";
import { JobStore, currentHostId } from "./job-store.js";
import { truncateUtf8 } from "./output.js";

/**
 * `PlanBudgetUsage` plus the durable bookkeeping that makes admission rollback and cross-process request deduplication exact.
 * All additions are optional, so plans written before them still load.
 */
export interface LedgerBudgetUsage extends PlanBudgetUsage {
  /** Job whose admission set `first_admitted_at`; rolling it back moves the wall-clock start to the earliest remaining admission. */
  first_admitted_job_id?: string;
  /** Admission time of each admitted job ID (bounded like `admitted_job_ids`). */
  admitted_timestamps?: Record<string, string>;
  /**
   * Maps a caller's `client_request_id` to the job it admitted (newest `MAX_BUDGET_REQUEST_IDS`), so a retry in any process counts once.
   * A legacy entry is the bare job ID; a current one also carries the request's payload fingerprint, so a reused ID with a
   * different payload is detected.
   */
  admitted_request_ids?: Record<string, string | AdmittedRequest>;
  /**
   * Who admitted each job that has not been counted as finished yet, per job ID (bounded like `admitted_job_ids`). An admission is
   * written before the job's node reservation and before its `meta.json`; when the admitting process dies in between, this owner is
   * the only trace that proves the place in the budget (and the `client_request_id` mapped to the job) is held by nobody, so it
   * can be given back (`rollbackDeadPlanAdmission`). An admission written before owners were kept has none and is never given back.
   */
  admission_owners?: Record<string, PlanAdmissionOwner>;
}

/** The process that admitted a job against the plan budget, as `lockOwnerIsDead` judges it, and when. */
export interface PlanAdmissionOwner extends NodeReservationOwner {
  admitted_at: string;
}

/** What a `client_request_id` was admitted as: the job, and (when the caller supplied one) a fingerprint of the request payload. */
export interface AdmittedRequest {
  job_id: string;
  fingerprint?: string;
}

/** A node's status: its latest job's, or `skipped` once the caller skipped it (terminal; a skipped node is never launched again). */
export type PlanNodeStatus = JobStatus | "skipped";

/** A pre-spawn admission failure of a node that has not started any attempt yet: the evidence a caller reroute needs. */
export interface NodeAdmissionError {
  code: ErrorCode;
  failure_scope?: FailureScope;
  harness?: string;
  model?: string;
  at: string;
}

/** A route a node already failed on; `scope` says whether the model or its whole harness failed. */
export interface FailedRoute {
  harness: string;
  model: string;
  scope?: FailureScope;
}

/** The job a caller reroute's `client_request_id` was admitted as, with the fingerprint of that request's payload. */
export interface NodeRerouteRequest {
  job_id: string;
  fingerprint?: string;
}

/**
 * The MCP restriction a plan or a node's latest attempt ran under: `inherit_mcp: false` (no server) or an allowlist. An empty
 * object records "ran, with no restriction", which is different from an absent one ("not known").
 */
export interface PersistedMcpTightening {
  inherit_mcp?: boolean;
  mcp_allowlist?: string[];
}

/** The process that reserved a node, as `lockOwnerIsDead` judges it: host, PID, thread and process start time. */
export interface NodeReservationOwner {
  pid: number;
  host_id: string;
  thread_id?: number;
  process_origin?: number;
}

/**
 * Written with the queued state a reservation puts on a node, before the job's own record exists: who holds the slot and
 * what to restore when that process died first. It lasts only while the node is still queued on `job_id`.
 */
export interface NodeReservation extends NodeReservationOwner {
  job_id: string;
  kind: "admission" | "reroute";
  reserved_at: string;
  /**
   * The node's state from before the reservation (never carrying a reservation of its own). An attempt that was still running
   * then keeps its `active_attempt` owner here, and its outcome is written here when it finishes while the node is still queued
   * on this reservation (`settleSupersededAttempt`), so giving the reservation back restores what that attempt really is by then.
   */
  previous_state: PlanNodeState;
  /** The node's saved route from before a caller reroute rewrote it. */
  previous_route?: Pick<PersistedPlanNode, "harness" | "model" | "effort" | "selection_source">;
}

/**
 * The runner that owns a node's running attempt: what a node's reservation names while it is queued, kept when the node moves to
 * `running` and dropped once the attempt settles (any other status) or another attempt replaces it. It is what lets a second
 * admission or a skip, in this process or any other, tell a running attempt that still has an owner from one whose owner died.
 */
export interface NodeActiveAttempt extends NodeReservationOwner {
  job_id: string;
}

export interface PlanNodeState {
  latest_job_id?: string;
  job_ids?: string[];
  status?: PlanNodeStatus;
  contract?: ContractStatus;
  verdict_decision?: "approve" | "request_changes" | "block";
  verification_status?: "passed" | "failed" | "blocked" | "unverified";
  /** ISO-8601 time of the evidence behind `verification_status`; an older record never overwrites a newer one of the same attempt. */
  verification_recorded_at?: string;
  integrated?: boolean;
  cleaned?: boolean;
  attempts?: number;
  /**
   * Reroutes already spent on this logical subtask, manual (`orch_run` with `reroute: true`) and auto_advance ones alike; capped
   * by `defaults.max_node_reroutes` under the plan lock. Survives attempts, restarts and `fresh: true`.
   */
  reroutes?: number;
  /** Why the node was skipped (redacted, at most 512 bytes); set together with `status: "skipped"`. */
  skip_reason?: string;
  /** ISO-8601 time the node was skipped. */
  skipped_at?: string;
  /** The latest pre-spawn admission failure of a node that never started an attempt; cleared by its first attempt. */
  last_admission_error?: NodeAdmissionError;
  /** Routes this node already failed on (newest last, bounded); a reroute never picks one of them again. */
  failed_routes?: FailedRoute[];
  /** Caller reroutes admitted per `client_request_id` (bounded), so a retry in any process answers with the same job. */
  reroute_requests?: Record<string, NodeRerouteRequest>;
  /** Refusal reroutes already spent on this logical subtask (CONTENT_REFUSAL allows one); survives attempts and restarts. */
  refusal_reroutes?: number;
  /** Blocking must_fix items the latest verdict left open (0 for an approval; absent when no verdict was recorded). */
  open_blocking?: number;
  blocked_reason?: string;
  updated_at?: string;
  /** Commit the latest attempt's worktree result was captured into; survives a restart that forgot the live job. */
  captured_commit?: string;
  /** Tree digest of that captured commit (`worktree.artifact_digest`); the artifact fingerprint of a worktree author. */
  artifact_digest?: string;
  /** Whether the latest attempt left changes to integrate; when absent, a `captured_commit` counts as changes. */
  has_changes?: boolean;
  /**
   * What a review approved: per upstream subtask, the job and captured commit it saw. When any of them changes, the
   * review is stale and no longer approves anything.
   */
  reviewed_upstream?: Record<string, ReviewedUpstream>;
  /**
   * Set while the latest attempt ended in CONTENT_REFUSAL: what the reroute admission needs even when that attempt's `meta.json` is
   * gone, so a deleted file can never bypass the refusal gate. Cleared by the next attempt.
   */
  refusal?: PersistedRefusal;
  /** Repo-scoped review lineage (`LineageLedger`) this node's artifact belongs to; absent in plans saved before lineages existed. */
  lineage_id?: string;
  /** Evidence class of the latest verdict (`verdictApprovalEvidence`): checks ran, could not run, or were not stated. */
  approval_evidence?: "verified" | "unverified" | "unspecified";
  /** Repository paths the latest attempt changed (normalized, forward slashes); the shared-checkout counterpart of a worktree diff. */
  touched_paths?: string[];
  /** Redacted, bounded excerpt of the shared-checkout diff the latest attempt produced. */
  shared_diff_excerpt?: string;
  /**
   * The MCP tightening the latest attempt was admitted under, written before its job is spawned, so a reroute in any process
   * (also after a restart) can only narrow it. Absent when the attempt predates this field: its policy is then not known.
   */
  mcp_tightening?: PersistedMcpTightening;
  /** Set while the node is queued on a job whose own record may not exist yet; see `NodeReservation`. */
  reservation?: NodeReservation;
  /** Set while the node is `running` on a job that was reserved first: its owner, until the attempt settles; see `NodeActiveAttempt`. */
  active_attempt?: NodeActiveAttempt;
}

/** The durable part of a CONTENT_REFUSAL failure: enough to apply the reroute rules without the job's metadata. */
export interface PersistedRefusal {
  job_id: string;
  harness: string;
  model: string;
  /** The refused job's `error.safe_to_reroute` / `error.remediation` (a missing value means "not cleared for a reroute"). */
  safe_to_reroute?: boolean;
  remediation?: string;
  hint?: string;
}

export interface ReviewedUpstream {
  job_id?: string;
  /** The route (harness and model) of that exact job and its vendor family, as resolved when the review was admitted. */
  harness?: string;
  model?: string;
  vendor?: string;
  result_commit?: string;
  /**
   * Fingerprint of the artifact the review saw: `worktree.artifact_digest` for a worktree author, the tree of the shared
   * checkout (`snapshotTree`) for a shared author. A later edit, including a host edit, changes it and makes the approval stale.
   */
  artifact_fingerprint?: string;
}

/** The review rounds spent on one logical artifact (an author subtask): one entry per artifact version that was reviewed. */
export interface ReviewRoundEntry {
  /** Version keys (`<job_id>|<commit>|<fingerprint>`) in the order they were first reserved; the 1-based position is the round number. */
  versions: string[];
  /**
   * Per version key: the admitted job IDs holding it (peer reviewers of one artifact share a version), so rolling back one
   * admission never removes a version another admitted job still uses. A version reserved before holders were tracked lists
   * {@link UNTRACKED_HOLDER}, which a rollback never removes.
   */
  holders?: Record<string, string[]>;
  /** Set once a new round was requested beyond the cap: the artifact is out of rounds whatever its reviews say. */
  refused?: boolean;
}

/** Placeholder holder of a version whose admitted jobs were not tracked (or were committed without a job ID). */
export const UNTRACKED_HOLDER = "*";

/** Result of reserving a review round for one artifact version. */
export interface ReviewRoundReservation {
  /** 1-based round the version holds; for an exhausted artifact, the round it would have needed. */
  round: number;
  max_rounds: number;
  /** True when the version was already reserved (a duplicate launch or a restart) and no new round was used. */
  already_reserved: boolean;
  /** True when a new round was needed but the cap was reached, or a relaunch would overwrite the final blocking verdict; nothing was reserved. */
  exhausted: boolean;
  /** Why `exhausted` is set: the round cap, or the preserved final blocking verdict of the same artifact version. */
  reason?: "round_cap" | "final_verdict";
  /** True when this call added the version (so a rollback may remove it again). */
  added?: boolean;
  /** True when this call recorded the caller's job as a holder of the version (new or shared), so a rollback may give it back. */
  held?: boolean;
  /** The artifact's `refused` flag before this call, for a rollback. */
  previously_refused?: boolean;
}

/** The workflow tier a plan was previewed with; its repair allowance caps the review rounds of the plan's artifacts. */
export interface PersistedWorkflowPolicy {
  tier: string;
  /** Repair rounds after the first review: the artifact gets `repair_allowance + 1` review rounds in total. */
  repair_allowance: number;
  review_mode?: string;
}

/** Default `defaults.max_review_rounds`. */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

export interface PersistedPlanNode {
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
  acceptance?: string[];
  output?: ContractKind;
  inputs?: ArtifactInputEdge[];
  /** `depends_on` edges that only an `inputs` edge asked for: their verdict artifact is evidence, never an approval gate. */
  evidence_only_inputs?: string[];
  cwd_from?: string;
  prompt?: string;
  tournament_group?: string;
  candidate_index?: number;
  is_judge?: boolean;
  judge_candidates?: string[];
  judge_permutation?: number;
  /** Explicit readonly access the subtask needs (normalized at preview time); absent in plans saved before it existed. */
  requires?: SubtaskRequirements;
  /** Per-subtask override of `defaults.native_subagents` (tighten-only). */
  native_subagents?: NativeSubagentPolicy;
  /** Why this route was chosen when the plan was previewed. */
  selection_source?: SelectionSource;
  /** The subtask pinned its effort with `override.effort` (absent in plans saved before it existed, and for unpinned efforts). */
  effort_pinned?: boolean;
  /** F10a: the routed effort a `delta_review` node was right-sized from; restored while the review still holds a round-1 lineage. */
  base_effort?: string;
  /** Tournament starting angle of a candidate node; never set on a judge node. */
  approach_angle?: string;
  /** A readonly leaf nothing else needs: its failure never gates integration (absent on every other node and on older plans). */
  optional?: boolean;
  /** Stage shared with the same node of every peer deliverable; nodes of one `peer_group` were planned on one route. */
  peer_group?: string;
  state: PlanNodeState;
}

interface PlanIntegration {
  integration_id: string;
  path?: string;
  candidate_sha?: string;
  job_ids: string[];
  status: "staged" | "applied" | "discarded" | "conflict";
  created_at: string;
  /** Latest recorded verification of this integration's candidate; bound to its `candidate_sha` and `artifact_digest`. */
  verification?: VerificationEvidence;
}

/** The gates one write node must pass before its result may be integrated. */
export interface WriterIntegrationGates {
  /** Review and verdict nodes connected to the writer (upstream or downstream); judges are listed separately. */
  required_reviews: string[];
  /** Judge nodes connected to the writer; those that judge it (`judge_candidates`) must name it the winner. */
  required_judges: string[];
  /** Set for a tournament candidate: only the proven winner of this group is integrated. */
  tournament_group?: string;
}

/**
 * Server-owned record of which review and judge nodes gate each write node, computed from the expanded plan when it is saved.
 * Integration reads it instead of trusting the nodes that happen to survive in the ledger: a gate listed here that is no longer
 * a node refuses the integration instead of silently dropping out.
 */
export interface IntegrationGatesManifest {
  version: 1;
  by_writer: Record<string, WriterIntegrationGates>;
}

export interface PersistedPlanRecord {
  schema_version: 1;
  plan_id: string;
  cwd?: string;
  context_id?: string;
  /** Set only on a plan saved before presets were retired; a new plan omits it and records no preset. */
  preset?: string;
  /** How a legacy `preset` was chosen; its `preset` is the concrete preset ID (never "auto"). Never set on a new plan. */
  preset_selection?: PresetSelectionInfo;
  /** Revision of the configuration the plan was previewed with; a run under a changed config can be refused. */
  config_revision?: string;
  created_at: string;
  updated_at: string;
  expires_at?: string;
  workflow_kind?: WorkflowKind;
  auto_advance?: boolean;
  auto_advance_paused?: boolean;
  intent?: string;
  host_vendor?: string;
  exclude_harnesses?: string[];
  exclude_models?: string[];
  explicit_harnesses?: string[];
  explicit_models?: string[];
  waves: string[][];
  tournament_groups?: PlanPreviewResult["tournament_groups"];
  nodes: Record<string, PersistedPlanNode>;
  node_order: string[];
  /** Integration gates per write node (see `IntegrationGatesManifest`); absent on plans saved before it existed, then derived from `nodes`. */
  integration_gates?: IntegrationGatesManifest;
  integrations?: PlanIntegration[];
  /** Review rounds per logical artifact, reserved under the ledger lock. */
  review_rounds?: Record<string, ReviewRoundEntry>;
  /** Workflow tier policy of the plan (absent for plans previewed without a tier); caps the review rounds. */
  workflow_policy?: PersistedWorkflowPolicy;
  /** Plan-level budget resolved at preview time; absent when no limit applies. */
  budget_policy?: PlanBudgetPolicy;
  /** Durable accounting behind `budget_policy` and the consecutive-failure breaker. */
  budget_usage?: LedgerBudgetUsage;
  /** Consecutive-failure threshold of the circuit breaker; absent or 0 disables it. */
  kill_after_consecutive_failures?: number;
  /** Set once the plan was halted (breaker or exhausted budget); no new work is admitted until the user decides. */
  halt_state?: PlanHaltState;
  /**
   * Recorded with `halt_state`: whether the halt itself flipped `auto_advance_paused` from false to true (true), or the plan was
   * already paused independently, e.g. by a manual cancel (false). Lifting the halt only un-pauses a pause the halt caused.
   * Absent on plans written before it: their pause is then never lifted automatically.
   */
  paused_by_halt?: boolean;
  /**
   * Tightest-wins MCP tightening of every launch of the plan, written before the job that brought it is spawned: later waves
   * and reroutes, in any process, never get a wider MCP policy. It only ever narrows.
   */
  mcp_tightening?: PersistedMcpTightening;
}

const SAFE_PLAN_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const PLAN_SUFFIX = ".json";
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
/** Largest serialized plan record; 16 subtasks with the maximum 64 KiB prompt each must fit with room to spare. */
export const MAX_PLAN_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_BYTES = 64 * 1024;
/** Largest stored `shared_diff_excerpt` of one plan node. */
const MAX_SHARED_DIFF_EXCERPT_BYTES = 16 * 1024;
/** Most `touched_paths` kept on one plan node. */
const MAX_NODE_TOUCHED_PATHS = 1_000;
/** Largest stored `skip_reason` of a node (UTF-8 bytes); also the limit `orch_cancel` applies to the caller's reason. */
export const MAX_SKIP_REASON_BYTES = 512;
/** Most failed routes remembered per node (oldest dropped first); the reroute cap (at most 20) keeps real plans far below it. */
const MAX_NODE_FAILED_ROUTES = 32;
/** Most caller reroute request IDs remembered per node (oldest dropped first). */
const MAX_NODE_REROUTE_REQUESTS = 32;
/** Directory inside the ledger that holds the interprocess write locks; it never holds plan records. */
const LOCKS_DIR_NAME = ".locks";
/**
 * Directory inside the ledger that holds the repo-scoped review lineages (`LineageLedger`). It never holds plan records, and
 * `pruneOldPlans` never enters it: a lineage must outlive the plans (and their TTL) that reviewed its artifact.
 */
export const LINEAGE_DIR_NAME = "lineage";
const LOCK_SUFFIX = ".lock";
/** How long a ledger write waits for another process by default; a ledger write holds its lock for milliseconds. */
const DEFAULT_LOCK_WAIT_MS = 10_000;
const LOCK_BACKOFF_MIN_MS = 5;
const LOCK_BACKOFF_MAX_MS = 100;
/** A lock with no readable owner (its writer died between creating and filling it) is stale after this long. */
const UNKNOWN_OWNER_LOCK_STALE_MS = 30_000;
/** Largest lock file whose owner is read; anything larger is not a ledger lock and is never judged by its content. */
const MAX_LOCK_OWNER_BYTES = 4_096;
/** Suffix of the short-lived guard file only whose holder may delete a stale lock. */
const RECLAIM_GUARD_SUFFIX = ".reclaim";
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 1_000;
const DAY_MS = 86_400_000;
const MAX_NEXT_ACTIONS = 8;
const FAILED_STATUSES = new Set<PlanNodeStatus>(["failed", "timed_out", "cancelled"]);
const VERIFIED_OR_SKIPPED = new Set<string>(["passed", "skipped"]);

const stringList = z.array(z.string());
const failureScopeSchema = z.enum(["model", "harness", "job"]);
const mcpTighteningSchema = z.object({ inherit_mcp: z.boolean().optional(), mcp_allowlist: stringList.optional() });
/** Everything of a node's state except its reservation, which itself keeps one such state to restore. */
const settledStateSchema = z.object({
  latest_job_id: z.string().optional(),
  job_ids: stringList.optional(),
  status: z.enum(["queued", "running", "completed", "failed", "timed_out", "cancelled", "skipped"]).optional(),
  contract: z.enum(["valid", "invalid", "missing"]).optional(),
  verdict_decision: z.enum(VERDICT_DECISIONS).optional(),
  verification_status: z.enum(["passed", "failed", "blocked", "unverified"]).optional(),
  verification_recorded_at: z.string().optional(),
  integrated: z.boolean().optional(),
  cleaned: z.boolean().optional(),
  attempts: z.number().optional(),
  reroutes: z.number().optional(),
  skip_reason: z.string().optional(),
  skipped_at: z.string().optional(),
  last_admission_error: z.object({
    // Any string is accepted, so a plan written by a server that knows a newer error code still loads.
    code: z.custom<ErrorCode>((value) => typeof value === "string"),
    failure_scope: failureScopeSchema.optional(),
    harness: z.string().optional(),
    model: z.string().optional(),
    at: z.string(),
  }).optional(),
  failed_routes: z.array(z.object({ harness: z.string(), model: z.string(), scope: failureScopeSchema.optional() })).optional(),
  reroute_requests: keyedSchema(z.object({ job_id: z.string(), fingerprint: z.string().optional() })).optional(),
  refusal_reroutes: z.number().optional(),
  open_blocking: z.number().optional(),
  blocked_reason: z.string().optional(),
  updated_at: z.string().optional(),
  captured_commit: z.string().optional(),
  artifact_digest: z.string().optional(),
  has_changes: z.boolean().optional(),
  refusal: z.object({
    job_id: z.string(),
    harness: z.string(),
    model: z.string(),
    safe_to_reroute: z.boolean().optional(),
    remediation: z.string().optional(),
    hint: z.string().optional(),
  }).optional(),
  reviewed_upstream: keyedSchema(z.object({
    job_id: z.string().optional(),
    harness: z.string().optional(),
    model: z.string().optional(),
    vendor: z.string().optional(),
    result_commit: z.string().optional(),
    artifact_fingerprint: z.string().optional(),
  })).optional(),
  lineage_id: z.string().optional(),
  approval_evidence: z.enum(["verified", "unverified", "unspecified"]).optional(),
  touched_paths: stringList.optional(),
  shared_diff_excerpt: z.string().optional(),
  mcp_tightening: mcpTighteningSchema.optional(),
});
const selectionSourceSchema = z.enum(["override", "route", "pool", "reroute", "preset", "catalog_match", "fallback"]);
const savedRouteSchema = z.object({
  harness: z.string(), model: z.string(), effort: z.string(), selection_source: selectionSourceSchema.optional(),
});
const activeAttemptSchema = z.object({
  job_id: z.string(),
  pid: z.number().int(),
  host_id: z.string(),
  thread_id: z.number().optional(),
  process_origin: z.number().optional(),
});
const stateSchema = settledStateSchema.extend({
  reservation: z.object({
    job_id: z.string(),
    kind: z.enum(["admission", "reroute"]),
    pid: z.number().int(),
    host_id: z.string(),
    thread_id: z.number().optional(),
    process_origin: z.number().optional(),
    reserved_at: z.string(),
    // The owner of an attempt that was still running when the reservation replaced it stays with the state to restore; a
    // reservation written before that was kept simply carries none.
    previous_state: settledStateSchema.extend({ active_attempt: activeAttemptSchema.optional() }),
    previous_route: savedRouteSchema.optional(),
  }).optional(),
  active_attempt: activeAttemptSchema.optional(),
});

/** Strict on values so a damaged `requires` fails the load instead of silently dropping a capability requirement. */
const requiresSchema = z.object({
  read_scope: z.enum(["cwd_only", "host_readable"]).optional(),
  external_read_paths: z.array(z.string().max(4_096)).max(MAX_EXTERNAL_READ_PATHS).optional(),
  shell: z.enum(["none", "readonly"]).optional(),
});

const nodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  task_type: z.string(),
  mode: z.enum(["readonly", "write"]),
  isolation: z.enum(["shared", "worktree"]),
  harness: z.string(),
  model: z.string(),
  effort: z.string(),
  wave: z.number(),
  depends_on: stringList.optional(),
  scope: stringList.optional(),
  acceptance: stringList.optional(),
  output: z.enum(CONTRACT_KINDS).optional(),
  inputs: z.array(z.object({ from: z.string(), part: z.enum(["structured", "summary", "diff"]) })).optional(),
  evidence_only_inputs: stringList.optional(),
  cwd_from: z.string().optional(),
  prompt: z.string().optional(),
  tournament_group: z.string().optional(),
  candidate_index: z.number().optional(),
  is_judge: z.boolean().optional(),
  judge_candidates: stringList.optional(),
  judge_permutation: z.number().optional(),
  requires: requiresSchema.optional(),
  native_subagents: z.enum(["cli_limit", "off"]).optional(),
  selection_source: selectionSourceSchema.optional(),
  effort_pinned: z.boolean().optional(),
  base_effort: z.string().optional(),
  approach_angle: z.string().optional(),
  optional: z.boolean().optional(),
  peer_group: z.string().optional(),
  state: stateSchema,
});

const verificationSchema = z.object({
  status: z.enum(["passed", "failed", "blocked", "unverified"]),
  source: z.enum(["host", "delegated_sandbox", "self_reported"]),
  candidate_sha: z.string().optional(),
  artifact_digest: z.string().optional(),
  check_id: z.string().optional(),
  exit_code: z.number().int().optional(),
  source_job_id: z.string().optional(),
  summary: z.string().optional(),
  recorded_at: z.string(),
});

const budgetMetricSchema = z.enum(["jobs", "wall_clock_sec", "output_tokens", "cost_usd"]);
const nonNegativeNumber = z.number().min(0);

const budgetPolicySchema = z.object({
  max_jobs: z.number().int().min(1).optional(),
  max_wall_clock_sec: z.number().min(1).optional(),
  max_output_tokens: z.number().min(1).optional(),
  max_cost_usd: z.number().positive().optional(),
  wind_down_ratio: z.number().min(0).max(1),
});

const budgetUsageSchema = z.object({
  first_admitted_at: z.string().optional(),
  first_admitted_job_id: z.string().optional(),
  admitted_timestamps: keyedSchema(z.string()).optional(),
  admitted_request_ids: keyedSchema(z.union([z.string(), z.object({ job_id: z.string(), fingerprint: z.string().optional() })])).optional(),
  admission_owners: keyedSchema(z.object({
    pid: z.number().int(),
    host_id: z.string(),
    thread_id: z.number().optional(),
    process_origin: z.number().optional(),
    admitted_at: z.string(),
  })).optional(),
  admitted_jobs: nonNegativeNumber,
  admitted_job_ids: stringList,
  counted_job_ids: stringList,
  output_tokens: nonNegativeNumber,
  cost_usd: nonNegativeNumber,
  jobs_with_cost: nonNegativeNumber,
  jobs_without_cost: nonNegativeNumber,
  jobs_with_output_tokens: nonNegativeNumber.optional(),
  jobs_without_output_tokens: nonNegativeNumber.optional(),
  consecutive_failures: nonNegativeNumber,
  recent_failure_job_ids: stringList,
});

const haltStateSchema = z.object({
  reason: z.enum(["consecutive_failures", "budget_exhausted"]),
  message: z.string(),
  threshold: z.number().optional(),
  count: z.number().optional(),
  triggering_metric: budgetMetricSchema.optional(),
  failing_job_ids: stringList.optional(),
  halted_at: z.string(),
  next_step: z.literal("ask_user"),
});

// Subtask and tournament names are opaque keys, including JavaScript property names.
function keyedSchema<T extends z.ZodType>(value: T) {
  return z.preprocess((input) =>
    input && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : null,
  z.array(z.tuple([z.string(), value])).transform((entries) => Object.fromEntries(entries)));
}

const presetSelectionSchema = z.object({
  mode: z.enum(["explicit", "default", "auto"]),
  requested: z.string().nullable(),
  preset: z.string(),
  rule: z.string(),
  reason: z.string(),
  skipped: z.array(z.object({ preset: z.string(), rule: z.string(), reason: z.string() })),
  signals: z.object({
    roles: stringList,
    write_roles: stringList,
    workflow_kind: z.string().optional(),
    tier: z.enum(["fast", "standard", "high_stakes"]).optional(),
    scope_floor: z.enum(["fast", "standard", "high_stakes"]),
    visual_review: z.boolean(),
    author_role: z.string().optional(),
    complexities: z.array(z.enum(["fast", "standard", "deep"])),
    all_subtasks_fast: z.boolean(),
    host_vendor: z.string().optional(),
  }).optional(),
});

const planSchema: z.ZodType<PersistedPlanRecord> = z.object({
  schema_version: z.literal(1),
  plan_id: z.string().regex(SAFE_PLAN_ID),
  cwd: z.string().optional(),
  context_id: z.string().optional(),
  preset: z.string().optional(),
  preset_selection: presetSelectionSchema.optional(),
  config_revision: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  expires_at: z.string().optional(),
  workflow_kind: z.enum(WORKFLOW_KINDS).optional(),
  auto_advance: z.boolean().optional(),
  auto_advance_paused: z.boolean().optional(),
  intent: z.string().optional(),
  host_vendor: z.string().optional(),
  exclude_harnesses: stringList.optional(),
  exclude_models: stringList.optional(),
  explicit_harnesses: stringList.optional(),
  explicit_models: stringList.optional(),
  waves: z.array(stringList),
  tournament_groups: keyedSchema(z.object({
    candidates: stringList,
    judge_ids: stringList,
    diversity: z.enum(["vendor", "model", "same"]),
    cost_multiplier: z.number(),
  })).optional(),
  nodes: keyedSchema(nodeSchema),
  node_order: stringList,
  integration_gates: z.object({
    version: z.literal(1),
    by_writer: keyedSchema(z.object({
      required_reviews: stringList,
      required_judges: stringList,
      tournament_group: z.string().optional(),
    })),
  }).optional(),
  integrations: z.array(z.object({
    integration_id: z.string(),
    path: z.string().optional(),
    candidate_sha: z.string().optional(),
    job_ids: stringList,
    status: z.enum(["staged", "applied", "discarded", "conflict"]),
    created_at: z.string(),
    verification: verificationSchema.optional(),
  })).optional(),
  review_rounds: keyedSchema(z.object({
    versions: stringList, holders: keyedSchema(stringList).optional(), refused: z.boolean().optional(),
  })).optional(),
  workflow_policy: z.object({
    tier: z.string(),
    repair_allowance: z.number().int().min(0),
    review_mode: z.string().optional(),
  }).optional(),
  budget_policy: budgetPolicySchema.optional(),
  budget_usage: budgetUsageSchema.optional(),
  kill_after_consecutive_failures: z.number().int().min(0).optional(),
  halt_state: haltStateSchema.optional(),
  paused_by_halt: z.boolean().optional(),
  mcp_tightening: mcpTighteningSchema.optional(),
}).refine((plan) => {
  const ids = new Set(plan.node_order);
  return ids.size === plan.node_order.length && ids.size === Object.keys(plan.nodes).length &&
    plan.node_order.every((id) => Object.hasOwn(plan.nodes, id) && plan.nodes[id].id === id);
});

function assertPlanId(planId: string): void {
  if (typeof planId !== "string" || !SAFE_PLAN_ID.test(planId)) throw new Error("Invalid plan ID.");
}

function persistedNode(item: PlanPreviewItem): PersistedPlanNode {
  const {
    id, title, task_type, mode, isolation, harness, model, effort, wave, depends_on, scope, acceptance,
    output, inputs, cwd_from, prompt, tournament_group, candidate_index, is_judge, judge_candidates, judge_permutation, requires,
    selection_source, evidence_only_inputs,
  } = item;
  // `native_subagents` is a per-subtask override the MCP layer attaches to a saved plan item; the planner itself does not know it.
  const native_subagents = (item as { native_subagents?: NativeSubagentPolicy }).native_subagents;
  return {
    id, title, task_type, mode, isolation, harness, model, effort, wave, depends_on, scope, acceptance,
    output, inputs, cwd_from, prompt, tournament_group, candidate_index, is_judge, judge_candidates, judge_permutation, requires,
    native_subagents, selection_source,
    ...(item.effort_pinned === true ? { effort_pinned: true } : {}),
    ...(item.base_effort !== undefined ? { base_effort: item.base_effort } : {}),
    ...(item.optional === true ? { optional: true } : {}),
    ...(item.peer_group !== undefined ? { peer_group: item.peer_group } : {}),
    // Only candidate nodes carry a starting angle: a judge must stay blind to how candidates were steered.
    ...(item.approach_angle !== undefined && !is_judge ? { approach_angle: item.approach_angle } : {}),
    ...(evidence_only_inputs?.length ? { evidence_only_inputs: [...evidence_only_inputs] } : {}),
    state: {},
  };
}

export function buildPersistedPlanRecord(
  plan: PlanPreviewResult,
  opts: { cwd?: string; context_id?: string; expires_at?: string } = {},
): PersistedPlanRecord {
  const {
    plan_id, preset, config_revision, created_at, workflow_kind, auto_advance, intent, host_vendor, exclude_harnesses,
    exclude_models, explicit_harnesses, explicit_models, waves, tournament_groups, workflow_policy, budget_policy,
    kill_after_consecutive_failures,
  } = plan;
  const killThreshold = kill_after_consecutive_failures !== undefined && kill_after_consecutive_failures > 0
    ? kill_after_consecutive_failures : undefined;
  const policy = workflow_policy === undefined ? undefined : {
    tier: workflow_policy.tier, repair_allowance: workflow_policy.repair_allowance,
    ...(workflow_policy.review_mode !== undefined ? { review_mode: workflow_policy.review_mode } : {}),
  };
  const nodes: Record<string, PersistedPlanNode> = Object.fromEntries(plan.items.map((item) => [item.id, persistedNode(item)]));
  const nodeOrder = plan.items.map((item) => item.id);
  return structuredClone({
    schema_version: 1 as const, plan_id, ...(preset !== undefined ? { preset } : {}), config_revision, created_at, updated_at: created_at, ...opts, workflow_kind,
    auto_advance, intent, host_vendor, exclude_harnesses, exclude_models, explicit_harnesses, explicit_models,
    waves, tournament_groups, nodes,
    node_order: nodeOrder,
    // Computed here, from the server's own expanded nodes, and never taken from a caller.
    integration_gates: deriveIntegrationGates(nodes, nodeOrder),
    ...(policy ? { workflow_policy: policy } : {}),
    ...(budget_policy ? { budget_policy } : {}),
    ...(killThreshold !== undefined ? { kill_after_consecutive_failures: killThreshold } : {}),
    ...(budget_policy || killThreshold !== undefined ? { budget_usage: emptyBudgetUsage() } : {}),
  });
}

function sanitizePlan(record: PersistedPlanRecord, extraSecrets: string[]): PersistedPlanRecord {
  const plan = planSchema.parse(record);
  const redact = (text: string) => redactSecrets(text, extraSecrets);
  if (plan.cwd !== undefined) plan.cwd = redact(plan.cwd);
  for (const node of Object.values(plan.nodes)) {
    node.title = redact(node.title);
    if (node.prompt !== undefined) node.prompt = truncateUtf8(redact(node.prompt), MAX_PROMPT_BYTES).text;
    if (node.approach_angle !== undefined) node.approach_angle = redact(node.approach_angle);
    if (node.acceptance !== undefined) node.acceptance = node.acceptance.map(redact);
    if (node.scope !== undefined) node.scope = node.scope.map(redact);
    sanitizeNodeState(node.state, redact);
    // The state a reservation keeps to restore follows a replaced attempt that finishes meanwhile: it is redacted like the node's own.
    if (node.state.reservation !== undefined) sanitizeNodeState(node.state.reservation.previous_state, redact);
  }
  for (const entry of plan.integrations ?? []) {
    if (entry.path !== undefined) entry.path = redact(entry.path);
    if (entry.verification?.summary !== undefined) entry.verification.summary = redact(entry.verification.summary);
  }
  return plan;
}

/** Redacts and bounds the free-text fields of one node state in place. */
function sanitizeNodeState(state: PlanNodeState, redact: (text: string) => string): void {
  if (state.blocked_reason !== undefined) state.blocked_reason = redact(state.blocked_reason);
  if (state.skip_reason !== undefined) state.skip_reason = truncateUtf8(redact(state.skip_reason), MAX_SKIP_REASON_BYTES).text;
  if (state.touched_paths !== undefined) state.touched_paths = state.touched_paths.slice(0, MAX_NODE_TOUCHED_PATHS).map(redact);
  if (state.shared_diff_excerpt !== undefined) {
    state.shared_diff_excerpt = truncateUtf8(redact(state.shared_diff_excerpt), MAX_SHARED_DIFF_EXCERPT_BYTES).text;
  }
}

function sameFileVersion(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function timestamp(date: string | undefined): number | undefined {
  const time = Date.parse(date ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function planTimestamp(plan: PersistedPlanRecord | undefined, fallback: number): number {
  return timestamp(plan?.updated_at) ?? timestamp(plan?.created_at) ?? fallback;
}

function compareNewest(a: PersistedPlanRecord, b: PersistedPlanRecord): number {
  return planTimestamp(b, 0) - planTimestamp(a, 0) ||
    (timestamp(b.created_at) ?? 0) - (timestamp(a.created_at) ?? 0) || a.plan_id.localeCompare(b.plan_id);
}

/**
 * The file content a plan record is stored as. Throws when it is over `MAX_PLAN_BYTES`, so an oversized plan is refused
 * up front instead of being written as a file the ledger would later refuse to read.
 */
export function validateSerializedPlanSize(record: PersistedPlanRecord): string {
  const content = JSON.stringify(record) + "\n";
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_PLAN_BYTES) {
    throw new Error(
      `Plan ledger record ${record.plan_id} is ${bytes} bytes, over the ${MAX_PLAN_BYTES}-byte storage limit; ` +
      "shorten the subtask prompts or split the plan.",
    );
  }
  return content;
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** Size of a regular file at `path`; 0 for a missing file, a symlink or anything that is not a regular file. */
async function regularFileSize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    if (missing(error)) return 0;
    throw error;
  }
}

/**
 * False only when nothing is at `path` (`ENOENT`); true for a real directory. A symlink, a regular file or anything else in its
 * place throws: a ledger directory that was replaced is never silently read as empty.
 */
async function existingRealDirectory(path: string, label: string): Promise<boolean> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`${label} must be a real directory, not a ${info.isSymbolicLink() ? "symlink" : "file"}.`);
  return true;
}

/**
 * Codes with which a filesystem refuses the fsync of an opened directory (it does not support it); the rename is then as durable as
 * that filesystem allows. Permission errors (`EACCES`, `EPERM`) are never among them on POSIX: they mean the fsync did not run.
 */
const DIRECTORY_FSYNC_UNSUPPORTED_CODES = ["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS", "EBADF"];
/** Windows cannot open (or fsync) a directory handle at all; only there are these failures a platform limitation. */
const WINDOWS_DIRECTORY_SYNC_CODES = ["EISDIR", "EPERM", "EACCES"];

/**
 * fsync of a directory, so a rename inside it survives a crash. Strict: on POSIX every failure to open the directory (including
 * `EACCES` and `EPERM`) propagates, and of the fsync itself only a filesystem's genuine "unsupported" answer is tolerated. Only on
 * Windows, which cannot open a directory for fsync, are `EISDIR`, `EPERM` and `EACCES` tolerated. Shared by the plan and lineage
 * ledgers (and the runner's recovery markers), so no caller can acknowledge a write as durable after a skipped fsync.
 */
export async function syncDirectory(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const windowsLimitation = (error: unknown) => platform === "win32" && WINDOWS_DIRECTORY_SYNC_CODES.some((code) => hasCode(error, code));
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  } catch (error) {
    if (windowsLimitation(error)) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!DIRECTORY_FSYNC_UNSUPPORTED_CODES.some((code) => hasCode(error, code)) && !windowsLimitation(error)) throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Owner record of a ledger lock file. `host_id`, `thread_id` and `process_origin` are absent in locks of older versions. */
export interface PlanLockOwner { pid?: number; token?: string; host_id?: string; thread_id?: number; process_origin?: number }

/** What a lock file is, read without following links: its identity, age, and owner (undefined when unreadable). */
interface PlanLockSnapshot { dev: number; ino: number; mtimeMs: number; owner?: PlanLockOwner }

/** This process's start time; with the PID and thread it tells a live writer from an earlier process that had the same PID. */
const PROCESS_ORIGIN = performance.timeOrigin;

function lockOwnerRecord(token: string): string {
  return JSON.stringify({
    pid: process.pid, token, host_id: currentHostId(), thread_id: threadId, process_origin: PROCESS_ORIGIN, created_at: Date.now(),
  });
}

function parseLockOwner(text: string): PlanLockOwner | undefined {
  try {
    const parsed = JSON.parse(text.trim()) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    const { pid, token, host_id: hostId, thread_id: thread, process_origin: origin } = parsed;
    return {
      ...(typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
      ...(typeof token === "string" ? { token } : {}),
      ...(typeof hostId === "string" && hostId !== "" ? { host_id: hostId } : {}),
      ...(typeof thread === "number" && Number.isInteger(thread) && thread >= 0 ? { thread_id: thread } : {}),
      ...(typeof origin === "number" && Number.isFinite(origin) ? { process_origin: origin } : {}),
    };
  } catch {
    return undefined; // Empty or partial content: the owner is unknown.
  }
}

/**
 * Reads a lock file without following a link (`O_NOFOLLOW`), only as a regular file of at most `MAX_LOCK_OWNER_BYTES`, so a
 * substituted symlink, FIFO or huge file can neither redirect nor stall owner inspection: such a lock has no readable owner.
 * Undefined when nothing is at `path`; anything else unexpected is reported as an owner-less lock that is never stale yet.
 */
async function readPlanLock(path: string): Promise<PlanLockSnapshot | undefined> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (missing(error)) return undefined;
    return { dev: -1, ino: -1, mtimeMs: Date.now() };
  }
  const snapshot: PlanLockSnapshot = { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs };
  if (!info.isFile() || info.size > MAX_LOCK_OWNER_BYTES) return snapshot;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, SAFE_READ_FLAGS);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > MAX_LOCK_OWNER_BYTES) return snapshot;
    const bytes = Buffer.alloc(Math.min(opened.size, MAX_LOCK_OWNER_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const owner = parseLockOwner(bytes.subarray(0, bytesRead).toString("utf8"));
    return { ...snapshot, ...(owner ? { owner } : {}) };
  } catch (error) {
    if (missing(error)) return undefined;
    return snapshot;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** True only when the owner is proven gone: it ran on this host and its PID is gone, or it was an earlier process with our PID. */
export function lockOwnerIsDead(owner: PlanLockOwner & { pid: number }): boolean {
  // Another host's PID proves nothing here; a lock without a host was written by an older version on this host.
  if (owner.host_id !== undefined && owner.host_id !== currentHostId()) return false;
  if (owner.pid === process.pid) {
    // Same PID: dead only when the record proves an earlier process (same thread ID, another start time).
    return owner.thread_id === threadId && owner.process_origin !== undefined && owner.process_origin !== PROCESS_ORIGIN;
  }
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}

/**
 * The identity of a lock that is proven stale, or undefined. A lock naming its owner is stale only when that owner is proven
 * dead (see `lockOwnerIsDead`); its age is never consulted, so a live but paused owner keeps its lock however long it holds
 * it. Only a lock without a readable owner (left empty by a crash, or not a ledger lock at all) falls back to its age.
 */
/**
 * One exact instance of a lock file: its identity (`dev`, `ino`) plus its content version (`mtimeMs`) and owner token, so a file
 * that reuses a deleted lock's inode is never mistaken for it.
 */
export interface PlanLockInstance { dev: number; ino: number; mtimeMs: number; token?: string }

function staleLockIdentity(snapshot: PlanLockSnapshot | undefined): PlanLockInstance | undefined {
  if (!snapshot || snapshot.dev < 0) return undefined;
  const identity: PlanLockInstance = {
    dev: snapshot.dev, ino: snapshot.ino, mtimeMs: snapshot.mtimeMs, ...(snapshot.owner?.token !== undefined ? { token: snapshot.owner.token } : {}),
  };
  const owner = snapshot.owner;
  if (owner?.pid === undefined) return Date.now() - snapshot.mtimeMs > UNKNOWN_OWNER_LOCK_STALE_MS ? identity : undefined;
  return lockOwnerIsDead(owner as PlanLockOwner & { pid: number }) ? identity : undefined;
}

function sameIdentity(snapshot: PlanLockSnapshot | undefined, identity: { dev: number; ino: number }): boolean {
  return snapshot !== undefined && snapshot.dev === identity.dev && snapshot.ino === identity.ino;
}

function sameInstance(snapshot: PlanLockSnapshot | undefined, instance: PlanLockInstance): boolean {
  return sameIdentity(snapshot, instance) && snapshot!.mtimeMs === instance.mtimeMs && snapshot!.owner?.token === instance.token;
}

/** Reclaim guards one stale lock instance may need: each crashed reclaimer leaves one behind; past them nobody reclaims it. */
const MAX_RECLAIM_GUARD_GENERATIONS = 16;
const RECLAIM_GUARD_KEY_CHARS = 24;

/**
 * Guard file `<lock>.reclaim.<instance key>.<generation>` of one stale lock instance. Its name is unique to that instance (never
 * reused by a later lock), so a guard is only ever created exclusively and deleted by its own holder, or once its instance is
 * gone: no guard name a live contender may hold is ever unlinked by somebody else.
 */
export function reclaimGuardPath(lockPath: string, instance: PlanLockInstance, generation: number): string {
  const key = createHash("sha256").update(JSON.stringify([instance.dev, instance.ino, instance.mtimeMs, instance.token ?? ""]))
    .digest("hex").slice(0, RECLAIM_GUARD_KEY_CHARS);
  return `${lockPath}${RECLAIM_GUARD_SUFFIX}.${key}.${generation}`;
}

/**
 * Deletes the stale lock `instance` at `path`, ownership-safely for any number of contenders. Only the holder of a reclaim guard
 * of that exact instance may delete it. Guards are tried in generation order: one held by a live (or not yet readable) owner
 * means a reclaim is in progress, so this contender backs off; one whose owner is proven dead (a crashed reclaimer) is passed
 * over, never deleted while a reclaim may still need it, so there is no check-then-unlink race on a guard. The holder deletes
 * the lock only while it is still the exact instance judged stale and still judged stale; while it exists nobody can create a
 * new lock in its place. Once that instance is gone, the holder also clears the dead guards before its own. Returns true when
 * the stale lock is gone.
 *
 * A guard is published atomically with its owner record inside (`publishReclaimGuard`), so a paused contender's guard is never an
 * empty file another contender could judge stale. Right before the unlink, the holder re-verifies that its guard is still the
 * exact `(dev, ino)` it published with its token, and the lock still the exact `(dev, ino)` and instance it judged stale; if either
 * changed (a contender took over, a newer lock replaced the stale one) it backs off without unlinking anything.
 */
export async function reclaimStalePlanLock(
  path: string, instance: PlanLockInstance, hooks: ReclaimTestHooks = {},
): Promise<boolean> {
  const token = randomUUID();
  let guard: { dev: number; ino: number } | undefined;
  let guardPath = "";
  let generation = 0;
  for (; generation < MAX_RECLAIM_GUARD_GENERATIONS; generation++) {
    guardPath = reclaimGuardPath(path, instance, generation);
    guard = await publishReclaimGuard(guardPath, token);
    if (guard !== undefined) break;
    if (staleLockIdentity(await readPlanLock(guardPath)) === undefined) return false;
  }
  if (guard === undefined) return false;
  let instanceGone = false;
  try {
    const current = await readPlanLock(path);
    if (current === undefined || !sameInstance(current, instance)) {
      instanceGone = true;
      return current === undefined;
    }
    if (staleLockIdentity(current) === undefined) return false;
    const staleLock = { dev: current.dev, ino: current.ino };
    await hooks.beforeUnlink?.();
    // Immediately before the unlink: our guard is still the exact file we published (a contender that judged it stale and took
    // over would hold another one), and the lock is still the exact file judged stale (never a newer lock in its place).
    const guardNow = await readPlanLock(guardPath);
    if (!sameIdentity(guardNow, guard) || guardNow?.owner?.token !== token) return false;
    const lockNow = await readPlanLock(path);
    if (lockNow === undefined) {
      instanceGone = true;
      return true;
    }
    if (!sameIdentity(lockNow, staleLock) || !sameInstance(lockNow, instance)) {
      instanceGone = true;
      return false;
    }
    await unlink(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    instanceGone = true;
    return true;
  } finally {
    await releaseReclaimGuard(guardPath, guard, token);
    if (instanceGone) {
      for (let earlier = 0; earlier < generation; earlier++) await unlink(reclaimGuardPath(path, instance, earlier)).catch(() => undefined);
    }
  }
}

/** Test seam of `reclaimStalePlanLock`: runs after the lock was judged stale, right before the guard and lock are re-verified. */
export interface ReclaimTestHooks { beforeUnlink?: () => Promise<void> }

/** `link` failures meaning the filesystem cannot hard-link here, so a guard cannot be published atomically. */
const LINK_UNSUPPORTED_CODES = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"];

/**
 * Publishes a reclaim guard atomically with its complete owner record already inside: the record is written and fsynced to a
 * private temporary file, which is then hard-linked into place (`link` fails with `EEXIST` when the guard exists), so no contender
 * ever sees an empty guard. Returns the guard's `(dev, ino)`, or undefined when the guard already exists.
 *
 * M28: where hard links are unsupported the takeover fails closed with an explicit error: a guard is never created in place, since
 * an exclusive create is visible as an empty file before its owner record is written, and a paused contender's empty guard would
 * read as stale to every other contender.
 */
async function publishReclaimGuard(guardPath: string, token: string): Promise<{ dev: number; ino: number } | undefined> {
  const tempPath = `${guardPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const temp = await open(tempPath, "wx", 0o600);
    let identity: { dev: number; ino: number };
    try {
      await temp.writeFile(lockOwnerRecord(token));
      await temp.sync();
      const info = await temp.stat();
      identity = { dev: info.dev, ino: info.ino };
    } finally {
      await temp.close();
    }
    try {
      await link(tempPath, guardPath);
      return identity;
    } catch (error) {
      if (hasCode(error, "EEXIST")) return undefined;
      const code = LINK_UNSUPPORTED_CODES.find((candidate) => hasCode(error, candidate));
      if (code === undefined) throw error;
      throw Object.assign(new Error(
        `Cannot reclaim the stale lock behind ${guardPath}: this filesystem refused a hard link (${code}), so its reclaim guard ` +
        "cannot be published atomically; refusing the takeover. Remove the stale lock by hand once its owner is confirmed gone.",
        { cause: error },
      ), { code: "RECLAIM_UNSUPPORTED" });
    }
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

/** Deletes the reclaim guard only while it is still the exact file we published, holding our token. */
async function releaseReclaimGuard(guardPath: string, guard: { dev: number; ino: number }, token: string): Promise<void> {
  const onDisk = await readPlanLock(guardPath).catch(() => undefined);
  if (sameIdentity(onDisk, guard) && onDisk?.owner?.token === token) await unlink(guardPath).catch(() => undefined);
}

/** The file a holder published at a lock path: with the holder's token, what proves the lock is still its own. */
interface PublishedLockFile { dev: number; ino: number }

/** Test seam of `withLedgerFileLock`: runs once the lock file was published, right before the holder verifies it still owns it. */
export interface LockPublicationTestHooks { afterPublish?: () => Promise<void> }

/** Whether the file at `path` is still the exact one this holder published, holding its token. */
async function holdsPublishedLock(path: string, published: PublishedLockFile, token: string): Promise<boolean> {
  const onDisk = await readPlanLock(path);
  return sameIdentity(onDisk, published) && onDisk?.owner?.token === token;
}

/**
 * Fallback publication for a filesystem without hard links: an exclusive create, then the owner record. The lock is owner-less
 * between the two, which is safe only because such a filesystem cannot reclaim a lock at all (`publishReclaimGuard` fails closed
 * there), and because the holder verifies the file is still its own before it enters. Returns undefined when the lock exists.
 */
async function createPlanLockInPlace(path: string, token: string): Promise<PublishedLockFile | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if (hasCode(error, "EEXIST")) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    const created = { dev: info.dev, ino: info.ino };
    try {
      await handle.writeFile(lockOwnerRecord(token));
    } catch (writeError) {
      // Only the file created here is removed: never a lock that replaced it meanwhile.
      if (sameIdentity(await readPlanLock(path), created)) await unlink(path).catch(() => undefined);
      throw writeError;
    }
    return created;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Publishes the lock file atomically with its complete owner record already inside: the record is written to a private temporary
 * file, which is then hard-linked into place (`link` fails with `EEXIST` while the lock exists). No contender ever sees an
 * owner-less lock it could judge stale by age while its holder is merely paused between the create and the write. The record is
 * not fsynced: a lock means nothing after the host restarts, and an empty one left by a power loss is reclaimed by age. Returns
 * the published file's identity, or undefined when the lock exists.
 */
async function publishPlanLock(path: string, token: string): Promise<PublishedLockFile | undefined> {
  const tempPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const temp = await open(tempPath, "wx", 0o600);
    let published: PublishedLockFile;
    try {
      await temp.writeFile(lockOwnerRecord(token));
      const info = await temp.stat();
      published = { dev: info.dev, ino: info.ino };
    } finally {
      await temp.close();
    }
    try {
      await link(tempPath, path);
      return published;
    } catch (error) {
      if (hasCode(error, "EEXIST")) return undefined;
      if (!LINK_UNSUPPORTED_CODES.some((code) => hasCode(error, code))) throw error;
    }
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
  return createPlanLockInPlace(path, token);
}

/** Deletes the lock only while it still is the file this holder published, holding its token: never a lock another process took over. */
async function releasePlanLock(path: string, published: PublishedLockFile, token: string): Promise<void> {
  try {
    if (await holdsPublishedLock(path, published, token)) await unlink(path).catch(() => undefined);
  } catch {
    // The lock is already gone or was replaced; nothing of ours is left to delete.
  }
}

/**
 * Publishes the lock file (see `publishPlanLock`), reclaiming stale locks and backing off (with jitter) until `deadline`. The
 * lock is held only once the published file is verified to still be this holder's: a holder whose lock was taken over before it
 * entered never enters (and never deletes the replacement); it contends again. On timeout it throws
 * `Timed out waiting for the <lockDescription>.`.
 */
async function acquirePlanLock(
  path: string, token: string, deadline: number, lockDescription: string, hooks: LockPublicationTestHooks,
): Promise<PublishedLockFile> {
  let delay = LOCK_BACKOFF_MIN_MS;
  for (;;) {
    const published = await publishPlanLock(path, token);
    if (published !== undefined) {
      await hooks.afterPublish?.();
      if (await holdsPublishedLock(path, published, token)) return published;
    } else {
      const stale = staleLockIdentity(await readPlanLock(path));
      if (stale && await reclaimStalePlanLock(path, stale)) continue;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for the ${lockDescription}.`);
    await sleep(Math.min(remaining, delay * (0.5 + Math.random() / 2)));
    delay = Math.min(LOCK_BACKOFF_MAX_MS, delay * 2);
  }
}

/**
 * Runs `action` while holding the interprocess lock file `lockPath` (published atomically with the owner PID and token inside,
 * ownership verified before `action` runs and again before the lock is deleted, stale-lock reclaim, jittered backoff). The
 * caller creates the lock directory and queues in-process writers itself. On timeout after `waitMs` it throws
 * `Timed out waiting for the <lockDescription>.`.
 */
export async function withLedgerFileLock<T>(
  lockPath: string, waitMs: number, lockDescription: string, action: () => Promise<T>, hooks: LockPublicationTestHooks = {},
): Promise<T> {
  const token = randomUUID();
  const published = await acquirePlanLock(lockPath, token, performance.now() + waitMs, lockDescription, hooks);
  try {
    return await action();
  } finally {
    await releasePlanLock(lockPath, published, token);
  }
}

/** Suffix of the interprocess lock that serializes every read-modify-append and delete of one plan's event journal. */
const EVENTS_LOCK_SUFFIX = ".events" + LOCK_SUFFIX;

/**
 * Runs `action` while holding `<plansDir>/.locks/<planId>.events.lock`, the interprocess lock of one plan's event journal, so two
 * server processes can never race on its sequence numbers, byte cap or truncation sentinel (nor on its deletion). The plan ledger's
 * own lock is a different file: taking both is allowed, always the plan lock first.
 */
export async function withPlanEventsLock<T>(plansDir: string, planId: string, waitMs: number, action: () => Promise<T>): Promise<T> {
  assertPlanId(planId);
  const dir = resolve(plansDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await isRealDirectory(dir))) throw new Error("Plan ledger directory must be a real directory.");
  const locksDir = join(dir, LOCKS_DIR_NAME);
  await mkdir(locksDir, { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error;
  });
  if (!(await isRealDirectory(locksDir))) throw new Error("Plan ledger lock directory must be a real directory.");
  return withLedgerFileLock(join(locksDir, planId + EVENTS_LOCK_SUFFIX), waitMs, `plan event log lock of plan ${planId}`, action);
}

/** Error codes that only say the provider throttled the call: they never count toward the consecutive-failure breaker. */
export const THROTTLE_ERROR_CODES = new Set<string>(["RATE_LIMITED", "PROVIDER_OVERLOADED", "QUOTA_EXCEEDED"]);
/** Directory under the plans directory that holds one `<plan_id>.jsonl` event log per plan. */
export const PLAN_EVENTS_DIR_NAME = "events";
const PLAN_EVENTS_SUFFIX = ".jsonl";
/** Newest admitted and counted job IDs kept for idempotency; bounds the plan file. */
const MAX_BUDGET_JOB_IDS = 2_000;
/** Newest failing job IDs kept for the halt report. */
const MAX_RECENT_FAILURE_JOB_IDS = 20;
const TERMINAL_STATUSES = new Set<JobStatus>(["completed", "failed", "timed_out", "cancelled"]);

export function emptyBudgetUsage(): LedgerBudgetUsage {
  return {
    admitted_jobs: 0, admitted_job_ids: [], counted_job_ids: [], output_tokens: 0, cost_usd: 0, jobs_with_cost: 0,
    jobs_without_cost: 0, consecutive_failures: 0, recent_failure_job_ids: [],
  };
}

/** Aggregate ceilings: a sum that would pass them is clamped, so counters stay finite and exactly representable. */
export const MAX_AGGREGATE_COST_USD = 1e9;
export const MAX_AGGREGATE_OUTPUT_TOKENS = 1e12;
const MICRO_USD_PER_USD = 1_000_000;
/** Newest `client_request_id` mappings kept for cross-process idempotency. */
const MAX_BUDGET_REQUEST_IDS = 256;
/** Request IDs longer than this are stored as their SHA-256 digest. */
const MAX_REQUEST_KEY_LENGTH = 128;

/** Whole microdollars of `usd` (non-finite and negative amounts count as 0, huge ones are clamped to the aggregate ceiling). */
export function toMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(Math.min(usd, MAX_AGGREGATE_COST_USD) * MICRO_USD_PER_USD);
}

export function fromMicroUsd(micro: number): number {
  return micro / MICRO_USD_PER_USD;
}

/** `current + add` in exact integer microdollars, clamped to `MAX_AGGREGATE_COST_USD`: ten times 0.1 is exactly 1. */
function addCostUsd(current: number, add: number): number {
  const sumMicro = toMicroUsd(current) + toMicroUsd(add);
  return fromMicroUsd(Math.min(sumMicro, toMicroUsd(MAX_AGGREGATE_COST_USD)));
}

function addOutputTokens(current: number, add: number): number {
  const sum = current + add;
  return Number.isFinite(sum) ? Math.min(sum, MAX_AGGREGATE_OUTPUT_TOKENS) : MAX_AGGREGATE_OUTPUT_TOKENS;
}

function requestKey(clientRequestId: string): string {
  return clientRequestId.length <= MAX_REQUEST_KEY_LENGTH
    ? clientRequestId : `sha256:${createHash("sha256").update(clientRequestId).digest("hex")}`;
}

/** Own-property read of a keyed record (job and request IDs are opaque keys, `__proto__` included). */
function ownValue(record: Record<string, string> | undefined, key: string): string | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The job and fingerprint of an admitted request entry, whether stored as a legacy bare job ID or as an `AdmittedRequest`. */
function admittedRequestOf(entry: string | AdmittedRequest | undefined): AdmittedRequest | undefined {
  if (entry === undefined) return undefined;
  return typeof entry === "string" ? { job_id: entry } : entry;
}

/**
 * Halts `plan`: pauses auto-advance and records whether the halt caused that pause. A plan that was already paused (manually) keeps
 * `paused_by_halt: false`, so lifting the halt later never clears a pause the user set.
 */
function haltPlan(plan: PersistedPlanRecord, halt: PlanHaltState): void {
  plan.paused_by_halt = plan.auto_advance_paused !== true;
  plan.auto_advance_paused = true;
  plan.halt_state = halt;
}

function isActiveLimit(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function activeBudgetLimits(policy: PlanBudgetPolicy): PlanBudgetStatus["limits"] {
  return {
    ...(isActiveLimit(policy.max_jobs) ? { max_jobs: policy.max_jobs } : {}),
    ...(isActiveLimit(policy.max_wall_clock_sec) ? { max_wall_clock_sec: policy.max_wall_clock_sec } : {}),
    ...(isActiveLimit(policy.max_output_tokens) ? { max_output_tokens: policy.max_output_tokens } : {}),
    ...(isActiveLimit(policy.max_cost_usd) ? { max_cost_usd: policy.max_cost_usd } : {}),
  };
}

function costCoverageOf(withCost: number, withoutCost: number): CostCoverage {
  if (withCost + withoutCost === 0 || withoutCost === 0) return "complete";
  return withCost === 0 ? "none" : "partial";
}

/**
 * Where a plan stands against its budget, or undefined when it has none (no policy or no active limit). The state follows the
 * highest used/limit ratio across the active limits: `exhausted` from 1, `wind_down` from the policy's ratio. Wall clock runs
 * from the first admitted job. `cost_coverage` says how much of the spend the CLIs reported: cost is best effort.
 * `token_coverage` says the same for `usage.output_tokens`.
 */
export function evaluatePlanBudget(
  plan: Pick<PersistedPlanRecord, "budget_policy" | "budget_usage">, nowMs: number = Date.now(),
): PlanBudgetStatus | undefined {
  const policy = plan.budget_policy;
  if (!policy) return undefined;
  const limits = activeBudgetLimits(policy);
  if (Object.keys(limits).length === 0) return undefined;
  const usage = plan.budget_usage;
  const firstAdmittedMs = usage?.first_admitted_at ? Date.parse(usage.first_admitted_at) : Number.NaN;
  const used = {
    jobs: usage?.admitted_jobs ?? 0,
    wall_clock_sec: Number.isFinite(firstAdmittedMs) ? Math.max(0, (nowMs - firstAdmittedMs) / 1000) : 0,
    output_tokens: usage?.output_tokens ?? 0,
    cost_usd: fromMicroUsd(toMicroUsd(usage?.cost_usd ?? 0)),
  };
  const checks: Array<[PlanBudgetMetric, number | undefined]> = [
    ["jobs", limits.max_jobs], ["wall_clock_sec", limits.max_wall_clock_sec],
    ["output_tokens", limits.max_output_tokens], ["cost_usd", limits.max_cost_usd],
  ];
  let maxRatio = 0;
  let triggeringMetric: PlanBudgetMetric | undefined;
  for (const [metric, limit] of checks) {
    if (limit === undefined) continue;
    // Cost is compared as whole microdollars, so a sum of exact cents never lands a hair below its cap.
    const ratio = metric === "cost_usd"
      ? toMicroUsd(used.cost_usd) / Math.max(1, toMicroUsd(limit))
      : used[metric] / limit;
    if (ratio > maxRatio) {
      maxRatio = ratio;
      triggeringMetric = metric;
    }
  }
  const state: PlanBudgetState = maxRatio >= 1 ? "exhausted" : maxRatio >= policy.wind_down_ratio ? "wind_down" : "ok";
  const jobsWithCost = usage?.jobs_with_cost ?? 0;
  const jobsWithoutCost = usage?.jobs_without_cost ?? 0;
  const jobsWithTokens = usage?.jobs_with_output_tokens ?? 0;
  const jobsWithoutTokens = usage?.jobs_without_output_tokens ?? 0;
  return {
    state, limits, wind_down_ratio: policy.wind_down_ratio, used, max_ratio: maxRatio,
    ...(triggeringMetric !== undefined ? { triggering_metric: triggeringMetric } : {}),
    cost_coverage: costCoverageOf(jobsWithCost, jobsWithoutCost),
    jobs_with_cost: jobsWithCost, jobs_without_cost: jobsWithoutCost,
    token_coverage: costCoverageOf(jobsWithTokens, jobsWithoutTokens),
    jobs_with_output_tokens: jobsWithTokens, jobs_without_output_tokens: jobsWithoutTokens,
  };
}

function budgetExhaustedHalt(budget: PlanBudgetStatus, nowMs: number): PlanHaltState {
  const metric = budget.triggering_metric;
  const detail = metric === undefined ? "a limit was reached" : `${metric} used ${budget.used[metric]} of ${budget.limits[BUDGET_LIMIT_KEYS[metric]]}`;
  return {
    reason: "budget_exhausted",
    message: `Plan budget exhausted (${detail}); no new work is started until the user decides how to continue.`,
    ...(metric !== undefined ? { triggering_metric: metric } : {}),
    halted_at: new Date(nowMs).toISOString(), next_step: "ask_user",
  };
}

const BUDGET_LIMIT_KEYS = {
  jobs: "max_jobs", wall_clock_sec: "max_wall_clock_sec", output_tokens: "max_output_tokens", cost_usd: "max_cost_usd",
} as const satisfies Record<PlanBudgetMetric, keyof PlanBudgetStatus["limits"]>;

function appendBounded(list: string[], value: string, max: number): string[] {
  const next = [...list, value];
  return next.length > max ? next.slice(next.length - max) : next;
}

/**
 * Keeps the per-job admission records exactly as bounded as `admitted_job_ids`, and the request-ID map to the newest
 * `MAX_BUDGET_REQUEST_IDS` admissions (a request ID lives and dies with the job it admitted, so no insertion order is needed).
 */
function boundAdmissionBookkeeping(usage: LedgerBudgetUsage): void {
  const admitted = new Set(usage.admitted_job_ids);
  if (usage.admitted_timestamps !== undefined) {
    for (const key of Object.keys(usage.admitted_timestamps)) if (!admitted.has(key)) delete usage.admitted_timestamps[key];
  }
  if (usage.admission_owners !== undefined) {
    for (const key of Object.keys(usage.admission_owners)) if (!admitted.has(key)) delete usage.admission_owners[key];
  }
  if (usage.admitted_request_ids !== undefined) {
    const recent = new Set(usage.admitted_job_ids.slice(-MAX_BUDGET_REQUEST_IDS));
    for (const key of Object.keys(usage.admitted_request_ids)) {
      const jobId = admittedRequestOf(usage.admitted_request_ids[key])?.job_id;
      if (jobId === undefined || !recent.has(jobId)) delete usage.admitted_request_ids[key];
    }
  }
}

/**
 * Takes the admission of `jobId` out of the plan's budget bookkeeping, in the caller's locked write: its count, its admission
 * time and every `client_request_id` it was admitted under. The wall clock moves to the earliest admission that still stands,
 * and a `budget_exhausted` halt that only this admission caused (the jobs limit it filled) is lifted. Auto-advance is un-paused
 * only when that halt itself caused the pause (`paused_by_halt`): a pause the user set independently stays. Returns undefined
 * (nothing changed) when the job holds no admission.
 */
function releaseBudgetAdmission(plan: PersistedPlanRecord, jobId: string): PlanAdmissionRollbackResult | undefined {
  const usage = plan.budget_usage;
  if (!usage || !usage.admitted_job_ids.includes(jobId)) return undefined;
  const timestamps = usage.admitted_timestamps;
  const admittedAt = ownValue(timestamps, jobId);
  const startedClock = usage.first_admitted_job_id === jobId ||
    (usage.first_admitted_job_id === undefined && admittedAt !== undefined && admittedAt === usage.first_admitted_at);
  usage.admitted_job_ids = usage.admitted_job_ids.filter((id) => id !== jobId);
  usage.admitted_jobs = Math.max(0, usage.admitted_jobs - 1);
  if (timestamps !== undefined) delete timestamps[jobId];
  if (usage.admission_owners !== undefined) delete usage.admission_owners[jobId];
  const requestIds = usage.admitted_request_ids;
  if (requestIds !== undefined) {
    for (const key of Object.keys(requestIds)) if (admittedRequestOf(requestIds[key])?.job_id === jobId) delete requestIds[key];
  }
  if (usage.admitted_jobs === 0) {
    delete usage.first_admitted_at;
    delete usage.first_admitted_job_id;
  } else if (startedClock) {
    // The wall clock starts at the first admission that still stands.
    let earliest: { id: string; at: string; time: number } | undefined;
    for (const id of usage.admitted_job_ids) {
      const at = ownValue(timestamps, id);
      const time = timestamp(at);
      if (at !== undefined && time !== undefined && (earliest === undefined || time < earliest.time)) earliest = { id, at, time };
    }
    if (earliest) {
      usage.first_admitted_at = earliest.at;
      usage.first_admitted_job_id = earliest.id;
    } else {
      // Legacy bookkeeping without per-job times: the recorded start stays the best remaining evidence.
      delete usage.first_admitted_job_id;
    }
  }
  const halt = plan.halt_state;
  const maxJobs = plan.budget_policy?.max_jobs;
  const clearedHalt = halt?.reason === "budget_exhausted" && halt.triggering_metric === "jobs" && maxJobs !== undefined &&
    usage.admitted_jobs < maxJobs && evaluatePlanBudget(plan)?.state !== "exhausted";
  let restoredAutoAdvance = false;
  if (clearedHalt) {
    delete plan.halt_state;
    // Only a pause the halt itself caused is lifted; a manual pause (or a legacy plan without the marker) stays.
    if (plan.paused_by_halt === true) {
      plan.auto_advance_paused = false;
      restoredAutoAdvance = true;
    }
    delete plan.paused_by_halt;
  }
  return { cleared_halt: clearedHalt, restored_auto_advance: restoredAutoAdvance };
}

/** What `reserveNodeReroute` needs to spend one reroute of a node. */
export interface NodeRerouteOptions {
  /** The job the reroute is admitted as; the node is marked queued on it. */
  jobId: string;
  /** `defaults.max_node_reroutes`; 0 refuses every reroute. */
  maxReroutes: number;
  /** The failed attempt being rerouted, as the caller judged it; `undefined` for a node that never started an attempt. */
  expectedLatestJobId?: string;
  /** The route that failed; remembered in the node's `failed_routes`. */
  failedRoute?: FailedRoute;
  /**
   * The route the rerouted attempt runs on. It replaces the node's saved route in the same write, for a caller reroute and an
   * auto_advance reroute alike, so the plan always says where each node really runs (a tournament judges its diversity on it).
   */
  route?: { harness: string; model: string; effort: string };
  /** The caller's idempotency key and the fingerprint of its payload (caller reroutes only). */
  clientRequestId?: string;
  requestFingerprint?: string;
  /** The MCP tightening the rerouted attempt runs under, persisted with the reservation. */
  mcp?: NodeMcpRecord;
  /** Who reserves; defaults to this process. */
  owner?: NodeReservationOwner;
}

/** The MCP tightening an attempt is admitted under, written in the same locked write that marks its node queued. */
export interface NodeMcpRecord {
  /** Stored on the node as its latest attempt's tightening; an empty object records "no restriction". */
  node: PersistedMcpTightening;
  /** Folds the attempt's tightening into the plan's own (tightest wins); it must never return a wider value than it was given. */
  foldIntoPlan?: (current: PersistedMcpTightening | undefined) => PersistedMcpTightening | undefined;
}

/** What `releaseNodeReroute` restores: the node's state and saved route from before the reservation. */
export interface NodeRerouteSnapshot {
  state: PlanNodeState;
  route: Pick<PersistedPlanNode, "harness" | "model" | "effort" | "selection_source">;
}

/** What `reserveNodeAdmission` needs to mark a node queued on an ordinary (not rerouted) attempt. */
export interface NodeAdmissionOptions {
  jobId: string;
  /** Refusal reroutes this process already counted for the subtask; the larger of it and the stored count is kept. */
  refusalReroutes?: number;
  mcp?: NodeMcpRecord;
  /** Who reserves; defaults to this process. */
  owner?: NodeReservationOwner;
  /**
   * An explicit `fresh: true` start may run beside the attempt that is already RUNNING on the node (it is the caller's deliberate
   * parallel run); it still never replaces an attempt that is only queued or being admitted, whose reservation it would overwrite.
   */
  supersedeRunning?: boolean;
}

/**
 * Outcome of `reserveNodeAdmission`: the node is queued on the job, or the plan does not track it, or it is skipped, or another
 * job's reservation still holds it (`active`).
 */
export type NodeAdmissionReservation =
  | { ok: true; snapshot: PlanNodeState; plan_mcp_tightening?: PersistedMcpTightening; integration_gated: boolean }
  | { ok: false; reason: "plan_missing" | "unknown_node" }
  | { ok: false; reason: "skipped"; state: PlanNodeState }
  | { ok: false; reason: "active"; job_id: string };

/** A queued reservation whose owning process is provably gone; see `deadNodeReservations`. */
export interface DeadNodeReservation {
  subtask_id: string;
  job_id: string;
  kind: NodeReservation["kind"];
}

/** Outcome of `rollbackDeadNodeReservation`; the halt fields say what giving the dead job's budget admission back lifted. */
export interface DeadReservationRollbackResult extends PlanAdmissionRollbackResult {
  /** The node went back to its state from before the dead reservation. */
  rolled_back: boolean;
  /** The dead job had a place in the plan budget (and maybe a `client_request_id`), given back in the same write. */
  admission_released: boolean;
}

/** Outcome of `reserveNodeReroute`: the spent slot, or why nothing was spent. */
export type NodeRerouteReservation =
  | {
    ok: true; reroutes_used: number; max_reroutes: number; snapshot: NodeRerouteSnapshot; plan_mcp_tightening?: PersistedMcpTightening;
    /** Whether an integration gate of the plan binds the node's result (see `JobRecord.integration_gated`). */
    integration_gated: boolean;
  }
  | { ok: false; reason: "plan_missing" | "unknown_node" | "skipped" | "completed" | "active" | "state_changed" }
  /** The new route would put two candidates of the node's tournament on one model (see `tournamentModelClash`). */
  | { ok: false; reason: "tournament_diversity" }
  | { ok: false; reason: "limit"; reroutes_used: number }
  /** The `client_request_id` was already admitted as `job_id`: with the same payload (`replay`) or a different one. */
  | { ok: false; reason: "replay" | "idempotency_conflict"; job_id: string };

/** Why a node may not be skipped whatever its state: only an optional readonly leaf outside every integration gate may. */
export type SkipIneligibility = "not_optional" | "write_node" | "judge" | "tournament_participant" | "has_dependents" | "required_gate";

/** Outcome of `skipNode`. */
export type NodeSkipResult =
  | { ok: true; already_skipped: boolean; skip_reason: string; skipped_at: string }
  | { ok: false; reason: "plan_missing" | "unknown_node" | "completed" | SkipIneligibility }
  | { ok: false; reason: "active"; job_id?: string };

/**
 * Whether a caller reroute's `client_request_id` was already admitted on this node: as the same request (`replay`) or with a
 * different payload (`idempotency_conflict`). A missing fingerprint on either side counts as the same request.
 */
export function nodeRerouteReplay(
  state: PlanNodeState, clientRequestId: string | undefined, fingerprint: string | undefined,
): { kind: "replay" | "idempotency_conflict"; job_id: string } | undefined {
  const requests = state.reroute_requests;
  if (clientRequestId === undefined || requests === undefined || !Object.hasOwn(requests, clientRequestId)) return undefined;
  const admitted = requests[clientRequestId];
  const samePayload = admitted.fingerprint === undefined || fingerprint === undefined || admitted.fingerprint === fingerprint;
  return { kind: samePayload ? "replay" : "idempotency_conflict", job_id: admitted.job_id };
}

/**
 * Whether integrating the result of `subtaskId` is bound to a gate of the plan: a required review or judge, or a tournament the
 * node takes part in. Judged like the integration itself does (the manifest, else derived as for a write node).
 */
function nodeIntegrationGated(plan: PersistedPlanRecord, subtaskId: string): boolean {
  const node = plan.nodes[subtaskId];
  const manifest = effectiveIntegrationGates(plan);
  const gates = Object.hasOwn(manifest.by_writer, subtaskId) ? manifest.by_writer[subtaskId]
    : deriveIntegrationGates({ ...plan.nodes, [subtaskId]: { ...node, mode: "write" } }, plan.node_order).by_writer[subtaskId];
  return (gates?.required_reviews.length ?? 0) > 0 || (gates?.required_judges.length ?? 0) > 0 || gates?.tournament_group !== undefined ||
    node.tournament_group !== undefined || node.candidate_index !== undefined;
}

/** This process as a durable owner (of a node reservation or a checkout writer lease): the same identity a plan lock records. */
export function currentReservationOwner(): NodeReservationOwner {
  return { pid: process.pid, host_id: currentHostId(), thread_id: threadId, process_origin: PROCESS_ORIGIN };
}

/**
 * What a reservation keeps to restore: the node's state without a reservation of its own. The owner of an attempt that is still
 * running stays with it (a stale marker of any other state is dropped), so a restored running attempt holds the node exactly as
 * it did before the reservation replaced it.
 */
function reservedPreviousState(state: PlanNodeState): PlanNodeState {
  const { reservation: _reservation, active_attempt: active, ...settled } = state;
  return state.status === "running" && active !== undefined && active.job_id === state.latest_job_id
    ? { ...settled, active_attempt: active } : settled;
}

/**
 * The state a given-back reservation restores. The reservation's own `previous_state` is authoritative while the node is still
 * queued on it: unlike the caller's `snapshot` (taken when the node was reserved), it follows the replaced attempt, which may
 * have finished since. Only the snapshot still carries a dead owner's reservation the given-back one had replaced; that comes
 * back with the state while the node is still queued on it, so it can still be rolled back. Without a reservation (a node saved
 * before reservations existed) the snapshot is all there is.
 */
function releasedReservationState(state: PlanNodeState, jobId: string, snapshot: PlanNodeState): PlanNodeState {
  const reservation = liveReservation(state);
  if (reservation === undefined || reservation.job_id !== jobId) return snapshot;
  const previous = reservation.previous_state;
  const replaced = snapshot.reservation;
  return replaced !== undefined && previous.status === "queued" && previous.latest_job_id === replaced.job_id
    ? { ...previous, reservation: replaced } : previous;
}

/**
 * Settles an attempt that a queued reservation replaced as the node's latest: `update` (the finished job's own transition, which
 * answers only for the attempt it belongs to) is applied to the state the reservation keeps to restore, so a rollback of the
 * reservation never resurrects a finished attempt as `running`. Returns whether the kept state changed.
 */
function settleSupersededAttempt(state: PlanNodeState, update: (state: PlanNodeState) => PlanNodeState | undefined): boolean {
  const reservation = liveReservation(state);
  const next = reservation && update(reservation.previous_state);
  if (!reservation || !next) return false;
  reservation.previous_state = reservedPreviousState({ ...next, updated_at: new Date().toISOString() });
  return true;
}

/**
 * The marker a node's ownership carries after a write: a reservation that moved on to `running` on its own job hands its owner
 * over as the active attempt; a running attempt keeps the marker it has; anything else (queued without a reservation, terminal,
 * replaced) carries none.
 */
function settledOwnership(state: PlanNodeState): PlanNodeState {
  const { reservation, active_attempt: active, ...rest } = state;
  if (liveReservation(state) !== undefined) return { ...rest, ...(reservation !== undefined ? { reservation } : {}) };
  if (state.status !== "running" || state.latest_job_id === undefined) return rest;
  if (reservation?.job_id === state.latest_job_id) return { ...rest, active_attempt: ownerOf(reservation) };
  return active?.job_id === state.latest_job_id ? { ...rest, active_attempt: active } : rest;
}

/** The owner a reservation names, as the active-attempt marker keeps it. */
function ownerOf(reservation: NodeReservation): NodeActiveAttempt {
  return {
    job_id: reservation.job_id, pid: reservation.pid, host_id: reservation.host_id,
    ...(reservation.thread_id !== undefined ? { thread_id: reservation.thread_id } : {}),
    ...(reservation.process_origin !== undefined ? { process_origin: reservation.process_origin } : {}),
  };
}

/**
 * The owner of the attempt that still holds the node: the reservation it is queued on, or the active attempt it is running on.
 * Undefined for a settled node, and for a running node whose attempt was never reserved (written before ownership was kept):
 * its owner is unknown, so nothing is held against.
 */
function activeAttemptOf(state: PlanNodeState): NodeActiveAttempt | undefined {
  const reservation = liveReservation(state);
  if (reservation !== undefined) return ownerOf(reservation);
  const active = state.active_attempt;
  return state.status === "running" && active !== undefined && active.job_id === state.latest_job_id ? active : undefined;
}

/** The reservation a node is still queued on, or undefined once its job moved on (running, terminal, or replaced). */
function liveReservation(state: PlanNodeState): NodeReservation | undefined {
  const reservation = state.reservation;
  return reservation !== undefined && state.status === "queued" && state.latest_job_id === reservation.job_id ? reservation : undefined;
}

/**
 * The attempt of another job that still holds the node: queued on its reservation, or running on its active-attempt marker, with
 * an owner that is not proven gone. While it stands, no second attempt reserves the node: one node never carries two pre-job
 * reservations, a release restores exactly what one reservation replaced, and no second attempt starts on a node by accident (the
 * `queued -> running` move keeps the owner, so a running attempt holds the node as a queued one does; only an explicit `fresh`
 * start may run beside a RUNNING attempt, see `NodeAdmissionOptions.supersedeRunning`). A dead owner's attempt
 * holds nothing (`deadNodeReservations` lists a queued one for rollback; a dead running one is replaced by the new attempt).
 */
function heldByAnotherJob(state: PlanNodeState, jobId: string): NodeActiveAttempt | undefined {
  const held = activeAttemptOf(state);
  return held !== undefined && held.job_id !== jobId && !lockOwnerIsDead(held) ? held : undefined;
}

/**
 * Whether moving tournament candidate `node` to `modelId` would run two candidates of its tournament on one model. Siblings are
 * compared on their saved route, which every reroute rewrites, so it is the route each one really runs on. A tournament whose
 * candidates already shared the node's model is left alone: the move does not make it worse.
 */
export function tournamentModelClash(nodes: Readonly<Record<string, PersistedPlanNode>>, node: PersistedPlanNode, modelId: string): boolean {
  if (node.tournament_group === undefined || node.candidate_index === undefined) return false;
  const siblings = Object.values(nodes).filter((other) =>
    other.id !== node.id && other.tournament_group === node.tournament_group && other.candidate_index !== undefined);
  return siblings.every((other) => other.model !== node.model) && siblings.some((other) => other.model === modelId);
}

/** Builds the marker a reservation leaves on the node it queues. */
function nodeReservation(
  kind: NodeReservation["kind"], jobId: string, owner: NodeReservationOwner | undefined, previous: PlanNodeState,
  previousRoute?: NodeReservation["previous_route"],
): NodeReservation {
  // A holder that confirms its own reservation keeps what that reservation replaced, never its own queued state.
  const confirmed = liveReservation(previous);
  const replaced = confirmed?.job_id === jobId ? confirmed.previous_state : reservedPreviousState(previous);
  return {
    job_id: jobId, kind, ...(owner ?? currentReservationOwner()), reserved_at: new Date().toISOString(),
    previous_state: structuredClone(replaced),
    ...(previousRoute !== undefined ? { previous_route: previousRoute } : {}),
  };
}

/** Applies an attempt's MCP record under the plan lock: the node keeps its own tightening, the plan's only ever narrows. */
function applyMcpRecord(plan: PersistedPlanRecord, mcp: NodeMcpRecord | undefined): PersistedMcpTightening | undefined {
  if (mcp?.foldIntoPlan) {
    const folded = mcp.foldIntoPlan(plan.mcp_tightening ? structuredClone(plan.mcp_tightening) : undefined);
    if (folded !== undefined) plan.mcp_tightening = structuredClone(folded);
  }
  return plan.mcp_tightening ? structuredClone(plan.mcp_tightening) : undefined;
}

/**
 * Puts a node back as it was before a reservation queued it: its state, and the saved route a reroute rewrote. A reservation
 * that `state` itself carries (a dead owner's, which the released one had replaced) comes back with it, so it can still be
 * rolled back; `writePlan` drops it when the node is no longer queued on it.
 */
function restoreReservedNode(node: PersistedPlanNode, state: PlanNodeState, route: NodeReservation["previous_route"]): void {
  node.state = structuredClone(state);
  if (route === undefined) return;
  node.harness = route.harness;
  node.model = route.model;
  node.effort = route.effort;
  if (route.selection_source !== undefined) node.selection_source = route.selection_source;
  else delete node.selection_source;
}

function withFailedRoute(routes: FailedRoute[] | undefined, failed: FailedRoute | undefined): FailedRoute[] | undefined {
  if (failed === undefined) return routes;
  const others = (routes ?? []).filter((route) => route.harness !== failed.harness || route.model !== failed.model);
  return [...others, failed].slice(-MAX_NODE_FAILED_ROUTES);
}

function withRerouteRequest(
  requests: Record<string, NodeRerouteRequest> | undefined,
  { clientRequestId, requestFingerprint, jobId }: NodeRerouteOptions,
): Record<string, NodeRerouteRequest> | undefined {
  if (clientRequestId === undefined) return requests;
  // Request IDs are opaque keys (including JavaScript property names); insertion order is the admission order.
  const kept = Object.entries(requests ?? {}).filter(([id]) => id !== clientRequestId).slice(-(MAX_NODE_REROUTE_REQUESTS - 1));
  const next: Record<string, NodeRerouteRequest> = Object.create(null);
  for (const [id, entry] of kept) setOwn(next, id, entry);
  setOwn(next, clientRequestId, { job_id: jobId, ...(requestFingerprint !== undefined ? { fingerprint: requestFingerprint } : {}) });
  return next;
}

/** Why `node` can never be skipped, or `undefined` when its definition allows it (its state is judged separately). */
function skipIneligibility(plan: PersistedPlanRecord, node: PersistedPlanNode): SkipIneligibility | undefined {
  if (node.optional !== true) return "not_optional";
  if (node.mode !== "readonly") return "write_node";
  if (isJudgeNode(node)) return "judge";
  if (node.tournament_group !== undefined || node.candidate_index !== undefined) return "tournament_participant";
  const hasDependents = Object.values(plan.nodes).some((other) => other.id !== node.id && producersOf(other).includes(node.id));
  if (hasDependents) return "has_dependents";
  const gated = Object.values(effectiveIntegrationGates(plan).by_writer).some((gates) =>
    gates.required_reviews.includes(node.id) || gates.required_judges.includes(node.id));
  return gated ? "required_gate" : undefined;
}

/** Outcome of `reservePlanAdmission`: admitted (possibly again), or refused with the reason and the evidence behind it. */
export type PlanAdmissionResult =
  | {
    allowed: true; already_counted: boolean; budget?: PlanBudgetStatus; entered_wind_down: boolean;
    /** Set when a `client_request_id` was already admitted: the job that admission counted. */
    existing_job_id?: string;
  }
  | {
    allowed: false; reason: "plan_halted" | "budget_exhausted" | "budget_wind_down" | "plan_missing" | "idempotency_conflict";
    halt_state?: PlanHaltState; budget?: PlanBudgetStatus;
    /** `idempotency_conflict`: the job the reused `client_request_id` was first admitted for. */
    existing_job_id?: string;
  };

/** Outcome of `recordPlanTerminalUsage`. */
export interface PlanTerminalUsageResult {
  budget?: PlanBudgetStatus;
  halt_state?: PlanHaltState;
  newly_halted: boolean;
  entered_wind_down: boolean;
}

export interface PlanAdmissionOptions {
  jobId: string;
  /** The job continues work a node already started (a repair or retry): wind-down never refuses it. */
  isContinuation?: boolean;
  /** The job starts a node that has never been started. */
  isNewNode?: boolean;
  /** Refuse brand-new nodes once the plan is in wind-down (`launch: "ready"` and `auto_advance`). */
  respectWindDown?: boolean;
  /** The caller's idempotency key: a retry that carries it (even in another process) is never counted twice. */
  clientRequestId?: string;
  /**
   * Fingerprint of the request payload behind `clientRequestId`. A retry that reuses the ID with a different fingerprint is refused
   * with `idempotency_conflict` instead of being counted as the same request.
   */
  requestFingerprint?: string;
  /** Who admits; defaults to this process. */
  owner?: NodeReservationOwner;
  /** Test clock; by default the time is sampled inside the ledger lock. */
  nowMs?: number;
}

/** Outcome of `rollbackDeadPlanAdmission`; the halt fields say what giving the dead admission back lifted. */
export interface DeadAdmissionRollbackResult extends PlanAdmissionRollbackResult {
  /** The dead owner's place in the plan budget (and every `client_request_id` mapped to its job) was given back. */
  released: boolean;
}

/** Result of `rollbackPlanAdmission`: what the rollback lifted. Callers that only need the rollback may ignore it. */
export interface PlanAdmissionRollbackResult {
  /** A `budget_exhausted` halt that only the given-back admission caused was lifted. */
  cleared_halt: boolean;
  /** The lifted halt had also paused auto-advance and that pause was undone (an independent manual pause is never undone). */
  restored_auto_advance: boolean;
}

export interface PlanTerminalUsageOptions {
  jobId: string;
  status: JobStatus;
  errorCode?: string;
  outputTokens?: number;
  costUsd?: number;
  /** Test clock; by default the time is sampled inside the ledger lock. */
  nowMs?: number;
}

/** Guards `recordNodeVerification`: the write is a no-op when the node moved on from the attempt that was verified. */
export interface NodeVerificationGuard {
  expectedJobId?: string;
  expectedCommit?: string;
  /**
   * When the evidence was recorded (ISO-8601). Under the ledger lock a write whose `recordedAt` is strictly OLDER than the node's
   * `verification_recorded_at` is refused, so two verifications of one attempt never land in the order they finished writing.
   */
  recordedAt?: string;
}

export interface PlanLedgerOptions {
  /** How long a write waits for another process's lock on the same plan before it fails; defaults to 10 seconds. */
  lockWaitMs?: number;
}

/** Shared across instances addressing the same ledger in this process. */
const planWrites = new Map<string, Promise<void>>();

export class PlanLedger {
  private readonly plansDir: string;
  private readonly lockWaitMs: number;

  constructor(plansDir = new JobStore().getPlansDir(), options: PlanLedgerOptions = {}) {
    this.plansDir = resolve(plansDir);
    const wait = options.lockWaitMs;
    this.lockWaitMs = wait !== undefined && Number.isFinite(wait) && wait >= 0 ? wait : DEFAULT_LOCK_WAIT_MS;
  }

  private filePath(planId: string): string {
    assertPlanId(planId);
    return join(this.plansDir, planId + PLAN_SUFFIX);
  }

  /** False when the plans directory does not exist yet; throws when a symlink or a file stands in its place (fail closed). */
  private async realDirectoryExists(): Promise<boolean> {
    return existingRealDirectory(this.plansDir, "Plan ledger directory");
  }

  /**
   * Runs `action` while holding the interprocess lock `<plansDir>/.locks/<planId>.lock`, so a read-modify-write in one
   * process can never overwrite a concurrent one from another process. Callers queue in-process with `serialize` first.
   */
  private async withPlanLock<T>(planId: string, action: () => Promise<T>): Promise<T> {
    assertPlanId(planId);
    await mkdir(this.plansDir, { recursive: true, mode: 0o700 });
    if (!(await this.realDirectoryExists())) throw new Error("Plan ledger directory must be a real directory.");
    const locksDir = join(this.plansDir, LOCKS_DIR_NAME);
    await mkdir(locksDir, { mode: 0o700 }).catch((error: unknown) => {
      if (!hasCode(error, "EEXIST")) throw error;
    });
    if (!(await isRealDirectory(locksDir))) throw new Error("Plan ledger lock directory must be a real directory.");
    const path = join(locksDir, planId + LOCK_SUFFIX);
    return withLedgerFileLock(path, this.lockWaitMs, `plan ledger lock of plan ${planId}`, action);
  }

  /** In-process queue first, then the interprocess lock: every ledger write of one plan runs one at a time. */
  private async exclusive<T>(planId: string, action: () => Promise<T>): Promise<T> {
    return this.serialize(planId, () => this.withPlanLock(planId, action));
  }

  private async serialize<T>(planId: string, write: () => Promise<T>): Promise<T> {
    // Case-fold the queue key so case-insensitive filesystems cannot give one file two independent writers.
    const key = this.filePath(planId).toLowerCase();
    const next = (planWrites.get(key) ?? Promise.resolve()).then(write);
    const done = next.then(() => undefined, () => undefined);
    planWrites.set(key, done);
    try {
      return await next;
    } finally {
      if (planWrites.get(key) === done) planWrites.delete(key);
    }
  }

  /** Sanitizes the record and writes it; the caller holds `exclusive` for the plan. */
  private async writePlan(record: PersistedPlanRecord, extraSecrets: string[]): Promise<PersistedPlanRecord> {
    const plan = sanitizePlan(record, extraSecrets);
    // A reservation lasts only while its node is still queued on the reserving job; once that job runs, its owner stays as the
    // node's active attempt until the attempt settles; any other write of the node ends both.
    for (const node of Object.values(plan.nodes)) {
      if (node.state.reservation !== undefined || node.state.active_attempt !== undefined) node.state = settledOwnership(node.state);
    }
    await this.writeContent(plan.plan_id, validateSerializedPlanSize(plan));
    return plan;
  }

  /**
   * Atomically replaces the plan file with `content` (already sanitized and size-checked): temporary file, fsync, rename, then an
   * fsync of the plans directory, so an acknowledged plan write survives a crash.
   */
  private async writeContent(planId: string, content: string): Promise<void> {
    const path = this.filePath(planId);
    await mkdir(this.plansDir, { recursive: true, mode: 0o700 });
    if (!(await this.realDirectoryExists())) throw new Error("Plan ledger directory must be a real directory.");
    const temp = `${path}.${randomUUID()}.tmp`;
    const handle = await open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await syncDirectory(this.plansDir);
  }

  async savePlan(record: PersistedPlanRecord, extraSecrets: string[] = []): Promise<void> {
    assertPlanId(record.plan_id);
    // Sanitized and size-checked before touching storage, so an oversized plan is refused without waiting for a lock.
    const plan = sanitizePlan(structuredClone(record), extraSecrets);
    const content = validateSerializedPlanSize(plan);
    await this.exclusive(plan.plan_id, () => this.writeContent(plan.plan_id, content));
  }

  async loadPlan(planId: string): Promise<PersistedPlanRecord | undefined> {
    const path = this.filePath(planId);
    if (!(await this.realDirectoryExists())) return undefined;
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.size > MAX_PLAN_BYTES) return undefined;
      const handle = await open(path, SAFE_READ_FLAGS);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_PLAN_BYTES) return undefined;
        if (!constants.O_NOFOLLOW) {
          const current = await lstat(path);
          if (!current.isFile() || !sameFileVersion(current, info)) return undefined;
        }
        const bytes = Buffer.allocUnsafe(info.size);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
          if (bytesRead === 0) return undefined;
          length += bytesRead;
        }
        const final = await handle.stat();
        if (info.size !== final.size || info.mtimeMs !== final.mtimeMs) return undefined;
        const parsed = planSchema.safeParse(JSON.parse(bytes.toString("utf8")));
        return parsed.success && parsed.data.plan_id === planId ? parsed.data : undefined;
      } finally {
        await handle.close();
      }
    } catch {
      // Like stored job metadata, a missing, unreadable or malformed plan is unavailable.
      return undefined;
    }
  }

  /**
   * M9: the plan, or undefined ONLY when its file provably does not exist (`ENOENT`). Any other failure throws (`EACCES`, `EPERM`,
   * `EIO`, `EMFILE`, a symlink or non-file in its place, an oversized, changing, unparsable or invalid record), so a caller that must
   * never mistake an unreadable plan for an absent one (giving back a review-round hold) keeps its retry state instead.
   */
  async loadPlanStrict(planId: string): Promise<PersistedPlanRecord | undefined> {
    const path = this.filePath(planId);
    // A symlink or a file where the plans directory belongs throws (fail closed); a directory that does not exist yet is simply absent.
    if (!(await this.realDirectoryExists())) return undefined;
    let entry: Stats;
    try {
      entry = await lstat(path);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    if (!entry.isFile()) throw new Error(`Plan ${planId} is not a regular file; refusing to read it.`);
    if (entry.size > MAX_PLAN_BYTES) throw new Error(`Plan ${planId} exceeds ${MAX_PLAN_BYTES} bytes.`);
    let handle: FileHandle;
    try {
      handle = await open(path, SAFE_READ_FLAGS);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_PLAN_BYTES) throw new Error(`Plan ${planId} is not a readable regular file within ${MAX_PLAN_BYTES} bytes.`);
      if (!constants.O_NOFOLLOW) {
        const current = await lstat(path);
        if (!current.isFile() || !sameFileVersion(current, info)) throw new Error(`Plan ${planId} changed while it was opened.`);
      }
      const bytes = Buffer.allocUnsafe(info.size);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) throw new Error(`Plan ${planId} was cut short while it was read.`);
        length += bytesRead;
      }
      const final = await handle.stat();
      if (info.size !== final.size || info.mtimeMs !== final.mtimeMs) throw new Error(`Plan ${planId} changed while it was read.`);
      let raw: unknown;
      try {
        raw = JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        throw new Error(`Plan ${planId} is not valid JSON.`, { cause: error });
      }
      const parsed = planSchema.safeParse(raw);
      if (!parsed.success || parsed.data.plan_id !== planId) throw new Error(`Plan ${planId} is malformed.`);
      return parsed.data;
    } finally {
      await handle.close();
    }
  }

  /**
   * Plan IDs of the top-level `<id>.json` files. Directories are never entered, so the lock directory (`.locks`) and the
   * lineage store (`lineage/`, with its own `.locks`) are never listed, loaded or pruned as plans.
   */
  private async *planIds(): AsyncGenerator<string> {
    if (!(await this.realDirectoryExists())) return;
    const directory = await opendir(this.plansDir).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!directory) return;
    for await (const entry of directory) {
      if (entry.name === LINEAGE_DIR_NAME || entry.name === LOCKS_DIR_NAME) continue;
      if (!entry.isFile() || !entry.name.endsWith(PLAN_SUFFIX)) continue;
      const id = entry.name.slice(0, -PLAN_SUFFIX.length);
      if (SAFE_PLAN_ID.test(id)) yield id;
    }
  }

  async listPlans(limit = DEFAULT_LIST_LIMIT): Promise<PersistedPlanRecord[]> {
    const max = Math.max(0, Math.min(MAX_LIST_LIMIT, Math.floor(limit)));
    if (!max) return [];
    const records: PersistedPlanRecord[] = [];
    for await (const id of this.planIds()) {
      const plan = await this.loadPlan(id);
      if (!plan || (records.length === max && compareNewest(plan, records[max - 1]) >= 0)) continue;
      records.push(plan);
      records.sort(compareNewest);
      if (records.length > max) records.pop();
    }
    return records;
  }

  async updatePlan(
    planId: string,
    updater: (plan: PersistedPlanRecord) => PersistedPlanRecord | void,
    extraSecrets: string[] = [],
    strict = false,
  ): Promise<PersistedPlanRecord | undefined> {
    return this.updateStoredPlan(planId, updater, extraSecrets, strict);
  }

  /**
   * `updatePlan`; with `strict`, the plan is read by `loadPlanStrict`, so only a plan that provably does not exist is a no-op and
   * any read failure rejects.
   */
  private async updateStoredPlan(
    planId: string,
    updater: (plan: PersistedPlanRecord) => PersistedPlanRecord | void,
    extraSecrets: string[],
    strict: boolean,
  ): Promise<PersistedPlanRecord | undefined> {
    assertPlanId(planId);
    // Nothing to update: do not create the ledger (or its lock directory) just to find that out.
    if (!(await this.realDirectoryExists())) return undefined;
    // The read, the update and the write all happen while the plan is locked against other processes.
    return this.exclusive(planId, async () => {
      const previous = strict ? await this.loadPlanStrict(planId) : await this.loadPlan(planId);
      if (!previous) return undefined;
      const plan = updater(previous) ?? previous;
      if (plan.plan_id !== planId) throw new Error("Cannot change a plan ID during an update.");
      return this.writePlan({ ...plan, updated_at: new Date().toISOString() }, extraSecrets);
    });
  }

  async updateNode(
    planId: string,
    subtaskId: string,
    patch: Partial<PlanNodeState>,
    extraSecrets: string[] = [],
  ): Promise<PersistedPlanRecord | undefined> {
    const edit = structuredClone(patch);
    return this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) throw new Error("Unknown plan subtask ID.");
      // A skipped node is terminal: a late write of an earlier attempt never revives it.
      if (node.state.status === "skipped") return;
      const priorJob = latestJobId(node.state);
      const state = { ...node.state, ...edit };
      if (edit.job_ids || edit.latest_job_id) {
        state.job_ids = [...new Set([
          ...(node.state.job_ids ?? []), ...(node.state.latest_job_id ? [node.state.latest_job_id] : []),
          ...(edit.job_ids ?? []), ...(edit.latest_job_id ? [edit.latest_job_id] : []),
        ])];
      }
      const nextJob = latestJobId(state);
      // A new attempt keeps the history and counters, but needs its own outcome and cleanup evidence.
      node.state = {
        ...(priorJob !== undefined && nextJob !== priorJob ? {
          latest_job_id: state.latest_job_id, attempts: state.attempts, reroutes: state.reroutes,
          refusal_reroutes: state.refusal_reroutes,
          ...(state.failed_routes !== undefined ? { failed_routes: state.failed_routes } : {}),
          ...(state.reroute_requests !== undefined ? { reroute_requests: state.reroute_requests } : {}),
          ...edit,
          job_ids: state.job_ids,
        } : state),
        updated_at: edit.updated_at ?? new Date().toISOString(),
      };
    }, extraSecrets);
  }

  /**
   * After orphan reconciliation marked `record` (a job whose orchestrator died) failed: marks its plan node failed as well, but
   * only while that job is still the node's latest attempt and the node still says it is queued or running. A newer attempt, a
   * node that already reached a terminal status, an unknown plan or subtask, and a record that is not terminal are left alone,
   * so the call is idempotent and can never overwrite a live retry. Returns whether the node changed.
   *
   * F15: in the same write, every review-round hold of the interrupted job is given back (as `releaseReviewRound` with its job ID
   * would): the job never recorded a verdict (its node was still queued or running), so the round it held was never spent. A
   * version another job still holds stays reserved. `maxRounds` only decides whether a `refused` flag is cleared. F9 (R2): when a
   * newer attempt already replaced the job as the node's latest, the job's holds are still given back (the node is untouched);
   * the call then reports a change only if a hold was released.
   */
  async reconcileInterruptedJob(
    record: Pick<JobRecord, "job_id" | "status" | "plan_id" | "subtask_id" | "finished_at">, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
  ): Promise<boolean> {
    const { plan_id: planId, subtask_id: subtaskId } = record;
    if (planId === undefined || subtaskId === undefined || !SAFE_PLAN_ID.test(planId) || record.status !== "failed") return false;
    let changed = false;
    await this.updatePlan(planId, (plan) => {
      changed = applyInterruptedJobReconcile(plan, { ...record, plan_id: planId, subtask_id: subtaskId }, maxRounds);
    });
    return changed;
  }

  /**
   * Reserves the review round an artifact version needs, under the plan's cross-process lock. A version that already holds a
   * round (a duplicate launch, a restart, or a parallel reviewer of the same artifact) gets the same round back, so repeated
   * launches never mint extra rounds. A new version beyond the cap (`defaults.max_review_rounds`, tightened by the plan's
   * workflow tier) is refused (`exhausted`) and nothing is written. Once the budget is spent, a reviewer that already holds a
   * blocking verdict on this exact version cannot relaunch it: the final verdict stays. Another required reviewer's first pass
   * on the version stays valid.
   */
  async reserveReviewRound(
    planId: string, artifactId: string, versionKey: string, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
    opts: { reviewerId?: string; upstreamId?: string; jobId?: string; bonusRound?: boolean } = {},
  ): Promise<ReviewRoundReservation | undefined> {
    let outcome: ReviewRoundReservation | undefined;
    await this.updatePlan(planId, (plan) => {
      // `bonusRound`: the artifact's review lineage granted its single earned confirmation round, one past the plan's cap.
      const cap = effectiveRoundCap(plan, maxRounds) + (opts.bonusRound === true ? 1 : 0);
      const rounds = plan.review_rounds ??= Object.create(null) as Record<string, ReviewRoundEntry>;
      const entry = Object.hasOwn(rounds, artifactId) ? rounds[artifactId] : { versions: [] };
      const known = entry.versions.indexOf(versionKey);
      if (known >= 0) {
        const spent = entry.versions.length >= cap;
        if (spent && opts.reviewerId !== undefined && holdsFinalBlockingVerdict(plan, opts.reviewerId, opts.upstreamId, versionKey)) {
          outcome = { round: known + 1, max_rounds: cap, already_reserved: true, exhausted: true, reason: "final_verdict" };
          return;
        }
        const held = opts.jobId !== undefined ? addHolder(entry, versionKey, opts.jobId, true) : false;
        if (held) Object.defineProperty(rounds, artifactId, { value: entry, enumerable: true, writable: true, configurable: true });
        outcome = { round: known + 1, max_rounds: cap, already_reserved: true, exhausted: false, ...(held ? { held } : {}) };
      } else if (entry.versions.length >= cap) {
        const previouslyRefused = entry.refused === true;
        entry.refused = true;
        Object.defineProperty(rounds, artifactId, { value: entry, enumerable: true, writable: true, configurable: true });
        outcome = {
          round: entry.versions.length + 1, max_rounds: cap, already_reserved: false, exhausted: true, reason: "round_cap",
          previously_refused: previouslyRefused,
        };
      } else {
        entry.versions.push(versionKey);
        const held = opts.jobId !== undefined ? addHolder(entry, versionKey, opts.jobId, false) : false;
        Object.defineProperty(rounds, artifactId, { value: entry, enumerable: true, writable: true, configurable: true });
        outcome = { round: entry.versions.length, max_rounds: cap, already_reserved: false, exhausted: false, added: true, ...(held ? { held } : {}) };
      }
    });
    return outcome;
  }

  /**
   * Undoes a reservation that was never used because the run was refused afterwards (a capacity rejection must not spend a round).
   * With a `jobId`, only that admission's hold is removed, and the version itself only when no other admitted job (a peer reviewer
   * of the same artifact) holds it; without one, the newest version is removed as before.
   *
   * M9: a plan whose file provably does not exist has no hold to give back (a no-op); any other read failure rejects, so the caller
   * keeps its pending-release marker and retries instead of forgetting a hold that is still in the plan.
   */
  async releaseReviewRound(
    planId: string, artifactId: string, versionKey: string, jobId?: string, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
  ): Promise<void> {
    await this.updateStoredPlan(planId, (plan) => {
      const rounds = plan.review_rounds;
      const entry = rounds && Object.hasOwn(rounds, artifactId) ? rounds[artifactId] : undefined;
      if (!entry) return;
      if (jobId === undefined) {
        if (entry.versions.at(-1) === versionKey && (entry.holders?.[versionKey]?.length ?? 0) === 0) entry.versions.pop();
      } else if (!releaseVersionHolder(entry, versionKey, jobId)) {
        return;
      }
      clearRefusedBelowCap(plan, entry, maxRounds);
    }, [], true);
  }

  /**
   * Atomically spends the single CONTENT_REFUSAL reroute of a logical subtask. The check and the write happen under the
   * plan's cross-process lock against the refusal being rerouted and the subtask's current state, so two concurrent (or
   * restarted) admissions can never both pass.
   */
  async reserveRefusalReroute(
    planId: string, subtaskId: string, refusedJobId: string, max = 1,
  ): Promise<{ ok: true; previous: number } | { ok: false; reason: "spent" | "state_changed" | "unknown" }> {
    let outcome: { ok: true; previous: number } | { ok: false; reason: "spent" | "state_changed" | "unknown" } = { ok: false, reason: "unknown" };
    await this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return;
      const previous = node.state.refusal_reroutes ?? 0;
      if (previous >= max) {
        outcome = { ok: false, reason: "spent" };
        return;
      }
      if (latestJobId(node.state) !== refusedJobId) {
        outcome = { ok: false, reason: "state_changed" };
        return;
      }
      node.state = { ...node.state, refusal_reroutes: previous + 1, updated_at: new Date().toISOString() };
      outcome = { ok: true, previous };
    });
    return outcome;
  }

  /** Gives a reserved refusal reroute back when the admission failed before any job was queued. */
  async releaseRefusalReroute(planId: string, subtaskId: string, previous: number): Promise<void> {
    await this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node || (node.state.refusal_reroutes ?? 0) !== previous + 1) return;
      const { refusal_reroutes: _spent, ...rest } = node.state;
      node.state = previous > 0 ? { ...rest, refusal_reroutes: previous } : rest;
    });
  }

  /**
   * Atomically spends one reroute of a logical subtask and marks the node queued on the rerouted job. Manual reroutes (`orch_run`
   * with `reroute: true`) and auto_advance reroutes share the node's one `reroutes` counter; the check against `maxReroutes` and
   * the increment happen under the plan's cross-process lock, so concurrent (or restarted) admissions can never spend the last
   * slot twice. Marking the node queued on `jobId` in the same write makes a second reroute of the same failed attempt see a
   * changed node. Nothing is written when the reservation is refused; `releaseNodeReroute` undoes a reservation whose admission
   * failed afterwards.
   */
  async reserveNodeReroute(planId: string, subtaskId: string, opts: NodeRerouteOptions): Promise<NodeRerouteReservation> {
    return this.editPlanLocked<NodeRerouteReservation>(planId, { ok: false, reason: "plan_missing" }, (plan) => {
      const refuse = (result: NodeRerouteReservation) => ({ result, changed: false });
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return refuse({ ok: false, reason: "unknown_node" });
      const prior = node.state;
      const replay = nodeRerouteReplay(prior, opts.clientRequestId, opts.requestFingerprint);
      if (replay) return refuse({ ok: false, reason: replay.kind, job_id: replay.job_id });
      if (prior.status === "skipped") return refuse({ ok: false, reason: "skipped" });
      const priorJob = latestJobId(prior);
      if (priorJob !== opts.expectedLatestJobId) {
        // Another attempt replaced the one being rerouted: a live one is still running, a finished one must be judged again.
        const live = prior.status === "queued" || prior.status === "running";
        return refuse({ ok: false, reason: live ? "active" : "state_changed" });
      }
      if (heldByAnotherJob(prior, opts.jobId)) return refuse({ ok: false, reason: "active" });
      if (prior.status === "completed") return refuse({ ok: false, reason: "completed" });
      const used = prior.reroutes ?? 0;
      if (used >= opts.maxReroutes) return refuse({ ok: false, reason: "limit", reroutes_used: used });
      // Judged here, under the plan lock, against the routes the siblings hold right now: two candidates that are rerouted at
      // the same moment can never both be given the same model.
      if (opts.route !== undefined && tournamentModelClash(plan.nodes, node, opts.route.model)) {
        return refuse({ ok: false, reason: "tournament_diversity" });
      }
      const snapshot: NodeRerouteSnapshot = {
        state: structuredClone(prior),
        route: {
          harness: node.harness, model: node.model, effort: node.effort,
          ...(node.selection_source !== undefined ? { selection_source: node.selection_source } : {}),
        },
      };
      const failedRoutes = withFailedRoute(prior.failed_routes, opts.failedRoute);
      const requests = withRerouteRequest(prior.reroute_requests, opts);
      const planMcp = applyMcpRecord(plan, opts.mcp);
      // A new attempt keeps the history and counters only, exactly like `updateNode`. The reservation names its owner and what to
      // restore, so a process that dies before the job's own record exists never strands the node as queued.
      node.state = {
        latest_job_id: opts.jobId,
        job_ids: [...new Set([...(prior.job_ids ?? []), ...(priorJob !== undefined ? [priorJob] : []), opts.jobId])],
        status: "queued",
        ...(prior.attempts !== undefined ? { attempts: prior.attempts } : {}),
        reroutes: used + 1,
        ...(prior.refusal_reroutes !== undefined ? { refusal_reroutes: prior.refusal_reroutes } : {}),
        ...(failedRoutes !== undefined ? { failed_routes: failedRoutes } : {}),
        ...(requests !== undefined ? { reroute_requests: requests } : {}),
        ...(opts.mcp !== undefined ? { mcp_tightening: structuredClone(opts.mcp.node) } : {}),
        reservation: nodeReservation("reroute", opts.jobId, opts.owner, prior, snapshot.route),
        updated_at: new Date().toISOString(),
      };
      if (opts.route !== undefined) {
        node.harness = opts.route.harness;
        node.model = opts.route.model;
        node.effort = opts.route.effort;
        node.selection_source = "reroute";
      }
      return {
        result: {
          ok: true, reroutes_used: used + 1, max_reroutes: opts.maxReroutes, snapshot,
          integration_gated: nodeIntegrationGated(plan, subtaskId),
          ...(planMcp !== undefined ? { plan_mcp_tightening: planMcp } : {}),
        },
        changed: true,
      };
    });
  }

  /**
   * Gives a reserved node reroute back when the admission failed before any job was queued: the node's state and saved route are
   * restored, so a denied reroute never burns a slot. Nothing happens once another attempt replaced the reserved job.
   */
  async releaseNodeReroute(planId: string, subtaskId: string, jobId: string, snapshot: NodeRerouteSnapshot): Promise<void> {
    await this.editPlanLocked<void>(planId, undefined, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node || node.state.latest_job_id !== jobId || node.state.status !== "queued") return { result: undefined, changed: false };
      restoreReservedNode(node, releasedReservationState(node.state, jobId, snapshot.state), snapshot.route);
      return { result: undefined, changed: true };
    });
  }

  /**
   * Atomically admits an ordinary attempt of a node: under the plan's cross-process lock (the one `skipNode` writes under) the
   * node is checked not to be skipped and marked queued on `jobId`, so a skip and an admission can never both win. A node that
   * another job's attempt still holds (queued on its reservation, or running with its owner kept as the active attempt, the owner
   * not proven gone) is refused as `active`: a second reservation
   * would replace the first one's owner marker, and giving either back would then leave the node queued on a job nobody owns or
   * free for a skip while the other attempt is still being admitted. The attempt's MCP tightening is written in the same write,
   * before any job exists. A plan or node the ledger does not track is not an error: there is nothing to reserve.
   * `releaseNodeAdmission` undoes the write when the admission is refused afterwards.
   */
  async reserveNodeAdmission(planId: string, subtaskId: string, opts: NodeAdmissionOptions): Promise<NodeAdmissionReservation> {
    return this.editPlanLocked<NodeAdmissionReservation>(planId, { ok: false, reason: "plan_missing" }, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return { result: { ok: false, reason: "unknown_node" }, changed: false };
      const prior = node.state;
      if (prior.status === "skipped") return { result: { ok: false, reason: "skipped", state: structuredClone(prior) }, changed: false };
      const holder = heldByAnotherJob(prior, opts.jobId);
      if (holder && !(opts.supersedeRunning === true && prior.status === "running")) {
        return { result: { ok: false, reason: "active", job_id: holder.job_id }, changed: false };
      }
      const priorJob = latestJobId(prior);
      const refusals = Math.max(prior.refusal_reroutes ?? 0, opts.refusalReroutes ?? 0);
      const planMcp = applyMcpRecord(plan, opts.mcp);
      // A new attempt keeps the history and the logical subtask's counters, and starts with its own outcome.
      node.state = {
        latest_job_id: opts.jobId,
        job_ids: [...new Set([...(prior.job_ids ?? []), ...(priorJob !== undefined ? [priorJob] : []), opts.jobId])],
        status: "queued",
        ...(prior.attempts !== undefined ? { attempts: prior.attempts } : {}),
        ...(prior.reroutes !== undefined ? { reroutes: prior.reroutes } : {}),
        ...(prior.failed_routes !== undefined ? { failed_routes: prior.failed_routes } : {}),
        ...(prior.reroute_requests !== undefined ? { reroute_requests: prior.reroute_requests } : {}),
        ...(refusals > 0 ? { refusal_reroutes: refusals } : {}),
        ...(opts.mcp !== undefined ? { mcp_tightening: structuredClone(opts.mcp.node) } : {}),
        reservation: nodeReservation("admission", opts.jobId, opts.owner, prior),
        updated_at: new Date().toISOString(),
      };
      return {
        result: {
          // A dead owner's reservation this one replaced stays in the snapshot: a release puts it back for its own rollback.
          ok: true, snapshot: structuredClone(prior), integration_gated: nodeIntegrationGated(plan, subtaskId),
          ...(planMcp !== undefined ? { plan_mcp_tightening: planMcp } : {}),
        },
        changed: true,
      };
    });
  }

  /**
   * Gives a node admission back when the run was refused before its job was queued; a no-op once another attempt owns the node.
   * What comes back is the replaced attempt as it is NOW (`releasedReservationState`): a running attempt a `fresh` start replaced
   * returns with its owner, and one that finished meanwhile returns finished, never as the `running` it was when `snapshot` was taken.
   */
  async releaseNodeAdmission(planId: string, subtaskId: string, jobId: string, snapshot: PlanNodeState): Promise<void> {
    await this.editPlanLocked<void>(planId, undefined, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node || node.state.latest_job_id !== jobId || node.state.status !== "queued") return { result: undefined, changed: false };
      restoreReservedNode(node, releasedReservationState(node.state, jobId, snapshot), undefined);
      return { result: undefined, changed: true };
    });
  }

  /**
   * Folds a tightening into the plan's own MCP tightening for a job that is bound to the plan but to none of its nodes. Returns
   * the plan's tightening after the write (undefined for an absent plan or when nothing narrows).
   */
  async tightenPlanMcp(
    planId: string, fold: NonNullable<NodeMcpRecord["foldIntoPlan"]>,
  ): Promise<PersistedMcpTightening | undefined> {
    return this.editPlanLocked<PersistedMcpTightening | undefined>(planId, undefined, (plan) => {
      const before = JSON.stringify(plan.mcp_tightening ?? null);
      const result = applyMcpRecord(plan, { node: {}, foldIntoPlan: fold });
      return { result, changed: JSON.stringify(plan.mcp_tightening ?? null) !== before };
    });
  }

  /**
   * Queued reservations of a plan (or of one node) whose owner is proven gone: it ran on this host and its PID no longer exists
   * (see `lockOwnerIsDead`). Another host's owner, a live PID and a node whose job moved on are never listed. Read without the
   * lock: `rollbackDeadNodeReservation` judges each one again under it.
   */
  async deadNodeReservations(planId: string, subtaskId?: string): Promise<DeadNodeReservation[]> {
    const plan = await this.loadPlan(planId);
    if (!plan) return [];
    const ids = subtaskId === undefined ? plan.node_order : Object.hasOwn(plan.nodes, subtaskId) ? [subtaskId] : [];
    return ids.flatMap((id) => {
      const reservation = liveReservation(plan.nodes[id].state);
      return reservation && lockOwnerIsDead(reservation)
        ? [{ subtask_id: id, job_id: reservation.job_id, kind: reservation.kind }] : [];
    });
  }

  /**
   * Rolls back the reservation `jobId` left on a node when its owner died before the job's own record was written (the caller
   * verified that no such record exists): the node's earlier state comes back, with its `reroutes` count, its saved route and
   * without the phantom `client_request_id` entry. Judged again under the plan lock; a live owner's reservation, a node that is
   * no longer queued on `jobId`, and a reservation without an owner are left alone.
   *
   * The dead job's place in the plan budget goes back in the same write (`releaseBudgetAdmission`): it was counted before the
   * node was reserved and no job ever used it. Left behind, it would spend a `max_jobs` slot on nothing and answer every retry
   * of its `client_request_id` with a job that does not exist.
   */
  async rollbackDeadNodeReservation(planId: string, subtaskId: string, jobId: string): Promise<DeadReservationRollbackResult> {
    const untouched: DeadReservationRollbackResult = {
      rolled_back: false, admission_released: false, cleared_halt: false, restored_auto_advance: false,
    };
    return this.editPlanLocked<DeadReservationRollbackResult>(planId, untouched, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      const reservation = node && liveReservation(node.state);
      if (!node || !reservation || reservation.job_id !== jobId || !lockOwnerIsDead(reservation)) return { result: untouched, changed: false };
      restoreReservedNode(node, reservation.previous_state, reservation.previous_route);
      const released = releaseBudgetAdmission(plan, jobId);
      return {
        result: { rolled_back: true, admission_released: released !== undefined, ...(released ?? { cleared_halt: false, restored_auto_advance: false }) },
        changed: true,
      };
    });
  }

  /**
   * Remembers a pre-spawn admission failure on a node that has not started any attempt: the evidence a later caller reroute needs
   * for a node with no failed job. A node that already has an attempt, or is skipped, is left alone. Returns whether it was recorded.
   */
  async recordAdmissionError(planId: string, subtaskId: string, error: Omit<NodeAdmissionError, "at">): Promise<boolean> {
    return this.editPlanLocked<boolean>(planId, false, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node || node.state.status !== undefined || latestJobId(node.state) !== undefined) return { result: false, changed: false };
      const at = new Date().toISOString();
      node.state = {
        ...node.state,
        last_admission_error: { harness: node.harness, model: node.model, ...error, at },
        updated_at: at,
      };
      return { result: true, changed: true };
    });
  }

  /**
   * Durably skips an idle optional readonly leaf: the node becomes terminal (`status: "skipped"`) and is never launched again. Only
   * a node nothing reads from and no writer's integration gate lists may be skipped, so a skip never stands in for a completed
   * dependency, an approval or a quorum member. Skipping an already skipped node answers with the first skip's reason and time.
   * `reason` must already be redacted by the caller; it is cut to `MAX_SKIP_REASON_BYTES`.
   */
  async skipNode(planId: string, subtaskId: string, reason: string): Promise<NodeSkipResult> {
    return this.editPlanLocked<NodeSkipResult>(planId, { ok: false, reason: "plan_missing" }, (plan) => {
      const refuse = (result: NodeSkipResult) => ({ result, changed: false });
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return refuse({ ok: false, reason: "unknown_node" });
      const ineligible = skipIneligibility(plan, node);
      if (ineligible !== undefined) return refuse({ ok: false, reason: ineligible });
      const prior = node.state;
      if (prior.status === "skipped") {
        return refuse({ ok: true, already_skipped: true, skip_reason: prior.skip_reason ?? "", skipped_at: prior.skipped_at ?? prior.updated_at ?? "" });
      }
      if (prior.status === "completed") return refuse({ ok: false, reason: "completed" });
      if (prior.status === "queued" || prior.status === "running") {
        return refuse({ ok: false, reason: "active", job_id: latestJobId(prior) });
      }
      const skippedAt = new Date().toISOString();
      const skipReason = truncateUtf8(reason, MAX_SKIP_REASON_BYTES).text;
      node.state = { ...prior, status: "skipped", skip_reason: skipReason, skipped_at: skippedAt, updated_at: skippedAt };
      return { result: { ok: true, already_skipped: false, skip_reason: skipReason, skipped_at: skippedAt }, changed: true };
    });
  }

  async markIntegrated(
    planId: string,
    jobIds: string[],
    opts: { cleaned?: boolean; integrationId?: string; candidateSha?: string } = {},
  ): Promise<PersistedPlanRecord | undefined> {
    const jobs = new Set(jobIds);
    return this.updatePlan(planId, (plan) => {
      markJobs(plan, jobs, { integrated: true, ...(opts.cleaned ? { cleaned: true } : {}) });
      if (opts.integrationId !== undefined) {
        const prior = plan.integrations?.find((entry) => entry.integration_id === opts.integrationId);
        upsertIntegration(plan, {
          ...prior, integration_id: opts.integrationId, candidate_sha: opts.candidateSha ?? prior?.candidate_sha,
          job_ids: [...jobs], status: "applied", created_at: prior?.created_at ?? new Date().toISOString(),
        });
      }
    });
  }

  async markCleaned(planId: string, jobIds: string[]): Promise<PersistedPlanRecord | undefined> {
    const jobs = new Set(jobIds);
    return this.updatePlan(planId, (plan) => markJobs(plan, jobs, { cleaned: true }));
  }

  async recordIntegration(planId: string, entry: PlanIntegration): Promise<PersistedPlanRecord | undefined> {
    const snapshot = structuredClone(entry);
    return this.updatePlan(planId, (plan) => upsertIntegration(plan, snapshot));
  }

  /**
   * Reads the plan strictly (an unreadable plan throws, it is never mistaken for an absent one), lets `edit` change it under the
   * plan's cross-process lock, and writes it back only when `edit` says it changed. An absent plan yields `fallback`.
   */
  private async editPlanLocked<T>(
    planId: string, fallback: T, edit: (plan: PersistedPlanRecord) => { result: T; changed: boolean },
  ): Promise<T> {
    assertPlanId(planId);
    if (!(await this.realDirectoryExists())) return fallback;
    return this.exclusive(planId, async () => {
      const plan = await this.loadPlanStrict(planId);
      if (!plan) return fallback;
      const { result, changed } = edit(plan);
      if (changed) await this.writePlan({ ...plan, updated_at: new Date().toISOString() }, []);
      return result;
    });
  }

  /**
   * Atomically decides whether the plan may start one more job and, if so, counts it. A halted plan and an exhausted budget
   * refuse (an exhausted budget also halts the plan and pauses auto-advance); in wind-down only a brand-new node is refused when
   * the caller respects wind-down. A job ID that was already counted is admitted again without counting twice. A plan with
   * neither a budget nor a circuit breaker is always admitted and nothing is written. A `clientRequestId` is remembered durably
   * on budgeted and breaker-only plans alike; reusing it with a different `requestFingerprint` is an `idempotency_conflict`.
   */
  async reservePlanAdmission(planId: string, opts: PlanAdmissionOptions): Promise<PlanAdmissionResult> {
    const unlimited: PlanAdmissionResult = { allowed: true, already_counted: false, entered_wind_down: false };
    // A lost ledger fails closed: the limits it carried cannot be checked, so nothing is admitted against it.
    const missingPlan: PlanAdmissionResult = { allowed: false, reason: "plan_missing" };
    return this.editPlanLocked<PlanAdmissionResult>(planId, missingPlan, (plan) => {
      // Sampled here, inside the ledger lock: a caller that waited for another process must not stamp a stale time.
      const nowMs = opts.nowMs ?? Date.now();
      const budget = evaluatePlanBudget(plan, nowMs);
      const withBudget = budget ? { budget } : {};
      const requestId = opts.clientRequestId !== undefined && opts.clientRequestId !== "" ? requestKey(opts.clientRequestId) : undefined;
      const admittedRequests = plan.budget_usage?.admitted_request_ids;
      const existing = requestId === undefined ? undefined
        : admittedRequestOf(Object.hasOwn(admittedRequests ?? {}, requestId) ? admittedRequests?.[requestId] : undefined);
      if (existing !== undefined) {
        // The same ID carrying a different payload is a different request, not a retry: never silently count it as admitted.
        if (existing.fingerprint !== undefined && opts.requestFingerprint !== undefined && existing.fingerprint !== opts.requestFingerprint) {
          return {
            result: { allowed: false, reason: "idempotency_conflict", existing_job_id: existing.job_id, ...withBudget }, changed: false,
          };
        }
        // A retry of an admitted request (possibly from another server process) never counts twice, even once the plan is halted.
        return {
          result: { allowed: true, already_counted: true, existing_job_id: existing.job_id, entered_wind_down: false, ...withBudget },
          changed: false,
        };
      }
      if (plan.halt_state) {
        return { result: { allowed: false, reason: "plan_halted", halt_state: plan.halt_state, ...withBudget }, changed: false };
      }
      // A budgeted plan and a breaker-only plan both keep durable admission bookkeeping (the request-ID map included).
      const tracked = budget !== undefined || (plan.kill_after_consecutive_failures ?? 0) > 0;
      if (!tracked) return { result: unlimited, changed: false };
      if (budget?.state === "exhausted") {
        haltPlan(plan, budgetExhaustedHalt(budget, nowMs));
        return { result: { allowed: false, reason: "budget_exhausted", halt_state: plan.halt_state, budget }, changed: true };
      }
      if (opts.respectWindDown === true && opts.isNewNode === true && opts.isContinuation !== true && budget?.state === "wind_down") {
        return { result: { allowed: false, reason: "budget_wind_down", budget }, changed: false };
      }
      const usage = plan.budget_usage ??= emptyBudgetUsage();
      if (usage.admitted_job_ids.includes(opts.jobId)) {
        return { result: { allowed: true, already_counted: true, ...withBudget, entered_wind_down: false }, changed: false };
      }
      const admittedAt = new Date(nowMs).toISOString();
      if (usage.first_admitted_at === undefined) {
        usage.first_admitted_at = admittedAt;
        usage.first_admitted_job_id = opts.jobId;
      }
      usage.admitted_jobs += 1;
      usage.admitted_job_ids = appendBounded(usage.admitted_job_ids, opts.jobId, MAX_BUDGET_JOB_IDS);
      setOwn(usage.admitted_timestamps ??= Object.create(null) as Record<string, string>, opts.jobId, admittedAt);
      // Written with the count itself: neither a node reservation nor a job record exists yet, so this is what lets the next
      // admission give the place back when this process dies before either is written.
      setOwn(usage.admission_owners ??= Object.create(null) as Record<string, PlanAdmissionOwner>, opts.jobId, {
        ...(opts.owner ?? currentReservationOwner()), admitted_at: admittedAt,
      });
      if (requestId !== undefined) {
        const entry: AdmittedRequest = { job_id: opts.jobId, ...(opts.requestFingerprint !== undefined ? { fingerprint: opts.requestFingerprint } : {}) };
        setOwn(usage.admitted_request_ids ??= Object.create(null) as Record<string, string | AdmittedRequest>, requestId, entry);
      }
      boundAdmissionBookkeeping(usage);
      const after = evaluatePlanBudget(plan, nowMs);
      return {
        result: {
          allowed: true, already_counted: false, ...(after ? { budget: after } : {}),
          entered_wind_down: after?.state === "wind_down" && budget?.state === "ok",
        },
        changed: true,
      };
    });
  }

  /**
   * Read-only admission probe: what `reservePlanAdmission` would answer now, without counting anything or writing a halt. A
   * wind-down is reported as allowed (the caller's node kind decides). An unreadable plan throws; a missing one is `plan_missing`.
   */
  async checkPlanAdmissionState(planId: string, nowMs: number = Date.now()): Promise<PlanAdmissionResult> {
    assertPlanId(planId);
    const plan = (await this.realDirectoryExists()) ? await this.loadPlanStrict(planId) : undefined;
    if (!plan) return { allowed: false, reason: "plan_missing" };
    const budget = evaluatePlanBudget(plan, nowMs);
    const withBudget = budget ? { budget } : {};
    if (plan.halt_state) return { allowed: false, reason: "plan_halted", halt_state: plan.halt_state, ...withBudget };
    if (budget?.state === "exhausted") {
      return { allowed: false, reason: "budget_exhausted", halt_state: budgetExhaustedHalt(budget, nowMs), budget };
    }
    return { allowed: true, already_counted: false, entered_wind_down: false, ...withBudget };
  }

  /**
   * Gives back an admission whose job never started (it failed before it was queued). Unknown job IDs are ignored. The wall clock
   * moves to the earliest admission that still stands, and a `budget_exhausted` halt that only the given-back job caused (the jobs
   * limit it filled) is lifted. Auto-advance is un-paused only when that halt itself caused the pause (`paused_by_halt`): a pause
   * the user set independently stays.
   */
  async rollbackPlanAdmission(planId: string, jobId: string): Promise<PlanAdmissionRollbackResult> {
    const untouched: PlanAdmissionRollbackResult = { cleared_halt: false, restored_auto_advance: false };
    return this.editPlanLocked<PlanAdmissionRollbackResult>(planId, untouched, (plan) => {
      const released = releaseBudgetAdmission(plan, jobId);
      return released ? { result: released, changed: true } : { result: untouched, changed: false };
    });
  }

  /**
   * Gives back the budget admission of `jobId` when the process that admitted it is proven gone (`lockOwnerIsDead`) and the job
   * never came to exist (the caller verified that it has no `meta.json`): the admission is written before the node reservation and
   * before the job record, so a process that dies right after it leaves a counted job nobody will ever run, and every retry of its
   * `client_request_id` answered with a job that does not exist. Judged under the plan lock. Left alone: an admission without a
   * recorded owner (written before owners were kept), a live or remote owner's, one already counted as finished, and one a node is
   * still queued or running on (the node's own recovery, `rollbackDeadNodeReservation`, gives that one back with the node).
   */
  async rollbackDeadPlanAdmission(planId: string, jobId: string): Promise<DeadAdmissionRollbackResult> {
    const untouched: DeadAdmissionRollbackResult = { released: false, cleared_halt: false, restored_auto_advance: false };
    return this.editPlanLocked<DeadAdmissionRollbackResult>(planId, untouched, (plan) => {
      const usage = plan.budget_usage;
      const owners = usage?.admission_owners;
      const owner = owners !== undefined && Object.hasOwn(owners, jobId) ? owners[jobId] : undefined;
      if (!usage || !owner || !lockOwnerIsDead(owner) || usage.counted_job_ids.includes(jobId)) return { result: untouched, changed: false };
      const heldByNode = Object.values(plan.nodes).some(({ state }) =>
        latestJobId(state) === jobId && (state.status === "queued" || state.status === "running"));
      const released = heldByNode ? undefined : releaseBudgetAdmission(plan, jobId);
      return released ? { result: { released: true, ...released }, changed: true } : { result: untouched, changed: false };
    });
  }

  /**
   * Records what a terminal job used, once per job ID, and runs the circuit breaker: `kill_after_consecutive_failures` failures in
   * a row (a failed or timed-out job whose error is not a throttle; a completed job resets the count; a cancelled job changes
   * nothing) halt the plan, as does a budget that reached 100%. Cost is best effort: a job without a reported cost is counted in
   * `jobs_without_cost` so `cost_coverage` stays truthful.
   */
  async recordPlanTerminalUsage(planId: string, opts: PlanTerminalUsageOptions): Promise<PlanTerminalUsageResult> {
    const idle: PlanTerminalUsageResult = { newly_halted: false, entered_wind_down: false };
    return this.editPlanLocked<PlanTerminalUsageResult>(planId, idle, (plan) => this.applyTerminalUsage(plan, opts));
  }

  /**
   * Commits a job's terminal node state AND its budget/breaker usage in ONE locked read-modify-write, so a crash or a concurrent
   * writer can never observe the node finished but the usage unrecorded (or the reverse). `update` receives the node's state and
   * returns its next state, or undefined to leave it alone (a newer attempt owns the node). Resolves undefined for an absent plan.
   * A skipped node stays skipped: skipping is a terminal operator decision, so a job that reports late (or a replayed
   * settlement) never turns it back into failed or completed. Its usage is still counted, once per job ID.
   */
  async settlePlanNodeTerminal(
    planId: string, subtaskId: string, update: (state: PlanNodeState) => PlanNodeState | undefined, usage: PlanTerminalUsageOptions,
    extraSecrets: string[] = [], interrupted?: InterruptedJobReconcile,
  ): Promise<{ node_updated: boolean; usage: PlanTerminalUsageResult } | undefined> {
    let settled: { node_updated: boolean; usage: PlanTerminalUsageResult } | undefined;
    const stored = await this.updatePlan(planId, (plan) => {
      // An interrupted job gives its review holds back (and fails its node) inside this same transaction as its usage.
      if (interrupted) applyInterruptedJobReconcile(plan, interrupted.record, interrupted.maxRounds);
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      const next = node && node.state.status !== "skipped" ? update(node.state) : undefined;
      if (node && next) node.state = { ...next, updated_at: new Date().toISOString() };
      // A newer attempt is queued on the node: the finished one settles in the state that attempt's reservation would restore.
      else if (node) settleSupersededAttempt(node.state, update);
      settled = { node_updated: Boolean(node && next), usage: this.applyTerminalUsage(plan, usage).result };
    }, extraSecrets, interrupted !== undefined);
    return stored ? settled : undefined;
  }

  /** Counts one terminal job in `plan` (once per job ID) and runs the breaker and the budget halt; the caller holds the plan lock. */
  private applyTerminalUsage(
    plan: PersistedPlanRecord, opts: PlanTerminalUsageOptions,
  ): { result: PlanTerminalUsageResult; changed: boolean } {
      // Sampled inside the ledger lock the caller holds.
      const nowMs = opts.nowMs ?? Date.now();
      const before = evaluatePlanBudget(plan, nowMs);
      const current = (): PlanTerminalUsageResult => ({
        ...(before ? { budget: before } : {}), ...(plan.halt_state ? { halt_state: plan.halt_state } : {}),
        newly_halted: false, entered_wind_down: false,
      });
      const tracked = plan.budget_policy !== undefined || (plan.kill_after_consecutive_failures ?? 0) > 0;
      if (!tracked || !TERMINAL_STATUSES.has(opts.status)) return { result: current(), changed: false };
      const usage = plan.budget_usage ??= emptyBudgetUsage();
      if (usage.counted_job_ids.includes(opts.jobId)) return { result: current(), changed: false };
      usage.counted_job_ids = appendBounded(usage.counted_job_ids, opts.jobId, MAX_BUDGET_JOB_IDS);
      // A counted job ran: its admission is spent for good, and nothing is left for an owner to prove.
      if (usage.admission_owners !== undefined) delete usage.admission_owners[opts.jobId];
      if (typeof opts.outputTokens === "number" && Number.isFinite(opts.outputTokens) && opts.outputTokens >= 0) {
        usage.output_tokens = addOutputTokens(usage.output_tokens, opts.outputTokens);
        usage.jobs_with_output_tokens = (usage.jobs_with_output_tokens ?? 0) + 1;
      } else {
        usage.jobs_without_output_tokens = (usage.jobs_without_output_tokens ?? 0) + 1;
      }
      if (typeof opts.costUsd === "number" && Number.isFinite(opts.costUsd) && opts.costUsd >= 0) {
        // Exact integer microdollars: ten jobs of 0.1 against a cap of 1 sum to 1, never to 0.9999999999999999.
        usage.cost_usd = addCostUsd(usage.cost_usd, opts.costUsd);
        usage.jobs_with_cost += 1;
      } else {
        usage.jobs_without_cost += 1;
      }
      if (opts.status === "completed") {
        usage.consecutive_failures = 0;
        usage.recent_failure_job_ids = [];
      } else if ((opts.status === "failed" || opts.status === "timed_out") &&
        (opts.errorCode === undefined || opts.errorCode === "" || !THROTTLE_ERROR_CODES.has(opts.errorCode))) {
        usage.consecutive_failures += 1;
        usage.recent_failure_job_ids = appendBounded(usage.recent_failure_job_ids, opts.jobId, MAX_RECENT_FAILURE_JOB_IDS);
      }
      let newlyHalted = false;
      const threshold = plan.kill_after_consecutive_failures;
      if (threshold !== undefined && threshold > 0 && usage.consecutive_failures >= threshold && !plan.halt_state) {
        haltPlan(plan, {
          reason: "consecutive_failures",
          message: `Plan halted: ${usage.consecutive_failures} consecutive job failures reached the threshold of ${threshold}; ` +
            "no new work is started until the user decides how to continue.",
          threshold, count: usage.consecutive_failures, failing_job_ids: [...usage.recent_failure_job_ids],
          halted_at: new Date(nowMs).toISOString(), next_step: "ask_user",
        });
        newlyHalted = true;
      }
      const after = evaluatePlanBudget(plan, nowMs);
      if (after?.state === "exhausted" && !plan.halt_state) {
        haltPlan(plan, budgetExhaustedHalt(after, nowMs));
        newlyHalted = true;
      }
      return {
        result: {
          ...(after ? { budget: after } : {}), ...(plan.halt_state ? { halt_state: plan.halt_state } : {}),
          newly_halted: newlyHalted, entered_wind_down: before?.state === "ok" && after?.state === "wind_down",
        },
        changed: true,
      };
  }

  /**
   * Records the verification status of one write node, which takes it out of `plan_progress.unverified`; `undefined` clears it.
   * Returns whether the node exists and was written. With `expectedJobId` / `expectedCommit` the write is conditional under the
   * ledger lock: a node whose latest attempt or captured commit is no longer the verified one (a missing captured commit included)
   * is left alone (returns false), so a slow verification can never stamp a newer attempt.
   */
  async recordNodeVerification(
    planId: string, subtaskId: string, status: VerificationEvidence["status"] | undefined, guard: NodeVerificationGuard = {},
  ): Promise<boolean> {
    return this.editPlanLocked(planId, false, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return { result: false, changed: false };
      if (guard.expectedJobId !== undefined && latestJobId(node.state) !== guard.expectedJobId) return { result: false, changed: false };
      // Strict: a node that never captured a commit (or lost it) is not the attempt that was verified either.
      if (guard.expectedCommit !== undefined && node.state.captured_commit !== guard.expectedCommit) {
        return { result: false, changed: false };
      }
      // A newer evidence record of this attempt already holds the status: a late-landing older one must not overwrite it.
      if (guard.recordedAt !== undefined && node.state.verification_recorded_at !== undefined) {
        const incoming = Date.parse(guard.recordedAt);
        const current = Date.parse(node.state.verification_recorded_at);
        if (Number.isFinite(incoming) && Number.isFinite(current) && current > incoming) return { result: false, changed: false };
      }
      const { verification_status: _previous, verification_recorded_at: _previousAt, ...rest } = node.state;
      node.state = {
        ...rest,
        ...(status !== undefined ? { verification_status: status, ...(guard.recordedAt !== undefined ? { verification_recorded_at: guard.recordedAt } : {}) } : {}),
        updated_at: new Date().toISOString(),
      };
      return { result: true, changed: true };
    });
  }

  /** Drops a node's recorded verification status (its evidence no longer applies); same guard as `recordNodeVerification`. */
  async clearNodeVerification(planId: string, subtaskId: string, guard: NodeVerificationGuard = {}): Promise<boolean> {
    return this.recordNodeVerification(planId, subtaskId, undefined, guard);
  }

  /** Attaches verification evidence to one recorded integration; apply later checks it against the staged candidate. Returns whether the integration exists. */
  async recordIntegrationVerification(planId: string, integrationId: string, verification: VerificationEvidence): Promise<boolean> {
    const evidence = structuredClone(verification);
    return this.editPlanLocked(planId, false, (plan) => {
      const entry = plan.integrations?.find((integration) => integration.integration_id === integrationId);
      if (!entry) return { result: false, changed: false };
      entry.verification = evidence;
      return { result: true, changed: true };
    });
  }

  /**
   * Removes expired plans (past `expires_at` or older than `retentionDays`), then the oldest ones while the ledger exceeds
   * `maxTotalBytes`. `activePlanIds` are never removed. A plan whose `context_id` is in `activeContextIds` (its task still has
   * recent jobs) never counts as expired, so a multi-hour workstream keeps its plan and review-round state; it can still be
   * removed under the size cap like any other plan. With `contextScanComplete: false` (the scan behind `activeContextIds` could not
   * read every job), no plan with a `context_id` counts as expired at all: an unknown context is never judged idle.
   */
  async pruneOldPlans(opts: {
    retentionDays: number; maxTotalBytes: number; activePlanIds?: ReadonlySet<string>; activeContextIds?: ReadonlySet<string>;
    contextScanComplete?: boolean; now?: number;
  }): Promise<{ removed: number; freedBytes: number }> {
    const now = opts.now ?? Date.now();
    const candidates: Array<{ id: string; info: Stats; date: number; expired: boolean; journalBytes: number }> = [];
    let totalBytes = 0;
    let removed = 0;
    let freedBytes = 0;
    const activeIds = new Set(Array.from(opts.activePlanIds ?? [], (id) => id.toLowerCase()));
    // The event journals count against the ledger's byte budget like the plans they belong to.
    const eventsDir = join(this.plansDir, PLAN_EVENTS_DIR_NAME);
    const journalDirectory = await isRealDirectory(eventsDir).catch(() => false);
    for await (const id of this.planIds()) {
      const info = await lstat(this.filePath(id)).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (!info?.isFile()) continue;
      const journalBytes = journalDirectory ? await regularFileSize(join(eventsDir, id + PLAN_EVENTS_SUFFIX)) : 0;
      totalBytes += info.size + journalBytes;
      if (activeIds.has(id.toLowerCase())) continue;
      const plan = await this.loadPlan(id);
      const date = planTimestamp(plan, info.mtimeMs);
      const contextActive = plan?.context_id !== undefined &&
        (opts.contextScanComplete === false || opts.activeContextIds?.has(plan.context_id) === true);
      const expired = !contextActive && ((timestamp(plan?.expires_at) ?? Infinity) <= now ||
        (opts.retentionDays > 0 && now - date > opts.retentionDays * DAY_MS));
      candidates.push({ id, date, info, expired, journalBytes });
    }
    candidates.sort((a, b) => Number(b.expired) - Number(a.expired) || a.date - b.date || a.id.localeCompare(b.id));
    for (const { id, info, expired, journalBytes } of candidates) {
      if (!expired && !(opts.maxTotalBytes > 0 && totalBytes > opts.maxTotalBytes)) break;
      await this.serialize(id, async () => {
        if (!(await this.realDirectoryExists()) || opts.activePlanIds?.has(id)) return;
        // Locked like a write, so another process cannot save between the version check and the deletion.
        await this.withPlanLock(id, async () => {
          try {
            const path = this.filePath(id);
            const current = await lstat(path);
            // A save after the scan supersedes the deletion decision.
            if (!current.isFile() || !sameFileVersion(info, current)) return;
            await unlink(path);
          } catch (error) {
            if (missing(error)) return;
            throw error;
          }
          // The plan's event log has no use without the plan; removing it is best effort and never fails the prune.
          const removedJournalBytes = await this.removeJournal(id).catch(() => 0);
          removed++;
          freedBytes += info.size + removedJournalBytes;
          totalBytes -= info.size + Math.max(journalBytes, removedJournalBytes);
        });
      });
    }
    freedBytes += await this.pruneOrphanJournals();
    return { removed, freedBytes };
  }

  /**
   * Deletes one plan's journal under the journal lock; only a regular file inside a real (non-symlink) events directory is ever
   * unlinked. Returns the bytes freed (0 when there was nothing to delete).
   */
  private async removeJournal(planId: string): Promise<number> {
    const eventsDir = join(this.plansDir, PLAN_EVENTS_DIR_NAME);
    if (!(await isRealDirectory(eventsDir))) return 0;
    return withPlanEventsLock(this.plansDir, planId, this.lockWaitMs, async () => {
      // Revalidated under the lock, before the lstat and the unlink: either directory may have been swapped for a symlink while
      // this call waited for the lock. A swapped directory means nothing is touched.
      if (!(await this.realDirectoryExists()) || !(await isRealDirectory(eventsDir))) return 0;
      const path = join(eventsDir, planId + PLAN_EVENTS_SUFFIX);
      const info = await lstat(path).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (!info?.isFile()) return 0;
      await unlink(path).catch((error: unknown) => {
        if (!missing(error)) throw error;
      });
      return info.size;
    });
  }

  /** Removes `<events>/<id>.jsonl` files whose plan record no longer exists (a plan deleted by hand or by an older prune). */
  private async pruneOrphanJournals(): Promise<number> {
    const eventsDir = join(this.plansDir, PLAN_EVENTS_DIR_NAME);
    let names: string[];
    try {
      if (!(await this.realDirectoryExists()) || !(await isRealDirectory(eventsDir))) return 0;
      names = await readdir(eventsDir);
    } catch (error) {
      if (missing(error)) return 0;
      throw error;
    }
    let freed = 0;
    for (const name of names) {
      if (!name.endsWith(PLAN_EVENTS_SUFFIX)) continue;
      const id = name.slice(0, -PLAN_EVENTS_SUFFIX.length);
      if (!SAFE_PLAN_ID.test(id)) continue;
      const planExists = await lstat(this.filePath(id)).then(() => true, (error: unknown) => {
        if (missing(error)) return false;
        throw error;
      });
      if (planExists) continue;
      freed += await this.serialize(id, () => this.removeJournalIfOrphan(id)).catch(() => 0);
    }
    return freed;
  }

  /** Re-checks under the plan lock that the plan is still absent (it may have been saved since the scan), then removes its journal. */
  private async removeJournalIfOrphan(planId: string): Promise<number> {
    return this.withPlanLock(planId, async () => {
      const stillMissing = await lstat(this.filePath(planId)).then(() => false, (error: unknown) => {
        if (missing(error)) return true;
        throw error;
      });
      return stillMissing ? this.removeJournal(planId) : 0;
    });
  }
}

function latestJobId(state: PlanNodeState): string | undefined {
  return state.latest_job_id ?? state.job_ids?.at(-1);
}

function markJobs(plan: PersistedPlanRecord, jobs: ReadonlySet<string>, patch: PlanNodeState): void {
  const updated_at = new Date().toISOString();
  for (const node of Object.values(plan.nodes)) {
    const jobId = latestJobId(node.state);
    if (jobId !== undefined && jobs.has(jobId)) node.state = { ...node.state, ...patch, updated_at };
  }
}

/** The interrupted job a plan reconciliation gives back: its review holds are released and its node is marked failed. */
export interface InterruptedJobReconcile {
  record: Pick<JobRecord, "job_id" | "plan_id" | "subtask_id" | "finished_at">;
  maxRounds?: number;
}

/**
 * Reconciles one interrupted (orphaned) job inside a plan the caller already holds locked: its review holds go back, and its node is
 * marked failed while the job is still the node's latest attempt. Returns whether anything changed.
 */
function applyInterruptedJobReconcile(
  plan: PersistedPlanRecord, record: InterruptedJobReconcile["record"], maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
): boolean {
  const subtaskId = record.subtask_id;
  const node = subtaskId !== undefined && Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
  if (!node) return false;
  // F9 (R2): a newer attempt replacing the node's latest job never traps the interrupted job's review holds: they are given
  // back before the latest-attempt check (the node itself is left alone). While that newer attempt is only queued on its
  // reservation, the interrupted one fails in the state the reservation would restore, so a rollback never revives it as active.
  if (latestJobId(node.state) !== record.job_id) {
    const superseded = settleSupersededAttempt(node.state, (previous) =>
      latestJobId(previous) === record.job_id && (previous.status === "queued" || previous.status === "running")
        ? { ...previous, status: "failed" } : undefined);
    return releaseJobReviewHolds(plan, record.job_id, maxRounds) || superseded;
  }
  if (node.state.status !== undefined && node.state.status !== "queued" && node.state.status !== "running") return false;
  node.state = { ...node.state, status: "failed", updated_at: record.finished_at ?? new Date().toISOString() };
  releaseJobReviewHolds(plan, record.job_id, maxRounds);
  return true;
}

function upsertIntegration(plan: PersistedPlanRecord, entry: PlanIntegration): void {
  const integrations = plan.integrations ??= [];
  const index = integrations.findIndex((prior) => prior.integration_id === entry.integration_id);
  if (index === -1) {
    integrations.push(entry);
    return;
  }
  // A status update of the same candidate keeps the verification recorded for it; a different candidate starts unverified.
  const prior = integrations[index];
  const keepsVerification = entry.verification === undefined && prior.verification !== undefined &&
    prior.candidate_sha === entry.candidate_sha;
  integrations[index] = keepsVerification ? { ...entry, verification: prior.verification } : entry;
}

/**
 * Records `jobId` as a holder of `versionKey`. A version that was already reserved with no tracked holders first gets the
 * untracked placeholder, so rolling back this job can never remove a version an earlier (committed) admission reserved.
 */
function addHolder(entry: ReviewRoundEntry, versionKey: string, jobId: string, alreadyReserved: boolean): boolean {
  const holders = entry.holders ??= Object.create(null) as Record<string, string[]>;
  const current = Object.hasOwn(holders, versionKey) ? holders[versionKey] : alreadyReserved ? [UNTRACKED_HOLDER] : [];
  if (current.includes(jobId)) return false;
  Object.defineProperty(holders, versionKey, { value: [...current, jobId], enumerable: true, writable: true, configurable: true });
  return true;
}

/**
 * Removes `jobId` from the holders of `versionKey`; the version itself is removed once no holder remains (an untracked placeholder
 * is never removed). Returns true only when the version was removed.
 */
function releaseVersionHolder(entry: ReviewRoundEntry, versionKey: string, jobId: string): boolean {
  const holders = entry.holders && Object.hasOwn(entry.holders, versionKey) ? entry.holders[versionKey] : undefined;
  if (!holders) return false;
  const remaining = holders.filter((holder) => holder !== jobId);
  if (remaining.length > 0) {
    entry.holders![versionKey] = remaining;
    return false;
  }
  delete entry.holders![versionKey];
  if (Object.keys(entry.holders!).length === 0) delete entry.holders;
  entry.versions = entry.versions.filter((version) => version !== versionKey);
  return true;
}

/**
 * `refused` records that a new version was turned away because every round was spent. A round that was only held for a
 * reservation that has now been given back never really spent the budget: the flag is recomputed from the rounds that remain,
 * so a rolled-back reservation cannot leave the artifact out of rounds for good.
 */
function clearRefusedBelowCap(plan: PersistedPlanRecord, entry: ReviewRoundEntry, maxRounds: number): void {
  if (entry.refused === true && entry.versions.length < effectiveRoundCap(plan, maxRounds)) delete entry.refused;
}

/** F15: gives back every review-round hold `jobId` (an interrupted job that recorded no verdict) has on any artifact of `plan`. */
function releaseJobReviewHolds(plan: PersistedPlanRecord, jobId: string, maxRounds: number): boolean {
  let released = false;
  for (const entry of Object.values(plan.review_rounds ?? {})) {
    const held = Object.entries(entry.holders ?? {}).filter(([, holders]) => holders.includes(jobId)).map(([versionKey]) => versionKey);
    let removed = false;
    for (const versionKey of held) removed = releaseVersionHolder(entry, versionKey, jobId) || removed;
    if (removed) clearRefusedBelowCap(plan, entry, maxRounds);
    released ||= removed;
  }
  return released;
}

/**
 * Review rounds the plan's artifacts get: `maxRounds` (`defaults.max_review_rounds`), tightened by the workflow tier's repair
 * allowance (one initial review plus `repair_allowance` repair rounds) when the plan carries a policy.
 */
export function effectiveRoundCap(plan: Pick<PersistedPlanRecord, "workflow_policy">, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS): number {
  const cap = Math.max(1, Math.floor(maxRounds));
  const allowance = plan.workflow_policy?.repair_allowance;
  return allowance === undefined ? cap : Math.min(cap, Math.max(1, Math.floor(allowance) + 1));
}

const versionKeyOf = (seen: ReviewedUpstream): string => [seen.job_id ?? "", seen.result_commit ?? "", seen.artifact_fingerprint ?? ""].join("|");

/**
 * Combined set version key for the cross-deliverable `coherence` review: captures every non-review upstream artifact it read,
 * sorted deterministically, so changing any one deliverable produces a new set version while leaving all unchanged keeps the same key.
 */
export function coherenceSetVersionKey(
  nodes: Readonly<Record<string, PersistedPlanNode>>,
  reviewed: Readonly<Record<string, ReviewedUpstream>>,
): string {
  const pairs: string[] = [];
  for (const [upstreamId, seen] of Object.entries(reviewed)) {
    const upstream = Object.hasOwn(nodes, upstreamId) ? nodes[upstreamId] : undefined;
    if (!upstream || isReviewNode(upstream)) continue;
    pairs.push(`${logicalArtifactId(nodes, upstreamId)}=${versionKeyOf(seen)}`);
  }
  pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `set:${pairs.join(";")}`;
}

/** True when the reviewer's recorded, completed verdict on exactly this artifact version is not an approval. */
function holdsFinalBlockingVerdict(plan: PersistedPlanRecord, reviewerId: string, upstreamId: string | undefined, versionKey: string): boolean {
  const reviewer = Object.hasOwn(plan.nodes, reviewerId) ? plan.nodes[reviewerId] : undefined;
  if (!reviewer || reviewer.state.status !== "completed" || reviewer.state.verdict_decision === undefined ||
    reviewer.state.verdict_decision === "approve") return false;
  const seenByReviewer = reviewer.state.reviewed_upstream ?? {};
  // M14: a cross-deliverable coherence review's final blocking verdict is evaluated against the combined version of the whole set.
  if (reviewerId === COHERENCE_NODE_ID && versionKey.startsWith("set:")) {
    return coherenceSetVersionKey(plan.nodes, seenByReviewer) === versionKey;
  }
  const candidates = upstreamId !== undefined && Object.hasOwn(seenByReviewer, upstreamId) ? [seenByReviewer[upstreamId]] : Object.values(seenByReviewer);
  return candidates.some((seen) => versionKeyOf(seen) === versionKey);
}

export type PlanNextAction = { tool: "orch_run" | "orch_integrate"; args: Record<string, unknown>; reason: string };

export interface PlanProgressSummary {
  plan_id: string;
  total_nodes: number;
  completed_nodes: number;
  running_nodes: number;
  queued_nodes: number;
  failed_nodes: number;
  pending_nodes: number;
  /** Nodes the caller skipped (`orch_cancel` with `skip: true`): terminal, and never counted as completed or approved. */
  skipped_nodes: number;
  /** The skipped nodes' IDs, in plan order. */
  skipped: string[];
  waves: string[][];
  ready: string[];
  blocked: Record<string, string[]>;
  failed_blocking: string[];
  unintegrated: string[];
  unverified: string[];
  stalled_jobs: string[];
  /**
   * Completed reviews whose upstream job or captured commit changed after they were recorded: they approve nothing,
   * block integration and downstream work, and need to run again. Always set by `computePlanProgress`.
   */
  stale_reviews?: string[];
  /**
   * Artifacts whose review rounds hit `defaults.max_review_rounds` while a review still has open blockers or is stale. The
   * server returns REVIEW_EXHAUSTED for them, refuses integration, and never approves on its own: escalate to the user.
   */
  review_exhausted?: string[];
  /** Rounds spent per reviewed artifact; present when any review round was reserved. */
  review_rounds?: Record<string, { round: number; max_rounds: number }>;
  next_actions: PlanNextAction[];
  /** Plan budget position (state, usage, `cost_coverage`); present only when the plan has an active budget limit. */
  budget?: PlanBudgetStatus;
  /** Present once the plan was halted by its circuit breaker or an exhausted budget; the next step is to ask the user. */
  halted?: PlanHaltState;
}

/** Optional evidence `computePlanProgress` and `evaluateNodePrerequisite` cannot read from the plan alone. */
export interface PlanProgressOptions {
  /**
   * Current artifact fingerprint per author subtask, read by the caller (worktree digest or a snapshot tree of the shared
   * checkout). A review whose recorded fingerprint differs is stale. Without an entry, a worktree author's own digest is used.
   */
  currentFingerprints?: Readonly<Record<string, string>>;
  /** `defaults.max_review_rounds`; default 3. */
  maxReviewRounds?: number;
  /**
   * The durable review lineages' exhaustion decision, authoritative over the plan's own round count: artifacts in `tracked` follow
   * their lineage (listed in `exhausted` or not), so `review_exhausted`, `ready` and `next_actions` agree with admission and
   * integration. Artifacts not tracked by a lineage keep the plan's own decision.
   */
  lineageExhaustion?: { tracked: readonly string[]; exhausted: readonly string[] };
  /** Clock for the budget's wall-clock figure; defaults to now. */
  nowMs?: number;
}

/** Whether a dependency lets its dependents start; `blocking` means it can only change by running it again. */
export interface NodePrerequisiteResult {
  satisfied: boolean;
  reason?: string;
  blocking?: boolean;
}

type NodeProgress = { node: PersistedPlanNode; state: PlanNodeState; job?: JobRecord };

function verdictDecision(job: JobRecord | undefined): PlanNodeState["verdict_decision"] {
  const output = job?.result?.structured;
  if (typeof output !== "object" || output === null || !("decision" in output)) return undefined;
  const { decision } = output;
  return decision === "approve" || decision === "request_changes" || decision === "block" ? decision : undefined;
}

function newerJob(a: JobRecord, b: JobRecord): number {
  return (timestamp(a.created_at) ?? 0) - (timestamp(b.created_at) ?? 0) || a.version - b.version ||
    a.job_id.localeCompare(b.job_id);
}

/** Live jobs per node. With no `planId`, a job counts for the subtask it names whatever plan it belongs to. */
function planJobs(
  planId: string | undefined, planNodes: Record<string, PersistedPlanNode>, order: readonly string[],
  jobsById: ReadonlyMap<string, JobRecord> | undefined,
) {
  const byNode = new Map<string, Map<string, JobRecord>>();
  const stalled = new Set<string>();
  const add = (id: string, job: JobRecord) => {
    if (!byNode.has(id)) byNode.set(id, new Map());
    byNode.get(id)!.set(job.job_id, job);
    if ((job.status === "running" || job.status === "queued") && job.stall_signal) stalled.add(job.job_id);
  };
  for (const job of jobsById?.values() ?? []) {
    if ((planId === undefined || job.plan_id === planId) && job.subtask_id !== undefined &&
      Object.hasOwn(planNodes, job.subtask_id)) {
      add(job.subtask_id, job);
    }
  }
  for (const id of order) {
    const state = planNodes[id].state;
    for (const jobId of [...(state.job_ids ?? []), ...(state.latest_job_id ? [state.latest_job_id] : [])]) {
      const job = jobsById?.get(jobId);
      if (job && (job.plan_id === undefined || planId === undefined || job.plan_id === planId) &&
        (job.subtask_id === undefined || job.subtask_id === id)) add(id, job);
    }
  }
  return { byNode, stalled };
}

function overlayNode(node: PersistedPlanNode, jobs: ReadonlyMap<string, JobRecord> | undefined): NodeProgress {
  // A skipped node is terminal: no job of an earlier attempt is ever laid over it.
  if (node.state.status === "skipped") return { node, state: node.state };
  const recordedId = latestJobId(node.state);
  const recorded = recordedId === undefined ? undefined : jobs?.get(recordedId);
  const olderIds = new Set(node.state.job_ids);
  let job = recorded;
  for (const live of jobs?.values() ?? []) {
    if (live.job_id === recordedId || olderIds.has(live.job_id)) continue;
    if (recordedId !== undefined && !recorded &&
      (timestamp(live.created_at) ?? 0) <= (timestamp(node.state.updated_at) ?? 0)) continue;
    if (!job || newerJob(live, job) > 0) job = live;
  }
  if (!job) return { node, state: node.state };
  const saved = recordedId === undefined || job.job_id === recordedId ? node.state : {};
  // A stored verification belongs to the attempt it was recorded for: a different or newer attempt (or a different captured
  // commit) never inherits it, and a job's own verification always wins.
  const sameAttempt = recordedId !== undefined && job.job_id === recordedId;
  const resultCommit = job.worktree?.result_commit;
  const inheritsVerification = sameAttempt &&
    !(saved.captured_commit !== undefined && resultCommit !== undefined && saved.captured_commit !== resultCommit);
  return {
    node, job,
    state: {
      ...saved, latest_job_id: job.job_id, status: job.status, contract: job.result?.contract ?? saved.contract,
      verdict_decision: verdictDecision(job) ?? saved.verdict_decision,
      verification_status: job.verification?.status ?? (inheritsVerification ? saved.verification_status : undefined),
      integrated: saved.integrated || job.worktree?.integrated,
    },
  };
}

/** Every node of a plan with its live job (if any) laid over the persisted state. */
function overlayNodes(
  planId: string | undefined, planNodes: Record<string, PersistedPlanNode>, order: readonly string[],
  jobsById: ReadonlyMap<string, JobRecord> | undefined,
) {
  const { byNode, stalled } = planJobs(planId, planNodes, order, jobsById);
  const nodes = new Map(order.map((id) => [id, overlayNode(planNodes[id], byNode.get(id))]));
  return { nodes, stalled };
}

function dependencyFailure(id: string, state: PlanNodeState): string[] {
  const reasons: string[] = [];
  if (state.status && FAILED_STATUSES.has(state.status)) reasons.push(`Dependency ${id} ${state.status}.`);
  if (state.contract === "invalid") reasons.push(`Dependency ${id} has an invalid contract.`);
  if (state.verdict_decision && state.verdict_decision !== "approve") {
    reasons.push(`Dependency ${id} returned verdict ${state.verdict_decision}.`);
  }
  return reasons;
}

/** The commit an attempt's worktree result was captured into: the live job's, else the persisted one. */
function artifactCommit({ state, job }: NodeProgress): string | undefined {
  return job?.worktree?.result_commit ?? state.captured_commit;
}

/**
 * Why a completed review's recorded approval no longer holds: an upstream it named is gone, or that upstream's latest
 * job or captured commit differs from the one the review saw. A recorded commit that can no longer be confirmed counts
 * as changed, so an approval is never trusted on missing evidence.
 */
function staleReviewReason(
  id: string, review: NodeProgress, nodes: ReadonlyMap<string, NodeProgress>, fingerprints?: PlanProgressOptions["currentFingerprints"],
): string | undefined {
  const reviewed = review.state.reviewed_upstream;
  if (review.state.status !== "completed" || !reviewed) return undefined;
  for (const [upstreamId, seen] of Object.entries(reviewed)) {
    const upstream = nodes.get(upstreamId);
    if (!upstream) return `Review ${id} approved ${upstreamId}, which is no longer in the plan; re-run the review.`;
    if (seen.job_id !== undefined && seen.job_id !== latestJobId(upstream.state)) {
      return `Review ${id} saw an earlier attempt of ${upstreamId}; re-run the review.`;
    }
    if (seen.result_commit !== undefined && seen.result_commit !== artifactCommit(upstream)) {
      return `Review ${id} saw an earlier artifact of ${upstreamId}; re-run the review.`;
    }
    // The artifact itself changed after the verdict (an edit by a worker, a repair or the host). A caller that supplies
    // fingerprints is asking for the verifying check, so a recorded fingerprint that cannot be re-read fails closed: an
    // approval is never trusted on missing evidence. A sync caller without fingerprints (a shared checkout it cannot read) claims nothing.
    const current = currentFingerprint(upstreamId, upstream, fingerprints, seen.artifact_fingerprint);
    if (seen.artifact_fingerprint !== undefined && current === undefined && fingerprints !== undefined) {
      return `Review ${id} approved ${upstreamId} at a fingerprint that can no longer be re-read, so the approval cannot be verified; re-run the review.`;
    }
    if (seen.artifact_fingerprint !== undefined && current !== undefined && seen.artifact_fingerprint !== current) {
      return `Review ${id} approved an earlier state of ${upstreamId}, which was edited after the verdict; re-run the review.`;
    }
  }
  return undefined;
}

const SCOPED_FINGERPRINT_VALUE = /^s1:[a-f0-9]{64}$/;

/**
 * Key of a caller-supplied current fingerprint in ONE scheme (`s1` scoped, or `legacy` whole-tree) of an author: each recorded
 * review is compared in its own scheme, so a legacy reviewer of an upstream never forces a valid `s1:` approval of the same
 * upstream onto whole-tree comparison (or the other way round).
 */
export function fingerprintSchemeKey(upstreamId: string, recordedFingerprint: string): string {
  return `${upstreamId}\u0000${SCOPED_FINGERPRINT_VALUE.test(recordedFingerprint) ? "s1" : "legacy"}`;
}

/**
 * The artifact fingerprint of an author node right now, in the scheme of `recorded` when the caller supplied that scheme; else
 * the caller-supplied one, else its captured worktree digest.
 */
function currentFingerprint(
  id: string, progress: NodeProgress, fingerprints: PlanProgressOptions["currentFingerprints"], recorded?: string,
): string | undefined {
  if (fingerprints !== undefined && recorded !== undefined) {
    const schemed = fingerprintSchemeKey(id, recorded);
    if (Object.hasOwn(fingerprints, schemed)) return fingerprints[schemed];
  }
  if (fingerprints !== undefined && Object.hasOwn(fingerprints, id)) return fingerprints[id];
  return progress.job?.worktree?.artifact_digest ?? progress.state.artifact_digest;
}

function staleReviews(
  nodes: ReadonlyMap<string, NodeProgress>, fingerprints?: PlanProgressOptions["currentFingerprints"],
): Map<string, string> {
  const stale = new Map<string, string>();
  for (const [id, progress] of nodes) {
    const reason = staleReviewReason(id, progress, nodes, fingerprints);
    if (reason !== undefined) stale.set(id, reason);
  }
  return stale;
}

/**
 * The single prerequisite gate: a dependency is satisfied only when it completed, its declared contract is valid, a
 * `verdict` output approved, and the upstream jobs and commits a recorded review saw are still current.
 */
function prerequisiteOf(
  id: string, nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>,
): NodePrerequisiteResult {
  const dependency = nodes.get(id);
  if (!dependency) return { satisfied: false, reason: `Dependency ${id} is missing.`, blocking: true };
  const { node, state } = dependency;
  const failures = dependencyFailure(id, state);
  if (failures.length > 0) return { satisfied: false, reason: failures.join(" "), blocking: true };
  // A skipped node never stands in for a completed dependency, an approval or a quorum member.
  if (state.status === "skipped") return { satisfied: false, reason: `Dependency ${id} was skipped.`, blocking: false };
  if (state.status !== "completed") {
    return { satisfied: false, reason: `Dependency ${id} is ${state.status ?? "pending"}.`, blocking: false };
  }
  if (node.output !== undefined && state.contract !== "valid") {
    return state.contract === "missing"
      ? { satisfied: false, reason: `Dependency ${id} returned no ${node.output} contract.`, blocking: true }
      : { satisfied: false, reason: `Dependency ${id} has no validated ${node.output} contract yet.`, blocking: false };
  }
  if (node.output === "verdict" && state.verdict_decision !== "approve") {
    return { satisfied: false, reason: `Dependency ${id} has no recorded approve verdict.`, blocking: false };
  }
  const staleReason = stale.get(id);
  if (staleReason !== undefined) return { satisfied: false, reason: staleReason, blocking: false };
  return { satisfied: true };
}

/** The prerequisite of one edge: an evidence-only edge to a verdict needs a completed valid verdict, any other edge the full gate. */
function edgePrerequisiteOf(
  item: PersistedPlanNode, dependency: string, nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>,
): NodePrerequisiteResult {
  const producer = nodes.get(dependency);
  return producer && isEvidenceOnlyEdge(item, dependency, producer.node) ? evidencePrerequisiteOf(dependency, nodes) : prerequisiteOf(dependency, nodes, stale);
}

/**
 * Whether dependency `node` lets its dependents start, judged on its persisted state with any live job from `jobsById`
 * laid over it (pass `opts.planId` so jobs of other plans with the same subtask ID are ignored). `allNodes` supplies the
 * upstream nodes a review recorded, to detect a stale approval. It is the same gate `computePlanProgress` applies.
 */
export function evaluateNodePrerequisite(
  node: PersistedPlanNode,
  allNodes: Record<string, PersistedPlanNode>,
  jobsById?: ReadonlyMap<string, JobRecord>,
  opts: { planId?: string; currentFingerprints?: PlanProgressOptions["currentFingerprints"] } = {},
): NodePrerequisiteResult {
  const planNodes: Record<string, PersistedPlanNode> = Object.create(null);
  for (const id of Object.keys(allNodes)) planNodes[id] = allNodes[id];
  planNodes[node.id] = node;
  const { nodes } = overlayNodes(opts.planId, planNodes, Object.keys(planNodes), jobsById);
  const reason = staleReviewReason(node.id, nodes.get(node.id)!, nodes, opts.currentFingerprints);
  return prerequisiteOf(node.id, nodes, reason === undefined ? new Map() : new Map([[node.id, reason]]));
}

/**
 * Whether an `inputs`-only edge can feed a dependent as evidence: the producer completed with a usable contract. Unlike
 * `evaluateNodePrerequisite`, a verdict of `request_changes` or `block` is fine here (a repair or delta review reads it) and a
 * stale approval does not matter: evidence is never an approval. Edges that gate (`depends_on`, `cwd_from`) still use the approval gate.
 */
export function evaluateEvidencePrerequisite(
  node: PersistedPlanNode,
  allNodes: Record<string, PersistedPlanNode>,
  jobsById?: ReadonlyMap<string, JobRecord>,
  opts: { planId?: string } = {},
): NodePrerequisiteResult {
  const planNodes: Record<string, PersistedPlanNode> = Object.create(null);
  for (const id of Object.keys(allNodes)) planNodes[id] = allNodes[id];
  planNodes[node.id] = node;
  const { nodes } = overlayNodes(opts.planId, planNodes, Object.keys(planNodes), jobsById);
  return evidencePrerequisiteOf(node.id, nodes);
}

function evidencePrerequisiteOf(id: string, nodes: ReadonlyMap<string, NodeProgress>): NodePrerequisiteResult {
  const { node, state } = nodes.get(id)!;
  if (state.status && FAILED_STATUSES.has(state.status)) {
    return { satisfied: false, reason: `Dependency ${node.id} ${state.status}.`, blocking: true };
  }
  if (state.status === "skipped") return { satisfied: false, reason: `Dependency ${node.id} was skipped.`, blocking: false };
  if (state.status !== "completed") {
    return { satisfied: false, reason: `Dependency ${node.id} is ${state.status ?? "pending"}.`, blocking: false };
  }
  if (node.output !== undefined && state.contract !== "valid") {
    return state.contract === "missing" || state.contract === "invalid"
      ? { satisfied: false, reason: `Dependency ${node.id} returned no valid ${node.output} contract.`, blocking: true }
      : { satisfied: false, reason: `Dependency ${node.id} has no validated ${node.output} contract yet.`, blocking: false };
  }
  return { satisfied: true };
}

/**
 * Whether the edge from a subtask to its producer `dependency` is evidence only, never an approval gate: the producer outputs a
 * verdict and either the planner marked the edge (`evidence_only_inputs`: those edges also sit in `depends_on`, the effective
 * DAG) or no gating edge (`depends_on`, `cwd_from`, judged candidates) names it. A repair or delta re-review reads a
 * request_changes verdict through such an edge.
 */
export function isEvidenceOnlyEdge(
  item: Pick<PersistedPlanNode, "depends_on" | "cwd_from" | "judge_candidates" | "evidence_only_inputs">,
  dependency: string, producer: Pick<PersistedPlanNode, "output"> | undefined,
): boolean {
  if (producer?.output !== "verdict") return false;
  if (item.evidence_only_inputs?.includes(dependency)) return true;
  const gating = new Set([...(item.depends_on ?? []), ...(item.cwd_from ? [item.cwd_from] : []), ...(item.judge_candidates ?? [])]);
  return !gating.has(dependency);
}

/** Every producer a node reads from: `depends_on`, `inputs`, `cwd_from` and judged candidates. */
function producersOf(node: Pick<PersistedPlanNode, "depends_on" | "inputs" | "cwd_from" | "judge_candidates">): string[] {
  return [...new Set([
    ...(node.depends_on ?? []), ...(node.inputs ?? []).map(({ from }) => from),
    ...(node.cwd_from ? [node.cwd_from] : []), ...(node.judge_candidates ?? []),
  ])];
}

/**
 * The stale review (one of `stale`) that still gates a node reading from `dependency`: `dependency` itself or any ancestor reached
 * through APPROVAL edges only. An evidence-only edge (a repair or delta re-review reading a request_changes verdict) is never
 * crossed, so the original verdict behind it cannot demand a fresh approval downstream. Both `computePlanProgress` and the runner's
 * admission use this one walk, so "ready" and "may start" always agree.
 */
export function staleGatingAncestor(
  nodes: Readonly<Record<string, PersistedPlanNode>>, dependency: string, stale: ReadonlySet<string>,
): string | undefined {
  const pending = [dependency];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (stale.has(id)) return id;
    if (visited.has(id) || !Object.hasOwn(nodes, id)) continue;
    visited.add(id);
    const node = nodes[id];
    for (const producer of producersOf(node)) {
      const producerNode = Object.hasOwn(nodes, producer) ? nodes[producer] : undefined;
      if (!isEvidenceOnlyEdge(node, producer, producerNode)) pending.push(producer);
    }
  }
  return undefined;
}

function visitDependencies(
  start: string, edges: ReadonlyMap<string, readonly string[]>, visit: (id: string) => void,
): void {
  const seen = new Set([start]);
  const remaining = [...(edges.get(start) ?? [])];
  while (remaining.length > 0) {
    const id = remaining.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    visit(id);
    for (const next of edges.get(id) ?? []) if (!seen.has(next)) remaining.push(next);
  }
}

/**
 * A review can gate integration either by reviewing the change or by approving a prerequisite. A stale review gates
 * exactly like one that has not approved yet.
 */
function reviewBlockedNodes(nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>): Set<string> {
  const ancestors = new Map<string, readonly string[]>();
  const descendants = new Map<string, string[]>();
  for (const [id, { node }] of nodes) {
    ancestors.set(id, node.depends_on ?? []);
    for (const dep of node.depends_on ?? []) {
      if (!descendants.has(dep)) descendants.set(dep, []);
      descendants.get(dep)!.push(id);
    }
  }
  const blocked = new Set<string>();
  for (const [id, { node, state }] of nodes) {
    // Only an optional leaf outside every integration gate can be skipped: it approves nothing and gates nothing.
    if (state.status === "skipped") continue;
    const isStale = stale.has(id);
    const needsVerdict = node.output === "verdict" || state.verdict_decision !== undefined;
    if (!isStale && !needsVerdict && (node.mode !== "readonly" || getRoleDefinition(node.task_type)?.category !== "review")) continue;
    if (!isStale && state.status === "completed" && dependencyFailure(id, state).length === 0 &&
      (!needsVerdict || state.verdict_decision === "approve")) continue;
    blocked.add(id);
    visitDependencies(id, ancestors, (related) => blocked.add(related));
    visitDependencies(id, descendants, (related) => blocked.add(related));
  }
  return blocked;
}

/** Changes to integrate: live worktree evidence, a staged or conflicting integration, or persisted capture evidence. */
function holdsChanges(
  state: PlanNodeState, job: JobRecord | undefined, integration: PlanIntegration["status"] | undefined,
): boolean {
  const worktree = job?.worktree;
  const persisted = state.has_changes ?? (state.captured_commit !== undefined ? true : undefined);
  return persisted === true || worktree?.dirty === true || (worktree?.changed_files?.length ?? 0) > 0 ||
    (worktree?.result_commit !== undefined && worktree.result_commit !== worktree.base_commit) ||
    integration === "staged" || integration === "conflict";
}

function runAction(plan: PersistedPlanRecord, id: string, node: PersistedPlanNode, reason: string): PlanNextAction {
  return {
    tool: "orch_run",
    args: {
      plan_id: plan.plan_id, subtask_id: id, async: true, prompt: node.prompt?.trim() ? node.prompt : node.title,
      ...(plan.cwd !== undefined ? { cwd: plan.cwd } : {}),
    },
    reason,
  };
}

/** A node that reviews or judges other work (the nodes whose rounds are counted). */
export function isReviewNode(node: Pick<PersistedPlanNode, "output" | "mode" | "task_type">): boolean {
  return node.output === "verdict" || (node.mode === "readonly" && getRoleDefinition(node.task_type)?.category === "review");
}

/** A blind tournament judge node. */
export function isJudgeNode(node: Pick<PersistedPlanNode, "output" | "is_judge">): boolean {
  return node.output === "judge" || node.is_judge === true;
}

/**
 * The candidates a judge node decides between: its declared `judge_candidates`, or (a hand-built plan without them) the write
 * candidates it directly depends on.
 */
export function judgedCandidatesOf(
  nodes: Readonly<Record<string, PersistedPlanNode>>, judge: Pick<PersistedPlanNode, "judge_candidates" | "depends_on">,
): string[] {
  if (judge.judge_candidates !== undefined) return [...judge.judge_candidates];
  return (judge.depends_on ?? []).filter((id) =>
    Object.hasOwn(nodes, id) && nodes[id].mode === "write" && nodes[id].candidate_index !== undefined);
}

/** Every producer of `start`, direct or transitive, over all producer edges (`producersOf`); `start` itself is not included. */
function producerClosure(nodes: Readonly<Record<string, PersistedPlanNode>>, start: string): Set<string> {
  const closure = new Set<string>();
  const pending = Object.hasOwn(nodes, start) ? producersOf(nodes[start]) : [];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === start || closure.has(id)) continue;
    closure.add(id);
    if (Object.hasOwn(nodes, id)) pending.push(...producersOf(nodes[id]));
  }
  return closure;
}

/**
 * The integration gates of every write node, derived from the plan's nodes alone, so the same nodes always yield the same
 * manifest. A review, verdict or judge node gates a writer when one is a producer of the other, directly or transitively (the
 * review inspects the writer's result, or the writer builds on what the review approved). Lists follow `nodeOrder`, and a node
 * saved as `optional` never appears in them.
 */
export function deriveIntegrationGates(
  nodes: Readonly<Record<string, PersistedPlanNode>>, nodeOrder: readonly string[],
): IntegrationGatesManifest {
  const ids = nodeOrder.filter((id) => Object.hasOwn(nodes, id));
  const closures = new Map(ids.map((id) => [id, producerClosure(nodes, id)]));
  const connected = (a: string, b: string): boolean => closures.get(a)!.has(b) || closures.get(b)!.has(a);
  // An optional node is a readonly leaf nothing waits for: its failure or absence never gates a writer's integration.
  const gating = ids.filter((id) => nodes[id].optional !== true);
  const judges = gating.filter((id) => isJudgeNode(nodes[id]));
  const reviews = gating.filter((id) => !isJudgeNode(nodes[id]) && isReviewNode(nodes[id]));
  const byWriter: Array<[string, WriterIntegrationGates]> = [];
  for (const id of ids) {
    const node = nodes[id];
    if (node.mode !== "write") continue;
    const isCandidate = node.tournament_group !== undefined || node.candidate_index !== undefined;
    byWriter.push([id, {
      required_reviews: reviews.filter((review) => review !== id && connected(review, id)),
      required_judges: judges.filter((judge) => judge !== id && connected(judge, id)),
      // A candidate saved without its group name still belongs to the group its ID names (`<group>@<n>`).
      ...(isCandidate ? { tournament_group: node.tournament_group ?? id.replace(/@\d+$/, "") } : {}),
    }]);
  }
  // Subtask IDs are opaque keys (including JavaScript property names): `Object.fromEntries` defines each as an own property.
  return { version: 1, by_writer: Object.fromEntries(byWriter) };
}

/**
 * The gates integration enforces for a plan: the persisted manifest united with the gates its current nodes derive. The union
 * only ever adds gates: a node dropped from the ledger stays required through the manifest, and a review added to the ledger
 * later gates as well. A plan saved before the manifest existed is gated by its derived gates alone.
 */
export function effectiveIntegrationGates(
  plan: Pick<PersistedPlanRecord, "nodes" | "node_order" | "integration_gates">,
): IntegrationGatesManifest {
  const derived = deriveIntegrationGates(plan.nodes, plan.node_order);
  const persisted = plan.integration_gates;
  if (persisted === undefined) return derived;
  const writers = [...new Set([...Object.keys(persisted.by_writer), ...Object.keys(derived.by_writer)])];
  const union = (a: readonly string[] = [], b: readonly string[] = []): string[] => [...new Set([...a, ...b])];
  return {
    version: 1,
    by_writer: Object.fromEntries(writers.map((id): [string, WriterIntegrationGates] => {
      const saved = Object.hasOwn(persisted.by_writer, id) ? persisted.by_writer[id] : undefined;
      const current = Object.hasOwn(derived.by_writer, id) ? derived.by_writer[id] : undefined;
      const group = saved?.tournament_group ?? current?.tournament_group;
      return [id, {
        required_reviews: union(saved?.required_reviews, current?.required_reviews),
        required_judges: union(saved?.required_judges, current?.required_judges),
        ...(group !== undefined ? { tournament_group: group } : {}),
      }];
    })),
  };
}

const MAX_ARTIFACT_CHAIN = 16;

/**
 * The write producers a review node reviews: its direct write upstreams, plus those behind readonly intermediaries or earlier
 * reviews, walking every producer edge (`depends_on`, `inputs`, `cwd_from`, judged candidates) transitively, exactly like the
 * runner's admission, so `ready`, stale-review reruns and integration suggestions agree with what admission would refuse.
 * Bounded naturally by the plan's own node count via `visited` (O(V + E)), so valid chains of any length are resolved completely.
 */
export function reviewedWriteProducers(nodes: Readonly<Record<string, PersistedPlanNode>>, reviewId: string): string[] {
  const start = Object.hasOwn(nodes, reviewId) ? nodes[reviewId] : undefined;
  if (!start) return [];
  const producers: string[] = [];
  const pending = [...producersOf(start)];
  const visited = new Set<string>([reviewId]);
  for (let next = 0; next < pending.length; next++) {
    const id = pending[next];
    if (visited.has(id) || !Object.hasOwn(nodes, id)) continue;
    visited.add(id);
    const node = nodes[id];
    if (node.mode !== "write" || isReviewNode(node)) {
      pending.push(...producersOf(node));
      continue;
    }
    producers.push(id);
  }
  return producers;
}

/**
 * The logical artifact a node belongs to. A repair node that depends on review nodes continues the artifact those reviews
 * checked, so every review round of one change (author, repair, repair again) shares one round budget under the author's ID.
 */
export function logicalArtifactId(nodes: Readonly<Record<string, PersistedPlanNode>>, id: string): string {
  let current = id;
  for (let step = 0; step < MAX_ARTIFACT_CHAIN; step++) {
    const node = Object.hasOwn(nodes, current) ? nodes[current] : undefined;
    if (!node || isReviewNode(node)) return current;
    const reviewed = (node.depends_on ?? []).flatMap((dep) => {
      const review = Object.hasOwn(nodes, dep) ? nodes[dep] : undefined;
      if (!review || !isReviewNode(review)) return [];
      return (review.depends_on ?? []).filter((upstream) => Object.hasOwn(nodes, upstream) && !isReviewNode(nodes[upstream]) &&
        upstream !== current);
    });
    if (reviewed.length === 0) return current;
    current = reviewed[0];
  }
  return current;
}

/**
 * Artifacts out of review rounds: a new round was refused, or the cap was reached and a review of the latest version still
 * blocks (a verdict that is not an approval) or went stale because the artifact changed again and would need another round.
 */
function exhaustedReviews(
  plan: PersistedPlanRecord, nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>, cap: number,
): string[] {
  const exhausted: string[] = [];
  for (const [artifactId, entry] of Object.entries(plan.review_rounds ?? {})) {
    if (entry.refused === true) {
      exhausted.push(artifactId);
      continue;
    }
    if (entry.versions.length < cap) continue;
    const latestVersion = entry.versions.at(-1);
    const latestJob = latestVersion?.split("|")[0];
    const reviews = [...nodes.values()].filter(({ node }) => {
      if (!isReviewNode(node)) return false;
      if (artifactId === COHERENCE_NODE_ID) return node.id === COHERENCE_NODE_ID;
      if (node.id === COHERENCE_NODE_ID) return false;
      // M33: match transitive write producers (author -> r1 -> ... -> r65 -> review) identically to admission and exhaustedReviewOf.
      const reviewed = [...(node.depends_on ?? []), ...reviewedWriteProducers(plan.nodes, node.id)];
      return reviewed.some((dep) => logicalArtifactId(plan.nodes, dep) === artifactId);
    });
    const blocking = reviews.some(({ node, state }) => stale.has(node.id) ||
      (state.verdict_decision !== undefined && state.verdict_decision !== "approve" &&
        (artifactId === COHERENCE_NODE_ID && latestVersion?.startsWith("set:")
          ? coherenceSetVersionKey(plan.nodes, state.reviewed_upstream ?? {}) === latestVersion
          : Object.values(state.reviewed_upstream ?? {}).some((seen) => seen.job_id === latestJob))));
    if (blocking) exhausted.push(artifactId);
  }
  return exhausted;
}

export function computePlanProgress(
  plan: PersistedPlanRecord, jobsById?: ReadonlyMap<string, JobRecord>, options: PlanProgressOptions = {},
): PlanProgressSummary {
  const { nodes, stalled } = overlayNodes(plan.plan_id, plan.nodes, plan.node_order, jobsById);
  const stale = staleReviews(nodes, options.currentFingerprints);
  const cap = effectiveRoundCap(plan, options.maxReviewRounds);
  const reviewExhausted = applyLineageExhaustion(exhaustedReviews(plan, nodes, stale, cap), options.lineageExhaustion);
  // A review of an exhausted artifact (or an exhausted cross-deliverable review itself) is an escalation, never a ready run. The
  // artifact is found through the same transitive producer walk admission uses, so a review behind a readonly intermediary (or an
  // earlier review) of an exhausted write producer is never ready either.
  const exhaustedReviewOf = (node: PersistedPlanNode): string | undefined => {
    if (!isReviewNode(node)) return undefined;
    if (reviewExhausted.includes(node.id)) return node.id;
    // The cross-deliverable coherence review is its own artifact with its own lineage (the runner never reserves it in a
    // deliverable's lineage), so only that lineage's exhaustion blocks it, never one exhausted deliverable upstream.
    if (node.id === COHERENCE_NODE_ID) return undefined;
    const reviewed = [...(node.depends_on ?? []), ...reviewedWriteProducers(plan.nodes, node.id)];
    return reviewed.map((dep) => logicalArtifactId(plan.nodes, dep)).find((id) => reviewExhausted.includes(id));
  };
  const staleIds: ReadonlySet<string> = new Set(stale.keys());
  const progress: PlanProgressSummary = {
    plan_id: plan.plan_id, total_nodes: nodes.size, completed_nodes: 0, running_nodes: 0, queued_nodes: 0,
    failed_nodes: 0, pending_nodes: 0, skipped_nodes: 0, skipped: [], waves: plan.waves.map((wave) => [...wave]), ready: [],
    blocked: Object.create(null), failed_blocking: [], unintegrated: [], unverified: [], stalled_jobs: [...stalled].sort(),
    stale_reviews: [...stale.keys()], next_actions: [],
  };
  const failedBlocking = new Set<string>();
  const integrationStates = new Map<string, PlanIntegration["status"]>();
  const discardedSelections = new Set<string>();
  for (const entry of plan.integrations ?? []) {
    for (const jobId of entry.job_ids) {
      const previous = integrationStates.get(jobId);
      if (entry.status === "applied" || (previous !== "applied" && previous !== "discarded")) {
        integrationStates.set(jobId, entry.status);
      }
      // A discarded staging artifact identifies a previously selected candidate.
      if (entry.status === "discarded" && (entry.candidate_sha || entry.path)) discardedSelections.add(jobId);
    }
  }
  const reviewBlocked = reviewBlockedNodes(nodes, stale);
  const resolvedGroups = new Set<string>();
  const pendingJudges = new Set<string>();
  for (const { node, state } of nodes.values()) {
    if (node.tournament_group === undefined) continue;
    const jobId = latestJobId(state);
    if (node.candidate_index !== undefined && (state.integrated ||
      (jobId !== undefined && (integrationStates.get(jobId) === "applied" || discardedSelections.has(jobId))))) {
      resolvedGroups.add(node.tournament_group);
    }
    if (node.is_judge && (state.status !== "completed" || dependencyFailure(node.id, state).length > 0 ||
      state.contract === "missing")) {
      pendingJudges.add(node.tournament_group);
    }
  }
  const integrationJobs = new Set<string>();
  for (const [id, { node, state, job }] of nodes) {
    switch (state.status) {
      case "queued": progress.queued_nodes++; continue;
      case "running": progress.running_nodes++; continue;
      case "failed":
      case "timed_out":
      case "cancelled": progress.failed_nodes++; continue;
      // Terminal, but never completed: a skipped node is counted and listed on its own.
      case "skipped": progress.skipped_nodes++; progress.skipped.push(id); continue;
      case "completed": {
        progress.completed_nodes++;
        if (node.mode !== "write") continue;
        if (!VERIFIED_OR_SKIPPED.has(state.verification_status ?? "")) progress.unverified.push(id);
        const jobId = latestJobId(state);
        const integration = jobId === undefined ? undefined : integrationStates.get(jobId);
        const worktree = job?.worktree;
        const tournament = node.candidate_index === undefined ? undefined : node.tournament_group;
        if (node.isolation !== "worktree" || !holdsChanges(state, job, integration) || state.integrated || state.cleaned ||
          integration === "applied" || integration === "discarded" ||
          (tournament !== undefined && resolvedGroups.has(tournament))) continue;
        progress.unintegrated.push(id);
        // A blind-judge result must be resolved to a selected job before proposing integration.
        if (jobId !== undefined && (tournament === undefined || (integration === "staged" && !pendingJudges.has(tournament))) &&
          !reviewBlocked.has(id) && state.contract !== "invalid" && !reviewExhausted.includes(logicalArtifactId(plan.nodes, id)) &&
          worktree?.artifact_status !== "failed" && worktree?.artifact_status !== "incomplete") {
          integrationJobs.add(jobId);
        }
        continue;
      }
    }

    progress.pending_nodes++;
    const reasons: string[] = state.blocked_reason ? [state.blocked_reason] : [];
    for (const dep of node.depends_on ?? []) {
      const prerequisite = edgePrerequisiteOf(node, dep, nodes, stale);
      if (prerequisite.satisfied) {
        // The same approval-edge walk the runner's admission applies: a stale review behind an approval edge still gates this node.
        const staleAncestor = isEvidenceOnlyEdge(node, dep, nodes.get(dep)?.node) ? undefined : staleGatingAncestor(plan.nodes, dep, staleIds);
        if (staleAncestor !== undefined) reasons.push(stale.get(staleAncestor) ?? `Review ${staleAncestor} is stale.`);
        continue;
      }
      // A missing dependency is not a node that failed; it is reported but never listed as failed_blocking.
      if (prerequisite.blocking && nodes.has(dep)) failedBlocking.add(dep);
      if (prerequisite.reason !== undefined) reasons.push(prerequisite.reason);
    }
    const exhaustedArtifact = exhaustedReviewOf(node);
    if (exhaustedArtifact !== undefined) {
      reasons.push(`REVIEW_EXHAUSTED: artifact ${JSON.stringify(exhaustedArtifact)} is out of review rounds with open blockers; escalate to the user.`);
    }
    if (reasons.length > 0) progress.blocked[id] = reasons;
    else progress.ready.push(id);
  }

  // A stale review is suggested again once its own prerequisites hold; until then its dependents' reasons say why.
  // No rerun is proposed for a review of an artifact that is out of rounds: that is an escalation, not a retry.
  const rerunnable = [...stale.keys()].filter((id) => exhaustedReviewOf(nodes.get(id)!.node) === undefined &&
    (nodes.get(id)!.node.depends_on ?? []).every((dep) => edgePrerequisiteOf(nodes.get(id)!.node, dep, nodes, stale).satisfied));
  const budget = evaluatePlanBudget(plan, options.nowMs);
  // A halted plan or an exhausted budget admits no new work: suggesting `orch_run` would only invite a refused call. Integration
  // of work that already finished stays suggested.
  const admitsNewWork = plan.halt_state === undefined && budget?.state !== "exhausted";
  const runLimit = admitsNewWork ? MAX_NEXT_ACTIONS - Number(integrationJobs.size > 0) : 0;
  for (const id of progress.ready.slice(0, runLimit)) {
    progress.next_actions.push(runAction(plan, id, nodes.get(id)!.node, "The subtask is ready and its prerequisites are complete."));
  }
  for (const id of rerunnable.slice(0, Math.max(0, runLimit - progress.next_actions.length))) {
    progress.next_actions.push(runAction(plan, id, nodes.get(id)!.node,
      "The review approved an earlier upstream job or artifact; run it again against the current one."));
  }
  if (integrationJobs.size > 0) {
    progress.next_actions.push({
      tool: "orch_integrate", args: { plan_id: plan.plan_id, job_ids: [...integrationJobs], action: "check" },
      reason: "Completed worktree changes are ready for an integration check.",
    });
  }
  progress.failed_blocking = [...failedBlocking];
  if (plan.review_rounds !== undefined && Object.keys(plan.review_rounds).length > 0) {
    progress.review_rounds = Object.fromEntries(Object.entries(plan.review_rounds).map(([artifactId, entry]) =>
      [artifactId, { round: Math.min(entry.versions.length, cap), max_rounds: cap }]));
    progress.review_exhausted = reviewExhausted;
  }
  if (reviewExhausted.length > 0 || options.lineageExhaustion !== undefined) progress.review_exhausted = reviewExhausted;
  if (budget) progress.budget = budget;
  if (plan.halt_state) progress.halted = plan.halt_state;
  return progress;
}

/** Overlays the lineages' decision (M33): tracked artifacts follow their lineage; untracked ones keep the plan's own verdict. */
function applyLineageExhaustion(fromPlan: string[], lineage: PlanProgressOptions["lineageExhaustion"]): string[] {
  if (!lineage) return fromPlan;
  const tracked = new Set(lineage.tracked);
  return [...new Set([...fromPlan.filter((id) => !tracked.has(id)), ...lineage.exhausted])];
}
