import { randomUUID } from "node:crypto";
import { DRIVER_ECOSYSTEM_ENVELOPES, harnessEcosystemEnvelopes } from "../adapters/registry.js";
import { previewSkillHintWarning } from "../roles/personas.js";
import type { ConfigSnapshot, ResolvedHarness, ResolvedModel } from "../config/resolver.js";
import { resolveModelAlias } from "../config/resolver.js";
import { emptyCliLimits } from "../config/cli-limits.js";
import { resolveHarnessConcurrency } from "../runtime/concurrency.js";
import { CONTRACT_KINDS, isContractKind, type ContractKind } from "../runtime/contracts.js";
import type { RuntimeDegradation } from "../runtime/runner.js";
import {
  MAX_TOURNAMENT_ANGLE_CHARS, UNIFIED_REVIEW_NODE_ID, WorkflowSpecError, expandWorkflow, type WorkflowKind, type WorkflowPolicy,
  type WorkflowSpec,
} from "./workflows.js";
import { detectPromptAccessHints, envelopeCoveredByRequires, envelopeSatisfiesRequirements, normalizeRequirements, resolveExecutionEnvelope } from "./capabilities.js";
import {
  COMPLEXITY_EXEMPT_ROLES, COST_RANK, admitRoute, canonicalModelId, describeFloorRequirement, evaluateOperatorPolicy, evaluateRoleFloor,
  nativeRouteEffort, suggestedRouteEffort, type RoleFloorEvaluation,
} from "./admission.js";
import {
  PoolSelectionMemo, activeDegradation, countHits, harnessEnvelope, healthForModel, isExcluded, rankPoolCandidates, readinessOf,
  resolvePoolEffort, sandboxAllows, securityGuaranteeFor, type PoolCandidate,
} from "./pool.js";
import type { ModelLatency } from "../config/schema.js";
import { DRIVER_METADATA } from "../drivers.js";
import { ROLES, UNKNOWN_VENDOR, defaultModeForRole, getRoleDefinition, inferVendorFamily, isKnownVendor,
  isVerdictFloorRole, keywordsForRole, preferredTierForRole, resolveRoleId, roleQualityFloor } from "../roles/registry.js";
import type {
  ConcurrencyScope,
  CostTier,
  DriverKind,
  ErrorCode,
  ExecutionEnvelope,
  FailureScope,
  HarnessConcurrencyInfo,
  HarnessHealth,
  IsolationMode,
  ModelTier,
  RunMode,
  PlanBudgetPolicy,
  SecurityGuarantee,
  SelectionSource,
  StructuredError,
  SubtaskComplexity,
  SubtaskRequirements,
} from "../types.js";

export { MAX_TOURNAMENT_ANGLE_CHARS };
// Kept here for callers that imported the role-floor check from the planner before the admission gate owned it.
export { evaluateRoleFloor, type RoleFloorEvaluation } from "./admission.js";
// Kept here for callers that imported the complexity-exempt roles from the planner before the admission gate owned them.
export { COMPLEXITY_EXEMPT_ROLES } from "./admission.js";
export type { SelectionSource } from "../types.js";

/** Returned by a tool that was handed a retired `preset` argument: the keys were accepted and had no effect. */
export const LEGACY_PRESET_ARGUMENT_IGNORED = "LEGACY_PRESET_ARGUMENT_IGNORED";

/** A notice that an accepted argument no longer does anything. */
export interface DeprecationNotice {
  code: typeof LEGACY_PRESET_ARGUMENT_IGNORED;
  /** The ignored argument names, in the order the tool declares them. */
  keys: string[];
}

/** The deprecation notice for the retired preset arguments a caller actually passed, or undefined when it passed none. */
export function legacyPresetDeprecation(args: Readonly<Record<string, unknown>>, keys: readonly string[]): DeprecationNotice | undefined {
  const passed = keys.filter((key) => args[key] !== undefined);
  return passed.length > 0 ? { code: LEGACY_PRESET_ARGUMENT_IGNORED, keys: passed } : undefined;
}

const MAX_ALTERNATIVES = 2;
const NOTE_MAX_CHARS = 70;
/** A stored write prompt shorter than this is "short": a deep-tier model on it is probably more than the task needs. */
const SHORT_WRITE_PROMPT_CHARS = 1_500;
/** A wave's slowest subtask this many times slower than the wave median is reported as the wave's floor. */
const WAVE_OUTLIER_RATIO = 2;
/** A readonly review is split into at most this many slices. */
const MAX_REVIEW_SLICES = 3;
/** Scope paths in at least this many subsystems (with {@link MIN_SLICING_PATHS} paths), or more than {@link MAX_UNSLICED_PATHS} paths, trigger slicing. */
const MIN_SLICING_SUBSYSTEMS = 2;
const MIN_SLICING_PATHS = 3;
const MAX_UNSLICED_PATHS = 8;
/**
 * Words (in a scope path or title) naming a checker whose correct behavior is only the set of cases it accepts and rejects;
 * without explicit bounds its review keeps finding "one more case" round after round.
 */
const BOUNDED_CHECKER_WORDS: ReadonlySet<string> = new Set([
  "validator", "validators", "linter", "linters", "parser", "parsers", "guard", "guards", "classifier", "classifiers",
]);
/** Splits a path or title into lowercase words at separators and camelCase humps (`inputValidator.ts` -> input, validator, ts). */
const CHECKER_WORD_SPLIT = /[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/;
/** At least this many acceptance criteria count as explicit bounds of a checker. */
const MIN_BOUNDED_CHECKER_CRITERIA = 2;
/** A single criterion that names cases, inputs, limits, examples or a concrete value already bounds the checker. */
const CHECKER_BOUND_HINT =
  /\b(?:accepts?|rejects?|allows?|denies|refuses?|must not|never|only|cases?|edge|boundar(?:y|ies)|inputs?|examples?|e\.g\.|valid|invalid|false (?:positive|negative)s?)\b|\d|`/i;
/**
 * The same bounds in Russian (accept, reject, allow, forbid, error, exception, (in)valid, empty, boundary, case, input,
 * example). `\b` is ASCII-only in JavaScript, so Cyrillic stems are matched without it.
 */
const CHECKER_BOUND_HINT_RU =
  /(?:отклон|отверг|принима|принят|допуска|допустим|разреш|запрещ|запрет|отказ|ошибк|исключ|некоррект|валид|невалид|пуст|границ|гранич|случа|входн|пример|ложн\S* срабатыв)/iu;
/** Acceptance-ID or deliverable-tag prefixes (`[A1]`, `A1:`, `[t1]`) and a trailing `(A1)`: labels, not bounds. */
const CRITERION_LABEL_PREFIX = /^(?:\s*(?:\[[^\]\n]{1,40}\]|A\d+\s*[:.)-])\s*)+/i;
const CRITERION_ID_SUFFIX = /\s*\(A\d+\)\s*$/i;
/** Headings under which a stored prompt lists acceptance criteria as "- " bullets (generated stage prompts do). */
const PROMPT_ACCEPTANCE_HEADING = /^(?:Acceptance criteria|Acceptance):\s*$/i;
/** A title about documentation or copy rather than the checker itself ("Update parser documentation", "Document guard behavior"). */
const DOCS_TASK_TITLE = /\b(?:document(?:s|ed|ing|ation)?|docs?|readme|changelog|copy(?:writing|edit\w*)?|wording|typos?)\b/i;
/** Scope entries that hold documentation only: a docs tree, or Markdown/text files. */
const DOCS_ROOTS: ReadonlySet<string> = new Set(["docs", "doc", "documentation"]);
const DOCS_FILE = /(?:\.(?:md|mdx|markdown|rst|adoc|txt)|(?:^|\/)(?:readme|changelog|license|notice)(?:\.[a-z]+)?)$/i;

/** Which part of an upstream job's result a downstream subtask receives. */
export interface ArtifactInputEdge {
  from: string;
  part: "structured" | "summary" | "diff";
}

export const ARTIFACT_INPUT_PARTS = ["structured", "summary", "diff"] as const satisfies readonly ArtifactInputEdge["part"][];

/** How Best-of-N candidates are kept independent: distinct vendors, distinct models, or the same routing for all. */
export type TournamentDiversity = "vendor" | "model" | "same";

export const TOURNAMENT_DIVERSITIES = ["vendor", "model", "same"] as const satisfies readonly TournamentDiversity[];

/** An explicit route: a model (ID or alias), optionally the harness it must belong to and the effort it runs at. */
export interface PlanRouteInput {
  harness?: string;
  model: string;
  effort?: string;
}

export const ROUTE_FIELDS = ["harness", "model", "effort"] as const;

export interface PlanSubtaskInput {
  id: string;
  title: string;
  task_type: string;
  mode?: RunMode;
  isolation?: IsolationMode;
  /**
   * The subtask's own route, named directly. Any of them makes the row an explicit choice that routing never replaces: a
   * model the pool would not pick is reported on the row, not swapped. `effort` alone keeps the routed model and pins its effort.
   */
  harness?: string;
  model?: string;
  effort?: string;
  /** Backwards-compatible spelling of `harness` / `model` / `effort`. A field given in both places must name the same value. */
  override?: { harness?: string; model?: string; effort?: string };
  /**
   * True marks a readonly leaf whose result nothing else needs: its failure never gates integration. Refused on a write
   * subtask, a tournament, a review or judge verdict, a generated workflow stage and any subtask another one references.
   */
  optional?: boolean;
  /**
   * One explicit route per tournament candidate (`candidate_routes[i]` runs `<id>@<i+1>`); length must equal `candidates`
   * and the routes must honour `diversity`. Refused on a subtask that is not a tournament.
   */
  candidate_routes?: PlanRouteInput[];
  /** Split this subtask into 2..8 independent shards (`<id>#1`..`<id>#N`); write shards always run in worktrees. */
  shards?: number;
  /** Subtask IDs that must finish first; a sharded ID stands for all its shards, a tournament ID for its judge(s). */
  depends_on?: string[];
  /** Repo-relative paths or globs this subtask owns; parallel writers with overlapping scopes are flagged. */
  scope?: string[];
  /** Acceptance criteria the result is checked against. */
  acceptance?: string[];
  /** Structured output contract the worker must return. */
  output?: ContractKind;
  /** Upstream artifacts handed to this subtask (distinct from `continue_from_job_id`); each producer becomes a dependency. */
  inputs?: ArtifactInputEdge[];
  /** Upstream subtask whose worktree this readonly/verify subtask inspects; it must name exactly one subtask. */
  cwd_from?: string;
  /** Pre-stored prompt for batch launch or auto_advance. */
  prompt?: string;
  /** Run 2..4 independent Best-of-N attempts (`<id>@1`..`<id>@N`) plus a blind judge (`<id>.judge`); excludes shards > 1. */
  candidates?: number;
  /**
   * One starting angle per tournament candidate (`angles[i]` steers `<id>@<i+1>`); length must equal `candidates`, each entry 1..300
   * characters once trimmed. Stored on candidate nodes only, never on judges.
   */
  angles?: string[];
  /** Default "vendor". */
  diversity?: TournamentDiversity;
  /** Default 1; 2 adds a second blind judge (`<id>.judge#2`) that sees the candidates in reversed order. */
  judge_permutations?: 1 | 2;
  /** Readonly access this subtask needs (host reads, a sandboxed shell); routing only picks harnesses whose envelope fits. Refused on write. */
  requires?: SubtaskRequirements;
  /**
   * How hard the subtask is; default "standard". "fast" steps the routed model's effort one level down and "deep" one level
   * up (within the role's floor and `defaults.max_effort`). The review, spec_review, security and judge roles ignore it, and
   * an explicit effort always wins.
   */
  complexity?: SubtaskComplexity;
  /**
   * A round >= 2 delta re-review (see `buildDeltaReviewSubtasks`): a readonly subtask without an explicit effort keeps its
   * model but runs a "high"/"xhigh" effort at "medium". Round 1 (unset or false) keeps the exempt review roles untouched.
   */
  delta_review?: boolean;
}

export const COMPLEXITY_LEVELS = ["fast", "standard", "deep"] as const satisfies readonly SubtaskComplexity[];
/** Effort a delta re-review runs at instead of "high"/"xhigh" (same model, never a lighter tier). */
export const DELTA_REVIEW_EFFORT = "medium";
const DELTA_RIGHT_SIZED_EFFORTS: ReadonlySet<string> = new Set(["high", "xhigh"]);

/** A delta re-review's effort: "high"/"xhigh" becomes `DELTA_REVIEW_EFFORT` when the model supports it; anything else is kept. */
export function rightSizedDeltaEffort(effort: string, supported: readonly string[]): string {
  return DELTA_RIGHT_SIZED_EFFORTS.has(effort) && supported.includes(DELTA_REVIEW_EFFORT) ? DELTA_REVIEW_EFFORT : effort;
}

export const MAX_SHARDS = 8;
export const MAX_CANDIDATES = 4;
/** Largest expanded plan the server may advance through on its own. */
export const MAX_AUTO_ADVANCE_SUBTASKS = 16;
/** Largest stored subtask prompt (UTF-8 bytes); the plan ledger keeps prompts up to this size, so a bigger one is refused, never cut. */
export const MAX_SUBTASK_PROMPT_BYTES = 65_536;

/** Position of a generated item inside a Best-of-N tournament. */
interface TournamentRole {
  group: string;
  candidateIndex?: number;
  judgePermutation?: number;
  judgeCandidates?: string[];
}

/** A requested subtask whose direct `harness` / `model` / `effort` were folded into `override` (see `normalizeExplicitRoute`). */
type NormalizedSubtask = Omit<PlanSubtaskInput, (typeof ROUTE_FIELDS)[number]>;

/** A subtask after shard and tournament expansion. */
interface ExpandedSubtask extends Omit<NormalizedSubtask, "shards" | "candidates" | "angles" | "diversity" | "judge_permutations" | "candidate_routes"> {
  /** Starting angle of a tournament candidate (trimmed); never set on a judge. */
  approach_angle?: string;
  /** The explicit route `candidate_routes` gives this tournament candidate; never set on a judge. */
  candidateRoute?: PlanRouteInput;
  /** Stage shared with the same node of every peer deliverable (`workflow.deliverables`, layout "per_deliverable"); peers of one stage share one route. */
  peerGroup?: string;
  /** Set when the requested shared isolation was replaced by a worktree, naming what required it. */
  isolationForced?: "shard" | "candidate";
  /** ID of the requested subtask this item was generated from (its own ID when it was not expanded). */
  origin: string;
  /** True when the planner, not the caller, chose the mode (tournament candidates and judges). */
  generatedMode?: boolean;
  shardIndex?: number;
  tournament?: TournamentRole;
  /** Generated by a workflow template (not an appended extra subtask); peer diagnostics never flag such nodes. */
  workflowNode?: boolean;
  /** Generated by a `workflow.deliverables` expansion; its review nodes route cross-vendor to their own producers. */
  deliverablesNode?: boolean;
}

export interface PlanAlternative {
  harness: string;
  model: string;
  effort: string;
  tier: ModelTier;
  cost_tier: CostTier;
  reason: string;
  /** Present (true) only when the alternative, even at its suggested effort, is below the role's quality floor. */
  below_role_floor?: true;
}

/** Present on a row only when its route breaches the role's quality floor (`ok` is then always false). */
export interface RoleFloorStatus {
  ok: false;
  reasons: string[];
}

export interface PlanPreviewItem {
  index: number;
  /** 1-based topological wave: 1 when the item has no dependencies, else one more than its latest dependency. */
  wave: number;
  id: string;
  title: string;
  task_type: string;
  harness: string;
  harness_display_name: string;
  driver: DriverKind;
  model: string;
  model_display_name: string;
  cli_model: string;
  effort: string;
  /** Only when the model name pins another effort (Antigravity `<model>-high`): the effort the CLI really runs at and the gate judged. */
  native_effort?: string;
  mode: RunMode;
  mode_source: "user" | "default";
  isolation: IsolationMode;
  recommended_isolation: IsolationMode;
  isolation_source: "user" | "recommended";
  tier: ModelTier;
  cost_tier: CostTier;
  cost_note: string;
  security_guarantee: SecurityGuarantee;
  /** What the chosen harness can read and run in this mode (probed envelope when known, else the driver's static one). */
  execution_envelope?: ExecutionEnvelope;
  /** Normalized access requirements; paths inside the working directory are dropped, the rest are absolute and canonical. */
  requires?: SubtaskRequirements;
  /** Present (false) only on a row whose `requires` cannot be met; the plan is then not launchable and the block is plan-local. */
  launchable?: false;
  /**
   * Set when the row cannot run: its harness cannot satisfy `requires` (envelope, or the capable harness is excluded, cooling down
   * or not ready), the operator's routing policy refuses the route, or the route breaches an enforced role floor.
   */
  blocked_reason?: "CAPABILITY_MISMATCH";
  /**
   * What the row lacks; present with `blocked_reason`. Envelope gaps ("read_scope: host_readable"), operator policy keys
   * ("policy:max_cost_tier", "policy:max_effort", "policy:allowed_models", "policy:allowed_vendors") and floor breaches
   * ("role_floor: tier standard below deep").
   */
  missing_capabilities?: string[];
  /**
   * Why the row runs on this route. A new preview sets "override" (the subtask named a harness, model or effort itself),
   * "route" (the plan's `routes[role]`) or "pool" (the model pool picked it). Plans stored before the pool existed may carry
   * "preset", "catalog_match" or "fallback".
   */
  selection_source: SelectionSource;
  /**
   * Present (true) only when the subtask set its own effort: the runner then keeps that effort on a round >= 2 delta re-review.
   * A model- or harness-only choice (`selection_source: "override"` alone) does not pin the effort.
   */
  effort_pinned?: true;
  /** Present (true) only on a subtask declared `optional`: its failure never gates integration. */
  optional?: true;
  /** Stage shared with the same node of every peer deliverable; rows of one `peer_group` run on one route. */
  peer_group?: string;
  /**
   * F10a: present only on a `delta_review` row whose routed effort was right-sized (for example "high" -> "medium"): the runner
   * restores it when the review still holds a lineage on its exhaustive round 1.
   */
  base_effort?: string;
  harness_auth_status?: HarnessHealth["auth_status"];
  harness_installed?: boolean;
  is_stale: boolean;
  pros: string;
  risks: string;
  warnings: string[];
  alternatives: PlanAlternative[];
  /** Effective dependencies after expansion: declared `depends_on` plus every `inputs[].from` and `cwd_from` producer. */
  depends_on?: string[];
  /** Normalized scope patterns ("." stands for the whole repository). */
  scope?: string[];
  acceptance?: string[];
  output?: ContractKind;
  /** Artifact edges rewritten to expanded IDs. */
  inputs?: ArtifactInputEdge[];
  /**
   * Producers named only by `inputs[].from`: their artifacts are evidence, not an approval gate. They stay in `depends_on` (the
   * effective DAG), and this list marks which of those edges no declared `depends_on`, `cwd_from` or judged candidate asked for.
   * Omitted when empty.
   */
  evidence_only_inputs?: string[];
  cwd_from?: string;
  prompt?: string;
  /** Requested subtask ID of the Best-of-N tournament this candidate or judge belongs to. */
  tournament_group?: string;
  candidate_index?: number;
  is_judge?: boolean;
  judge_candidates?: string[];
  judge_permutation?: number;
  /** Starting angle of a tournament candidate; absent on every other node, judges included. */
  approach_angle?: string;
  /** Advisory only: a way to split a large readonly review into disjoint slices plus a cross-slice invariants node. */
  suggested_slicing?: SuggestedSlicing;
  /** Present only when the route runs the role below its quality floor; omitted on every passing row. */
  role_floor?: RoleFloorStatus;
}

/** One disjoint share of a large readonly review's scope. */
export interface ReviewSlice {
  id: string;
  title: string;
  scope: string[];
}

/** Content-agnostic advice for a large readonly review: at most three disjoint slices plus a node that judges what spans them. */
export interface SuggestedSlicing {
  slices: ReviewSlice[];
  invariants_node: { id: string; depends_on: string[]; task_type: "review"; output: "verdict" };
}

/** What the slowest subtask (by catalog p50) means for one wave: the wave cannot finish sooner than this. */
export interface WaveFloor {
  wave: number;
  p50_sec: number;
  slowest_id: string;
  slowest_model: string;
  /** Median p50 of the wave's subtasks that have latency data. */
  median_sec: number;
}

export interface PlanTournamentGroup {
  candidates: string[];
  judge_ids: string[];
  diversity: TournamentDiversity;
  /** How many times a single attempt this tournament costs (one per candidate, judges excluded). */
  cost_multiplier: number;
}

export interface PlanPreviewResult {
  plan_id: string;
  /** Set only on a plan stored before presets were retired; a new preview never sets it. */
  preset?: string;
  /** Accepted arguments that no longer do anything (a retired `preset`); omitted when the caller passed none. */
  deprecations?: DeprecationNotice[];
  config_revision: string;
  created_at: string;
  /** True when two write items may run at the same time (neither depends on the other, even transitively), in any waves. */
  parallel_write_detected: boolean;
  items: PlanPreviewItem[];
  /** Subtask IDs per topological wave: `waves[0]` holds wave 1, in the plan's original order. */
  waves: string[][];
  workflow_kind?: WorkflowKind;
  auto_advance?: boolean;
  tournament_groups?: Record<string, PlanTournamentGroup>;
  /** Effective plan budget (caller's request tightened against the operator's defaults); absent when no limit applies. */
  budget_policy?: PlanBudgetPolicy;
  /** Effective consecutive-failure threshold of the plan's circuit breaker; absent when the breaker is off. */
  kill_after_consecutive_failures?: number;
  /** Flattened per-item warnings ("#2: …") plus plan-level warnings. */
  warnings: string[];
  markdown_table: string;
  /** Set when the workflow named a `tier` or `review_mode`: the tier in force, its computed floor, the review mode and the repair allowance. */
  workflow_policy?: WorkflowPolicy;
  /** Per wave, the p50 of its slowest subtask from the latency table; omitted when no row has latency data. */
  wave_floor_p50?: WaveFloor[];
  /** Echo of the explicit routing exclusions so a later reroute never re-suggests them. */
  exclude_harnesses?: string[];
  exclude_models?: string[];
  /** Harnesses/models a subtask named itself; they bypass the exclusions and must stay selectable after a timeout. */
  explicit_harnesses?: string[];
  explicit_models?: string[];
  /** "exhausted" means every enabled delegation model is blocked: stop main work and notify the user. */
  delegation_status: DelegationState;
  /** False when delegation is exhausted or any planned row cannot run; the plan is then diagnostic only and must not be run. */
  launchable: boolean;
  /** Effective planner intent: "design_consult" for an explicit or inferred consultation; kept so failover preserves its constraints. */
  intent?: PlanIntent;
  /** Normalized vendor family of the host agent; failover alternatives stay independent of it for a consultation. */
  host_vendor?: string;
  /** "CAPABILITY_MISMATCH" is plan-local: delegation itself is still available, only a row's `requires` cannot be met. */
  blocked_reason?: "DELEGATION_UNAVAILABLE" | "CAPABILITY_MISMATCH";
  blocked_by_harness?: Record<string, DelegationBlockReason>;
  earliest_retry_at?: string;
  /** Parallelism limits and how many planned subtasks land on each harness. */
  concurrency: PlanConcurrencySummary;
  timeouts: PlanTimeoutSummary;
}

export interface PlanConcurrencySummary {
  /** Per-session cap (`max_concurrency`); the name is kept for compatibility with older callers. */
  global_max_concurrency: number;
  /** Same value under its accurate name. */
  session_max_concurrency: number;
  host_max_concurrency: number;
  concurrency_scope: ConcurrencyScope;
  /** Present when the caller supplied a working directory: the session the plan would run in. */
  session_id?: string;
  session_active?: number;
  host_active?: number;
  max_queue_size: number;
  per_harness: Record<string, HarnessConcurrencyInfo & { planned_subtasks: number; session_active?: number }>;
}

/** How long jobs may run and how the server extends or ends them; hosts should normally omit `timeout_sec`. */
export interface PlanTimeoutSummary {
  default_timeout_sec: number;
  high_effort_timeout_sec: number;
  max_timeout_sec: number;
  auto_extend_timeout: boolean;
  idle_timeout_sec: number;
  timeout_extension_sec: number;
  activity_window_sec: number;
}

/** Live counts of running jobs, used to show how much of the session and host budget is already taken. */
export interface PlanLiveConcurrency {
  session_id: string;
  session_active: number;
  host_active: number;
  harness_active?: Record<string, number>;
}

interface RoutingFilters {
  excludeHarnesses?: readonly string[];
  excludeModels?: readonly string[];
  runtimeDegradations?: readonly RuntimeDegradation[];
  /** Only ready candidates whose execution envelope satisfies these requirements are selectable; omitted means no capability filter. */
  requires?: SubtaskRequirements;
  /**
   * Internal: rank candidates the operator's routing policy refuses too. Used only when the policy leaves no candidate at all,
   * so the row is still routed and then flagged CAPABILITY_MISMATCH instead of being reported as a delegation outage.
   */
  ignoreOperatorPolicy?: boolean;
}

export interface BuildPlanPreviewInput extends Omit<RoutingFilters, "requires"> {
  locale?: "en" | "ru";
  /** Working directory of the plan; needed to resolve `requires.external_read_paths` and to scan prompts for access hints. */
  cwd?: string;
  /** Environment used to read `ORCH_ALLOWED_ROOTS` while normalizing `requires`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  config: ConfigSnapshot;
  healthByHarness?: Record<string, HarnessHealth>;
  /** Required unless `workflow` is given; with a workflow these are appended after the template's subtasks. */
  subtasks?: PlanSubtaskInput[];
  /** Declarative template that expands into subtasks before validation. */
  workflow?: WorkflowSpec;
  /** The server advances through the waves on its own; limited to MAX_AUTO_ADVANCE_SUBTASKS expanded subtasks. */
  auto_advance?: boolean;
  /**
   * Plan-level routes by role (aliases resolve): every subtask of the role that names no harness or model itself runs on
   * this route instead of a pool pick. An unknown role, or two keys naming one role, is refused with INVALID_INPUT.
   */
  routes?: Record<string, PlanRouteInput>;
  /** Retired: accepted and ignored. The result reports it under `deprecations`; no plan is routed through a preset. */
  preset?: string;
  /** Retired like `preset`: accepted, ignored and reported under `deprecations`. */
  include_preset_roles?: boolean;
  cwdDirty?: boolean;
  /** Effective parallel limits per harness; harnesses missing here use the defaults without CLI discovery. */
  concurrencyByHarness?: Record<string, HarnessConcurrencyInfo>;
  /** Running-job counts of the session this plan would run in; omitted when no working directory is known. */
  liveConcurrency?: PlanLiveConcurrency;
  /** Vendor family of the host agent (e.g. "anthropic", "openai"); unknown values never match a model vendor. */
  host_vendor?: string;
  /**
   * "design_consult" turns on the consultation-diversity check; an explicit "general" never does.
   * When omitted, a readonly architecture + second_opinion pair is treated as a consultation.
   */
  intent?: PlanIntent;
  /**
   * Plan-level budget. It can only tighten the operator's `defaults.max_jobs_per_plan`, `max_wall_clock_sec_per_plan`,
   * `max_cost_usd_per_plan` and `plan_wind_down_ratio` (always, even with no cap active): a wider request is refused with SANDBOX_POLICY_VIOLATION.
   */
  budget?: PlanBudgetRequest;
  /** Halt the plan after this many consecutive non-throttle job failures (1..50); tighten-only against `defaults.max_consecutive_plan_failures`. */
  kill_after_consecutive_failures?: number;
}

/** Plan budget limits a caller may ask for; an omitted limit inherits the operator's default or stays unlimited. */
export interface PlanBudgetRequest {
  max_jobs?: number;
  max_wall_clock_sec?: number;
  max_output_tokens?: number;
  max_cost_usd?: number;
  wind_down_ratio?: number;
}

export type PlanIntent = "general" | "design_consult";

export class PlanPreviewError extends Error {
  readonly structured: StructuredError;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "PlanPreviewError";
    this.structured = {
      code, message, retryable: false,
      ...(code === "DELEGATION_UNAVAILABLE" ? { failure_scope: "harness" as const, safe_to_reroute: false, delegation_state: "exhausted" as const } : {}),
      ...(details ? { details } : {}),
    };
  }
}

/** Tie-breaker that lets live-verified adapters win over experimental ones with equal fit. */
const VERIFIED_CONTRACT_BONUS = 3;

const en = {
  header: "| # | Subtask | Harness / Model | Effort | Mode | Isolation | Tier / Cost | Sandbox | Pros & Risks |",
  cheaper: "cheaper", moreExpensive: "more expensive", otherHarness: "different harness", tier: "tier", comparable: "comparable option",
  premium: "premium — expensive model",
  unsandboxed: "unsandboxed — write without OS sandbox",
  readonlyMcpVisible: (driver: string) =>
    `mcp — ${driver} has no per-run MCP disable flag, so configured MCP servers may remain visible to this readonly worker ` +
    "(orchestrator recursion is still blocked by ORCH_DEPTH)",
  experimental: (driver: string) => `experimental — experimental adapter ${driver}, check the flags in your local CLI version`,
  stale: (date: string) => `stale — model card is outdated (checked_at ${date})`,
  missing: (id: string) => `harness ${id} is not installed`,
  unauthenticated: (id: string) => `harness ${id} is not authenticated`,
  shared: "parallel shared write — edit conflict risk, use worktree",
  dirty: "dirty git tree — uncommitted changes will not be copied to worktree",
  selfReview: (vendor: string) => `self-review — same vendor (${vendor}) as change author; pick another harness/vendor for independent review`,
  explicitRouteUnavailable: (route: string, reason: string) =>
    `route_unavailable — the explicit route ${route} cannot take the job now (${reason}); an explicit route is never replaced automatically. ` +
    "Pick a ready route (see alternatives), drop the explicit choice so the pool picks one, or repair the harness. Blocked: the plan is not launchable",
  designConsultSameVendor: (vendor: string, partial = false) => partial
    ? `design consultation — several advisors resolve to one vendor (${vendor}); route one of them to another vendor for an independent perspective`
    : `design consultation — all advisors resolve to one vendor (${vendor}); add a second vendor for an independent perspective`,
  designConsultHostVendor: (vendor: string) =>
    `design consultation — advisor is from the same vendor (${vendor}) as the host agent; use another vendor for an independent perspective`,
  designConsultNoAdvisors:
    "design consultation expects readonly advisory subtasks (for example architecture and second_opinion), but the plan has none",
  designConsultUnknownVendor:
    "design consultation — the advisor's vendor could not be determined, so its independence from the host and the other advisors is unverified; " +
    "set vendor_family on the model card or pick a model with a known vendor",
  unifiedReviewNotIndependent: (vendor: string, reviewed: string) =>
    `unified review blocked — no ready model of a vendor other than the reviewed author vendor(s) (${reviewed}) exists; the reviewer would be on ${vendor}, ` +
    "so independence cannot be established. Enable or log in to a harness of another vendor, or use a sequential review on a different route",
  unifiedReviewUnavailable: (route: string, reason: string) =>
    `unified review blocked — its route ${route} cannot take the job now (${reason}), and no ready model of an independent vendor exists. ` +
    "Install or log in to a harness of another vendor, or use a sequential review on a different route",
  selfReviewUnverified:
    "independence unverified — the vendor of the reviewer or of the change author could not be determined, so the review may not be independent; " +
    "set vendor_family on the model card or pick a model with a known vendor",
  recentFailure: (d: RuntimeDegradation, replaced: boolean) =>
    `${d.scope === "model" ? "Model " + d.model : "Harness " + d.harness} recently failed in this session (${d.code}: ${shortDiagnostic(d)}); ${replaced ? "routed to an available alternative." : "selected despite the recent failure."}`,
  sharedWrites: (ids: string) => `Subtasks ${ids} write in parallel in shared mode — this is prohibited, use isolation: "worktree".`,
  harnessQueue: (harness: string, planned: number, cap: number, queueDisabled: boolean) =>
    `${planned} subtasks target harness ${harness}, which runs at most ${cap} at a time; ` +
    (queueDisabled ? "the queue is disabled (max_queue_size = 0), so the rest will hit QUEUE_FULL." : "the rest will queue."),
  shardWorktree: 'write shards cannot share a checkout — isolation "shared" was replaced by "worktree"',
  candidateWorktree: 'tournament candidates cannot share a checkout — isolation "shared" was replaced by "worktree"',
  delegationExhausted: (blocked: string) =>
    `DELEGATION_UNAVAILABLE — all enabled delegation models are unavailable (${blocked}). STOP all main work, do not run these subtasks yourself, and notify the user.`,
  headerWithWave: "| # | Wave | Subtask | Harness / Model | Effort | Mode | Isolation | Tier / Cost | Sandbox | Pros & Risks |",
  scopeOverlap: (first: string, second: string, waves: readonly number[]) =>
    `scope_overlap (${first}/${second}): parallel write subtasks in ${waves.length === 1 ? `wave ${waves[0]}` : `waves ${waves.join(" and ")}`} ` +
    "declare overlapping scopes, so their edits may conflict; split the scopes or add depends_on to run them one after another.",
  tournamentSharedVendor: (id: string, vendor: string) =>
    `tournament diversity — candidate ${id} is not from a distinct vendor (${vendor}): no ready model from an unused vendor is available, so the attempts are less independent`,
  tournamentSameModel: (id: string, model: string) =>
    `tournament diversity — candidate ${id} reuses model ${model} of another candidate: no other ready model is available, so the attempts are not independent`,
  capableHarnessUnavailable: (target: string, reason: string, capable: readonly string[]) =>
    `capability_mismatch — ${target} satisfies requires but is unavailable (${reason}); no other capable harness can take this subtask` +
    (capable.length > 0 ? ` (ready now: ${capable.join(", ")})` : " (none is enabled, ready and not on cooldown right now)") +
    ". Adjust exclusions, wait for the cooldown, or change requires.",
  capabilityMismatch: (target: string, driver: string, missing: string, envelope: string, capable: readonly string[]) =>
    `capability_mismatch — ${target} (${driver}) cannot serve requires (${missing}); its readonly envelope is ${envelope}, so the run would be refused or its reads denied. ` +
    "Drop the incompatible override, pick a harness whose envelope fits" +
    (capable.length > 0 ? ` (ready now: ${capable.join(", ")})` : " (none is enabled, ready, not excluded and off cooldown right now: enable or install one, change exclusions or wait for the cooldown)") +
    ", or stage copies inside cwd / pass excerpts via inputs.",
  peerRouteSkew: (role: string, ids: readonly string[], routes: string) =>
    `peer_route_skew — concurrent ${role} subtasks ${ids.join(", ")} run on different models (${routes}) because of their own explicit routes; ` +
    "keep one role on one model across peer deliverables and put multi-model diversity between stages (author vs reviewer) " +
    "or in a tournament, or declare the peers as workflow.deliverables.",
  peerSinglePass: (role: string, ids: readonly string[], fanIn: string | undefined) =>
    `peer_single_pass — ${ids.length} parallel ${role} subtasks (${ids.join(", ")}) each run once with no review of their own` +
    (fanIn ? ` and all feed ${fanIn}` : " and nothing reviews them") +
    '; declare the peers as workflow.deliverables (layout "per_deliverable" for a review per item plus a coherence check, ' +
    'or "unified" for one pipeline that covers them all).',
  deepModelShortPrompt: (model: string, chars: number) =>
    `deep_model_short_prompt — a write subtask runs on deep-tier model ${model} but its stored prompt is only ${chars} characters ` +
    `(under ${SHORT_WRITE_PROMPT_CHARS}); if the task is small set complexity "fast" or pick a lighter model, or set complexity "deep" to confirm`,
  waveFloor: (wave: number, floorSec: number, id: string, model: string, medianSec: number) =>
    `wave_floor_p50 — wave ${wave} cannot finish before about ${floorSec}s (p50): ${id} (${model}) is its slowest subtask, at least ` +
    `${WAVE_OUTLIER_RATIO}x the wave median of ${medianSec}s; split it or move work off it to shorten the wave`,
  reviewSlicing: (id: string, paths: number, subsystems: number, sliceIds: readonly string[]) =>
    `review_slicing — readonly review ${id} covers ${paths} scope paths across ${subsystems} subsystem${subsystems === 1 ? "" : "s"}; ` +
    `consider ${sliceIds.length} disjoint slices (${sliceIds.join(", ")}) plus ${id}.invariants for the cross-slice verdict (see suggested_slicing). ` +
    "Advisory only: the plan stays launchable",
  boundedCheckerScope: (id: string, checker: string) =>
    `bounded_checker_scope — ${id} builds or reviews a ${checker}, but its acceptance criteria do not bound it; list the concrete ` +
    "cases it must accept and reject (inputs, edge cases, known false positives) so review rounds do not keep widening it. " +
    "Advisory only: the plan stays launchable",
  overrideBelowRoleFloor: (role: string, model: string, actual: string, required: string, enforced: boolean) =>
    `override_below_role_floor — the explicit route sends ${role} to ${model} (${actual}), below the role's quality floor (${required}); ` +
    "a weaker or rushed route can miss defects. Pick a model that meets the floor or drop the explicit route. " +
    (enforced ? "Blocked by defaults.enforce_role_floors" : "Advisory only: the explicit choice is kept"),
  fallbackBelowRoleFloor: (role: string, model: string, actual: string, required: string, enforced: boolean) =>
    `fallback_below_role_floor — no eligible model meets the ${role} role's quality floor (${required}), so the pool pick is ` +
    `${model} (${actual}); enable or log in to a model that meets the floor. ` +
    (enforced ? "Blocked by defaults.enforce_role_floors" : "Advisory only: the row stays routed"),
  roleAvoidedModel: (role: string, model: string, notes: readonly string[]) =>
    `role_avoided_model — the card of ${model} says to avoid it for ${role} work (avoid_for: ${notes.map((note) => JSON.stringify(note)).join(", ")}); ` +
    "route this role to another model",
  roleFloorPlan: (ids: readonly string[]) =>
    `role_floor — subtasks ${ids.join(", ")} run below their role's quality floor (see each row's role_floor and warnings); ` +
    "their results are weaker than the role expects",
  roleAvoidedByRole: (role: string, model: string, enforced: boolean) =>
    `role_avoided_model — ${model} lists ${role} in its structured avoid_roles, so the model card rules this role out; route this role to another model. ` +
    (enforced ? "Blocked by defaults.enforce_role_floors" : "Advisory only: the explicit choice is kept"),
  operatorPolicyBlocked: (route: string, effort: string, reasons: readonly string[]) =>
    `operator_policy — ${route} at effort ${effort} is outside the operator's routing policy (${reasons.join("; ")}); ` +
    "route this subtask to a model and effort within the policy (see alternatives) or change the named [defaults] key. " +
    "Blocked: the plan is not launchable",
  implicitMaxBlocked: (route: string) =>
    `implicit_max_effort — no model of the pool serves this role below effort max, and the closest one (${route}) would run at max, ` +
    "which is never picked implicitly. Name the model and set effort: \"max\" on the subtask yourself (operator policy permitting), " +
    "or enable a model with a lower effort. Blocked: the plan is not launchable",
  effortAvoided: (route: string, effort: string) =>
    `effort_avoided — the card of ${route} marks effort ${effort} as one to avoid (effort_profile); pick another effort. ` +
    "Advisory only: the explicit choice is kept",
  designConsultKeptStronger: (vendor: string) =>
    `design consultation — advisors share one vendor (${vendor}), but no ready model of another non-host vendor meets this role's quality floor, ` +
    "so the stronger route is kept on purpose. Informational only: no change is needed",
  designConsultScarceVendor: (vendor: string) =>
    `design consultation — all advisors resolve to one vendor (${vendor}), and no ready, floor-compliant model of another independent vendor is available, ` +
    "so the stronger route is kept and the perspectives are less independent than intended. Informational only: there is nothing to switch to; " +
    "enable or log in to a model of another vendor for real independence",
  designConsultScarceHostVendor: (vendor: string) =>
    `design consultation — advisor is from the same vendor (${vendor}) as the host agent, and no ready, floor-compliant model of another independent vendor is available, ` +
    "so the stronger route is kept and this advisor adds less independence than intended. Informational only: there is nothing to switch to; " +
    "enable or log in to a model of another vendor for real independence",
};

const ru: typeof en = {
  header: "| # | Подзадача | Харнесс / Модель | Effort | Режим | Изоляция | Тир / Цена | Песочница | Плюсы и риски |",
  cheaper: "дешевле", moreExpensive: "дороже", otherHarness: "другой харнесс", tier: "тир", comparable: "сопоставимый вариант",
  premium: "premium — дорогая модель",
  unsandboxed: "unsandboxed — запись без песочницы ОС",
  readonlyMcpVisible: (driver) =>
    `mcp — у ${driver} нет флага отключения MCP на один запуск, поэтому настроенные MCP-серверы могут оставаться видимы этому readonly-воркеру ` +
    "(рекурсию оркестратора по-прежнему блокирует ORCH_DEPTH)",
  experimental: (driver) => `experimental — адаптер ${driver} экспериментальный, проверьте флаги на локальной версии CLI`,
  stale: (date) => `stale — карточка модели устарела (checked_at ${date})`,
  missing: (id) => `харнесс ${id} не установлен`,
  unauthenticated: (id) => `харнесс ${id} не авторизован`,
  shared: "параллельная запись в shared — конфликт правок, нужен worktree",
  dirty: "грязное git-дерево — незакоммиченные изменения не попадут в worktree",
  selfReview: (vendor) => `саморевью — тот же вендор (${vendor}), что и автор правки; выберите другой харнесс/вендор для независимой проверки`,
  explicitRouteUnavailable: (route, reason) =>
    `route_unavailable — явный маршрут ${route} сейчас не может взять задачу (${reason}); явный маршрут никогда не заменяется автоматически. ` +
    "Выберите готовый маршрут (см. alternatives), уберите явный выбор, чтобы маршрут выбрал пул, или почините харнесс. Заблокировано: план нельзя запустить",
  designConsultSameVendor: (vendor, partial = false) => partial
    ? `консультация по дизайну — несколько советников от одного вендора (${vendor}); направьте одного из них к другому вендору для независимого взгляда`
    : `консультация по дизайну — все советники от одного вендора (${vendor}); добавьте второго вендора для независимого взгляда`,
  designConsultHostVendor: (vendor) =>
    `консультация по дизайну — советник от того же вендора (${vendor}), что и главный агент; возьмите другого вендора для независимого взгляда`,
  designConsultNoAdvisors:
    "консультация по дизайну ожидает readonly-советников (например architecture и second_opinion), но в плане их нет",
  designConsultUnknownVendor:
    "консультация по дизайну — вендор советника не удалось определить, поэтому его независимость от главного агента и других советников не подтверждена; " +
    "задайте vendor_family в карточке модели или выберите модель с известным вендором",
  unifiedReviewNotIndependent: (vendor, reviewed) =>
    `объединённое ревью заблокировано — нет готовой модели вендора, отличного от вендора проверяемых авторов (${reviewed}); ревьюер оказался бы на ${vendor}, ` +
    "поэтому независимость не подтверждена. Включите или авторизуйте харнесс другого вендора, либо используйте sequential-ревью на другом маршруте",
  unifiedReviewUnavailable: (route, reason) =>
    `объединённое ревью заблокировано — его маршрут ${route} сейчас не может взять задачу (${reason}), а готовой модели независимого вендора нет. ` +
    "Установите или авторизуйте харнесс другого вендора, либо используйте sequential-ревью на другом маршруте",
  selfReviewUnverified:
    "независимость не подтверждена — вендор ревьюера или автора правки не удалось определить, поэтому ревью может быть ненезависимым; " +
    "задайте vendor_family в карточке модели или выберите модель с известным вендором",
  recentFailure: (d, replaced) =>
    `${d.scope === "model" ? "Модель " + d.model + " недавно упала" : "Харнесс " + d.harness + " недавно упал"} в этой сессии (${d.code}: ${shortDiagnostic(d)}); ${replaced ? "выбрана доступная замена." : "этот вариант выбран несмотря на сбой."}`,
  sharedWrites: (ids) => `Подзадачи ${ids} пишут параллельно в shared — это запрещено, используйте isolation: "worktree".`,
  harnessQueue: (harness, planned, cap, queueDisabled) =>
    `${planned} подзадач идут на харнесс ${harness}, который выполняет не более ${cap} одновременно; ` +
    (queueDisabled ? "очередь отключена (max_queue_size = 0), поэтому остальные получат QUEUE_FULL." : "остальные встанут в очередь."),
  shardWorktree: 'write-шарды не могут делить одну рабочую копию — isolation "shared" заменён на "worktree"',
  candidateWorktree: 'кандидаты турнира не могут делить одну рабочую копию — isolation "shared" заменён на "worktree"',
  delegationExhausted: (blocked) =>
    `DELEGATION_UNAVAILABLE — все включённые модели для делегирования недоступны (${blocked}). ОСТАНОВИТЕ всю основную работу, не выполняйте эти подзадачи сами и сообщите пользователю.`,
  headerWithWave: "| # | Волна | Подзадача | Харнесс / Модель | Effort | Режим | Изоляция | Тир / Цена | Песочница | Плюсы и риски |",
  scopeOverlap: (first, second, waves) =>
    `scope_overlap (${first}/${second}): параллельные пишущие подзадачи ${waves.length === 1 ? `волны ${waves[0]}` : `волн ${waves.join(" и ")}`} ` +
    "объявили пересекающиеся scope, поэтому их правки могут конфликтовать; разделите scope или добавьте depends_on, чтобы выполнить их по очереди.",
  tournamentSharedVendor: (id, vendor) =>
    `разнообразие турнира — кандидат ${id} не от отдельного вендора (${vendor}): нет готовой модели незадействованного вендора, поэтому попытки менее независимы`,
  tournamentSameModel: (id, model) =>
    `разнообразие турнира — кандидат ${id} повторяет модель ${model} другого кандидата: другой готовой модели нет, поэтому попытки не независимы`,
  capableHarnessUnavailable: (target, reason, capable) =>
    `capability_mismatch — ${target} удовлетворяет requires, но недоступен (${reason}); другого подходящего харнесса для этой подзадачи нет` +
    (capable.length > 0 ? ` (сейчас готовы: ${capable.join(", ")})` : " (подходящего включённого, готового харнесса без cooldown сейчас нет)") +
    ". Измените исключения, дождитесь окончания cooldown или поменяйте requires.",
  capabilityMismatch: (target, driver, missing, envelope, capable) =>
    `capability_mismatch — ${target} (${driver}) не удовлетворяет requires (${missing}); его readonly-окружение: ${envelope}, поэтому запуск будет отклонён или чтения будут запрещены. ` +
    "Уберите несовместимый override, выберите харнесс с подходящим окружением" +
    (capable.length > 0 ? ` (сейчас готовы: ${capable.join(", ")})` : " (подходящего включённого, готового, не исключённого харнесса без cooldown сейчас нет: включите или установите его, измените исключения или дождитесь cooldown)") +
    ", либо скопируйте файлы внутрь cwd / передайте выдержки через inputs.",
  peerRouteSkew: (role, ids, routes) =>
    `peer_route_skew — параллельные подзадачи роли ${role} (${ids.join(", ")}) идут на разные модели (${routes}) из-за собственных явных маршрутов; ` +
    "держите одну роль на одной модели для равноправных результатов, а разнообразие моделей переносите между этапами " +
    "(автор и ревьюер) или в турнир, либо опишите их как workflow.deliverables.",
  peerSinglePass: (role, ids, fanIn) =>
    `peer_single_pass — ${ids.length} параллельных подзадач роли ${role} (${ids.join(", ")}) выполняются по одному разу без собственного ревью` +
    (fanIn ? ` и все сходятся в ${fanIn}` : ", и их никто не проверяет") +
    '; опишите их как workflow.deliverables (layout "per_deliverable" — ревью для каждого результата и проверка согласованности, ' +
    'или "unified" — один конвейер на все результаты).',
  deepModelShortPrompt: (model, chars) =>
    `deep_model_short_prompt — пишущая подзадача идёт на модель тира deep ${model}, но её сохранённый промпт всего ${chars} символов ` +
    `(меньше ${SHORT_WRITE_PROMPT_CHARS}); если задача небольшая, задайте complexity "fast" или выберите модель полегче, либо задайте complexity "deep" для подтверждения`,
  waveFloor: (wave, floorSec, id, model, medianSec) =>
    `wave_floor_p50 — волна ${wave} не завершится быстрее чем за ~${floorSec} с (p50): ${id} (${model}) — самая медленная подзадача, ` +
    `минимум в ${WAVE_OUTLIER_RATIO} раза медленнее медианы волны (${medianSec} с); разбейте её или перенесите работу, чтобы сократить волну`,
  reviewSlicing: (id, paths, subsystems, sliceIds) =>
    `review_slicing — readonly-ревью ${id} охватывает ${paths} путей scope (подсистем: ${subsystems}); ` +
    `рассмотрите ${sliceIds.length} непересекающихся срезов (${sliceIds.join(", ")}) и узел ${id}.invariants для общего вердикта (см. suggested_slicing). ` +
    "Только совет: план остаётся запускаемым",
  boundedCheckerScope: (id, checker) =>
    `bounded_checker_scope — ${id} создаёт или проверяет ${checker}, но критерии приёмки его не ограничивают; перечислите конкретные ` +
    "случаи, которые он должен принимать и отклонять (входные данные, граничные случаи, известные ложные срабатывания), чтобы раунды ревью не расширяли его снова и снова. " +
    "Только совет: план остаётся запускаемым",
  overrideBelowRoleFloor: (role, model, actual, required, enforced) =>
    `override_below_role_floor — явный маршрут направляет роль ${role} на ${model} (${actual}), ниже порога качества роли (${required}); ` +
    "более слабый или торопливый маршрут может пропустить дефекты. Выберите модель, которая проходит порог, или уберите явный маршрут. " +
    (enforced ? "Заблокировано настройкой defaults.enforce_role_floors" : "Только совет: явный выбор сохранён"),
  fallbackBelowRoleFloor: (role, model, actual, required, enforced) =>
    `fallback_below_role_floor — ни одна подходящая модель не проходит порог качества роли ${role} (${required}), поэтому пул выбрал ` +
    `${model} (${actual}); включите или авторизуйте модель, которая проходит порог. ` +
    (enforced ? "Заблокировано настройкой defaults.enforce_role_floors" : "Только совет: строка остаётся с этим маршрутом"),
  roleAvoidedModel: (role, model, notes) =>
    `role_avoided_model — карточка ${model} советует не использовать её для роли ${role} (avoid_for: ${notes.map((note) => JSON.stringify(note)).join(", ")}); ` +
    "направьте эту роль на другую модель",
  roleFloorPlan: (ids) =>
    `role_floor — подзадачи ${ids.join(", ")} идут ниже порога качества своей роли (см. role_floor и предупреждения строк); ` +
    "их результаты слабее, чем ожидает роль",
  roleAvoidedByRole: (role, model, enforced) =>
    `role_avoided_model — ${model} перечисляет ${role} в структурном avoid_roles, то есть карточка модели исключает эту роль; направьте роль на другую модель. ` +
    (enforced ? "Заблокировано настройкой defaults.enforce_role_floors" : "Только совет: явный выбор сохранён"),
  operatorPolicyBlocked: (route, effort, reasons) =>
    `operator_policy — ${route} с усилием ${effort} не проходит политику маршрутизации оператора (${reasons.join("; ")}); ` +
    "направьте подзадачу на модель и усилие в рамках политики (см. alternatives) или измените названный ключ [defaults]. " +
    "Заблокировано: план нельзя запустить",
  implicitMaxBlocked: (route) =>
    `implicit_max_effort — ни одна модель пула не обслуживает эту роль с усилием ниже max, а ближайшая (${route}) запустилась бы с max, ` +
    "что никогда не выбирается неявно. Назовите модель и задайте effort: \"max\" в подзадаче сами (если политика оператора разрешает) " +
    "или включите модель с меньшим усилием. Заблокировано: план нельзя запустить",
  effortAvoided: (route, effort) =>
    `effort_avoided — карточка ${route} помечает усилие ${effort} как нежелательное (effort_profile); выберите другое усилие. ` +
    "Только совет: явный выбор сохранён",
  designConsultKeptStronger: (vendor) =>
    `консультация по дизайну — советники от одного вендора (${vendor}), но ни одна готовая модель другого вендора (не главного агента) ` +
    "не проходит порог качества этой роли, поэтому более сильный маршрут сохранён намеренно. Только для сведения: менять ничего не нужно",
  designConsultScarceVendor: (vendor) =>
    `консультация по дизайну — все независимые советники (не главного агента) от одного вендора (${vendor}), и нет готовой модели другого независимого вендора, проходящей порог качества, ` +
    "поэтому более сильный маршрут сохранён, а независимость мнений ниже задуманной. Только для сведения: переключаться не на что; " +
    "включите или авторизуйте модель другого вендора для настоящей независимости",
  designConsultScarceHostVendor: (vendor) =>
    `консультация по дизайну — советник от того же вендора (${vendor}), что и главный агент, и нет готовой модели другого независимого вендора, проходящей порог качества, ` +
    "поэтому более сильный маршрут сохранён, а независимость этого советника ниже задуманной. Только для сведения: переключаться не на что; " +
    "включите или авторизуйте модель другого вендора для настоящей независимости",
};

const messages = { en, ru };
const TABLE_DIVIDER = "|---|-----------|------------------|--------|-------|----------|------------|-----------|---------------|";
const WAVE_TABLE_DIVIDER = "|---|------|-----------|------------------|--------|-------|----------|------------|-----------|---------------|";

// ---------------------------------------------------------------------------
// Role quality floors
// ---------------------------------------------------------------------------

/**
 * The effort the admission gate judges an automatic pick of this role on: the suggested effort, replaced by the one a pinned model
 * name (Antigravity `<model>-high`) really runs at, exactly as the runtime gate does.
 */
function judgedEffort(config: ConfigSnapshot, roleId: string, candidate: Candidate): string {
  return nativeRouteEffort(candidate.harness, candidate.model, suggestedRouteEffort(config, roleId, candidate.model));
}

/** True when the candidate, at the effort an automatic pick of this role would run it at, meets the role's floor. */
function meetsRoleFloor(config: ConfigSnapshot, roleId: string, candidate: Candidate): boolean {
  return evaluateRoleFloor(roleId, candidate, judgedEffort(config, roleId, candidate)).ok;
}

/**
 * True when the operator's routing policy (`defaults.allowed_models`, `allowed_vendors`, `max_cost_tier`, `max_effort`) lets an
 * automatic pick of this role use the candidate. Judged at the effort such a pick would run at, so a candidate that only fits
 * under the effort ceiling at a lower supported effort still competes.
 */
function allowedByOperatorPolicy(config: ConfigSnapshot, roleId: string, candidate: Candidate): boolean {
  return evaluateOperatorPolicy(config, candidate, judgedEffort(config, roleId, candidate)).ok;
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

interface Candidate {
  modelId: string;
  model: ResolvedModel;
  harness: ResolvedHarness;
}

/** The three ways a new preview routes a row; the legacy sources exist only on stored plans. */
type PlanRouteSource = "override" | "route" | "pool";

interface Selection extends Candidate {
  effort: string;
  source: PlanRouteSource;
  notes: string[];
  /** True when the subtask set its own effort; a plan-level route's effort does not pin a row. */
  effortPinned: boolean;
  /** F10a: the routed effort a `delta_review` row right-sized away (absent when nothing was right-sized). */
  baseEffort?: string;
  /** True when the pool held no eligible model for the row and the closest enabled one was shown instead. */
  poolEmpty?: boolean;
}

function isUsable(config: ConfigSnapshot, modelId: string): Candidate | undefined {
  const model = Object.hasOwn(config.models, modelId) ? config.models[modelId] : undefined;
  if (!model?.enabled) return undefined;
  const harness = Object.hasOwn(config.harnesses, model.harness) ? config.harnesses[model.harness] : undefined;
  if (!harness?.enabled) return undefined;
  return { modelId, model, harness };
}

/** True when the harness is installed and not known to be unauthenticated; without any probe data every harness counts as ready. */
function isProbeReady(health: Record<string, HarnessHealth> | undefined, candidate: Candidate): boolean {
  return readinessOf(health, candidate.model, candidate.harness) !== "unavailable";
}

/** The access envelope the candidate's driver offers in `mode`: probed when known, else the driver's static table. */
function candidateEnvelope(candidate: Candidate, mode: RunMode, health: Record<string, HarnessHealth> | undefined): ExecutionEnvelope | undefined {
  return harnessEnvelope(candidate.harness, mode, health?.[candidate.model.harness]);
}

/**
 * The one capability check every routing path shares (ranking, alternatives, consult advisors, runtime reroutes): the
 * candidate is ready and its envelope satisfies `requires`. Always true when `requires` is omitted, so routing without
 * requirements is unchanged.
 */
function satisfiesRequires(
  candidate: Candidate, mode: RunMode, health: Record<string, HarnessHealth> | undefined, requires: SubtaskRequirements | undefined,
): boolean {
  if (!requires) return true;
  const envelope = candidateEnvelope(candidate, mode, health);
  return envelope !== undefined && envelopeSatisfiesRequirements(envelope, requires).ok && isProbeReady(health, candidate);
}

/** Why a harness whose envelope fits cannot take the job right now, or undefined when it can. */
function harnessUnavailableReason(
  candidate: Candidate, filters: RoutingFilters, health: Record<string, HarnessHealth> | undefined,
): string | undefined {
  if (excluded(candidate, filters)) return "excluded";
  const cooldown = activeFailure(candidate, filters);
  if (cooldown) return `on cooldown until ${cooldown.expires_at}`;
  if (!isProbeReady(health, candidate)) return "not installed or not authenticated";
  return undefined;
}

function describeEnvelope(envelope: ExecutionEnvelope | undefined): string {
  return envelope ? `read_scope ${envelope.read_scope}, shell ${envelope.shell}` : "unknown";
}

function shortDiagnostic(failure: RuntimeDegradation): string {
  return failure.raw_error.replace(/\s+/g, " ").slice(0, 120);
}

function activeFailure(candidate: Candidate, filters: RoutingFilters): RuntimeDegradation | undefined {
  return activeDegradation(candidate.modelId, candidate.model.harness, filters.runtimeDegradations);
}

/** `filters.excludeModels` holds canonical IDs (see `canonicalModelIds`). */
function excluded(candidate: Candidate, filters: RoutingFilters, explicitHarness?: string): boolean {
  return isExcluded(candidate.modelId, candidate.model.harness, filters, explicitHarness);
}

/** Resolves aliases to canonical model IDs (deduplicated, order kept) so an excluded alias cannot slip past an ID comparison. */
function canonicalModelIds(config: ConfigSnapshot, ids: readonly string[] | undefined): string[] | undefined {
  return ids && [...new Set(ids.map((id) => canonicalModelId(config, id)))];
}

function healthScore(health: HarnessHealth | undefined): number {
  if (!health) return 0;
  if (!health.installed) return -50;
  if (health.auth_status === "unauthenticated") return -40;
  return health.auth_status === "ready" ? 5 : 1;
}

/** Tie-breaker only: a reviewed or curated card beats an auto-generated baseline card when both fit equally well. */
const METADATA_QUALITY_PENALTY = { curated: 0, reviewed: 0, template: 1, baseline: 2 } as const;

function scoreCandidate(candidate: Candidate, keywords: RegExp[], preferredTier: ModelTier | undefined, health?: HarnessHealth, degraded = false): number {
  const fit = countHits(candidate.model.best_for, keywords) * 10 - countHits(candidate.model.avoid_for, keywords) * 15;
  const tierBonus = preferredTier === candidate.model.tier ? 4 : 0;
  const stalePenalty = candidate.model.is_stale ? -1 : 0;
  const qualityPenalty = METADATA_QUALITY_PENALTY[candidate.model.metadata_quality ?? "curated"];
  const contractBonus = DRIVER_METADATA[candidate.harness.driver]?.contract === "verified" ? VERIFIED_CONTRACT_BONUS : 0;
  // Lower cost breaks ties.
  return fit - (degraded ? 45 : 0) + tierBonus + stalePenalty - qualityPenalty + contractBonus + healthScore(health) - COST_RANK[candidate.model.cost_tier] * 0.5;
}

function isAllowedBySandboxPolicy(
  config: ConfigSnapshot,
  candidate: Candidate,
  mode: RunMode,
  health?: Record<string, HarnessHealth>,
): boolean {
  return sandboxAllows(config, mode, securityGuaranteeFor(candidate.harness.driver, mode, health?.[candidate.model.harness]));
}

function sandboxViolationReason(mode: RunMode): string {
  return mode === "readonly"
    ? "cannot guarantee safe readonly execution"
    : "is unsandboxed in write mode and disabled by allow_unsandboxed_write = false";
}

/** The harness health as it applies to one model (see `healthForModel`). */
function healthForCandidate(health: HarnessHealth | undefined, candidate: Candidate): HarnessHealth | undefined {
  return healthForModel(health, candidate.model, candidate.harness);
}

function rankCandidates(
  config: ConfigSnapshot,
  taskType: string,
  mode: RunMode,
  health: Record<string, HarnessHealth> | undefined,
  filters: RoutingFilters,
  harnessFilter?: string,
): Candidate[] {
  const keywords = keywordsForRole(taskType);
  const preferredTier = preferredTierForRole(taskType);
  return Object.keys(config.models)
    .map((modelId) => isUsable(config, modelId))
    .filter((candidate): candidate is Candidate => Boolean(candidate))
    .filter((candidate) => !excluded(candidate, filters, harnessFilter))
    .filter((candidate) => !harnessFilter || candidate.model.harness === harnessFilter)
    .filter((candidate) => isAllowedBySandboxPolicy(config, candidate, mode, health))
    .filter((candidate) => filters.ignoreOperatorPolicy === true || allowedByOperatorPolicy(config, taskType, candidate))
    .filter((candidate) => satisfiesRequires(candidate, mode, health, filters.requires))
    // A hard requirement leaves no room for a harness on cooldown: it would be picked only because nothing else fits.
    .filter((candidate) => !filters.requires || !activeFailure(candidate, filters))
    .map((candidate) => {
      const degraded = Boolean(activeFailure(candidate, filters));
      const probe = healthForCandidate(health?.[candidate.model.harness], candidate);
      const available = !health || Boolean(probe?.installed && probe.auth_status !== "unauthenticated");
      // Among equally available candidates, one that meets the role's quality floor (and does not list the role in its
      // structured avoid_roles) always outranks one that does not.
      const meetsFloor = meetsRoleFloor(config, taskType, candidate);
      return { candidate, available, degraded, meetsFloor, score: scoreCandidate(candidate, keywords, preferredTier, probe, degraded) };
    })
    .sort((a, b) => Number(b.available) - Number(a.available) || Number(a.degraded) - Number(b.degraded) ||
      Number(b.meetsFloor) - Number(a.meetsFloor) || b.score - a.score || a.candidate.modelId.localeCompare(b.candidate.modelId))
    .map(({ candidate }) => candidate);
}

/** Whose explicit route is being resolved (a subtask, a plan-level route, a tournament candidate), for messages and error details. */
interface RouteOwner {
  label: string;
  details: Record<string, unknown>;
}

function subtaskOwner(subtaskId: string): RouteOwner {
  return { label: `Subtask ${subtaskId}`, details: { subtask_id: subtaskId } };
}

function requireHarness(config: ConfigSnapshot, harnessId: string, owner: RouteOwner): ResolvedHarness {
  const harness = Object.hasOwn(config.harnesses, harnessId) ? config.harnesses[harnessId] : undefined;
  if (!harness) {
    throw new PlanPreviewError("HARNESS_UNAVAILABLE", `${owner.label}: unknown harness ${JSON.stringify(harnessId)}.`, {
      ...owner.details,
      harness: harnessId,
      available_harnesses: Object.keys(config.harnesses),
    });
  }
  if (!harness.enabled) {
    throw new PlanPreviewError("HARNESS_UNAVAILABLE", `${owner.label}: harness ${JSON.stringify(harnessId)} is disabled.`, {
      ...owner.details,
      harness: harnessId,
    });
  }
  return harness;
}

function requireModel(config: ConfigSnapshot, requested: string, owner: RouteOwner): Candidate {
  let modelId: string;
  try {
    modelId = resolveModelAlias(requested, config.aliases, config.models);
  } catch (error) {
    throw new PlanPreviewError("MODEL_UNSUPPORTED", `${owner.label}: ${(error as Error).message}.`, { ...owner.details });
  }
  const model = Object.hasOwn(config.models, modelId) ? config.models[modelId] : undefined;
  if (!model) {
    throw new PlanPreviewError("MODEL_UNSUPPORTED", `${owner.label}: unknown model ${JSON.stringify(requested)}.`, {
      ...owner.details,
      model: requested,
    });
  }
  if (!model.enabled) {
    throw new PlanPreviewError("MODEL_UNSUPPORTED", `${owner.label}: model ${JSON.stringify(modelId)} is disabled.`, {
      ...owner.details,
      model: modelId,
    });
  }
  const harness = requireHarness(config, model.harness, owner);
  return { modelId, model, harness };
}

function requireEffort(candidate: Candidate, effort: string, owner: RouteOwner): string {
  if (candidate.model.efforts.includes(effort)) return effort;
  throw new PlanPreviewError(
    "MODEL_UNSUPPORTED",
    `${owner.label}: effort ${JSON.stringify(effort)} is not supported by model ${JSON.stringify(candidate.modelId)} ` +
      `(supported: ${candidate.model.efforts.join(", ")}).`,
    { ...owner.details, model: candidate.modelId, effort, supported_efforts: candidate.model.efforts },
  );
}

/** An explicit route after validation: its model exists, is enabled, belongs to the named harness and supports the effort. */
interface ResolvedRoute {
  candidate: Candidate;
  effort?: string;
}

function invalidRoute(owner: RouteOwner, message: string, details: Record<string, unknown> = {}): PlanPreviewError {
  return new PlanPreviewError("INVALID_INPUT", `${owner.label}: ${message}`, { ...owner.details, ...details });
}

/**
 * Validates one explicit route. A malformed entry is INVALID_INPUT; an unknown or disabled model, a model of another
 * harness than the one named, and an effort the model does not support are MODEL_UNSUPPORTED.
 */
function resolveRoute(config: ConfigSnapshot, route: unknown, owner: RouteOwner): ResolvedRoute {
  if (typeof route !== "object" || route === null || Array.isArray(route)) {
    throw invalidRoute(owner, "a route must be an object { model, harness?, effort? }.");
  }
  const { harness, model, effort } = route as Record<string, unknown>;
  if (!isNonBlankString(model)) throw invalidRoute(owner, "a route needs a model (ID or alias).", { missing: ["model"] });
  for (const [field, value] of [["harness", harness], ["effort", effort]] as const) {
    if (value !== undefined && !isNonBlankString(value)) throw invalidRoute(owner, `${field} must be a non-empty string.`, { key: field });
  }
  const unknownKeys = Object.keys(route).filter((key) => !(ROUTE_FIELDS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) {
    throw invalidRoute(owner, `unknown route keys ${unknownKeys.join(", ")}; a route takes model, harness and effort.`, { keys: unknownKeys });
  }
  const candidate = requireModel(config, model.trim(), owner);
  const namedHarness = isNonBlankString(harness) ? harness.trim() : undefined;
  if (namedHarness !== undefined && namedHarness !== candidate.model.harness) {
    throw new PlanPreviewError(
      "MODEL_UNSUPPORTED",
      `${owner.label}: model ${JSON.stringify(candidate.modelId)} belongs to harness ${JSON.stringify(candidate.model.harness)}, ` +
        `not ${JSON.stringify(namedHarness)}.`,
      { ...owner.details, model: candidate.modelId, harness: namedHarness },
    );
  }
  return { candidate, ...(isNonBlankString(effort) ? { effort: requireEffort(candidate, effort.trim(), owner) } : {}) };
}

/**
 * Plan-level routes keyed by canonical role. A key that names no role in the registry, and two keys that resolve to one
 * role, are INVALID_INPUT; each route is then validated by {@link resolveRoute}.
 */
function resolvePlanRoutes(config: ConfigSnapshot, routes: unknown): Map<string, ResolvedRoute> {
  const resolved = new Map<string, ResolvedRoute>();
  if (routes === undefined) return resolved;
  if (typeof routes !== "object" || routes === null || Array.isArray(routes)) {
    throw new PlanPreviewError("INVALID_INPUT", "routes must be an object mapping a role to { model, harness?, effort? }.", { field: "routes" });
  }
  const keyByRole = new Map<string, string>();
  for (const [key, route] of Object.entries(routes)) {
    const role = resolveRoleId(key);
    const field = `routes.${key}`;
    if (!Object.hasOwn(ROLES, role)) {
      throw new PlanPreviewError("INVALID_INPUT", `routes names an unknown role ${JSON.stringify(key)}.`,
        { field, role: key, available_roles: Object.keys(ROLES) });
    }
    const earlier = keyByRole.get(role);
    if (earlier !== undefined) {
      throw new PlanPreviewError("INVALID_INPUT",
        `routes keys ${JSON.stringify(earlier)} and ${JSON.stringify(key)} both name the role ${JSON.stringify(role)}; keep one.`,
        { field, role, keys: [earlier, key] });
    }
    keyByRole.set(role, key);
    resolved.set(role, resolveRoute(config, route, { label: `Route ${key}`, details: { field, role } }));
  }
  return resolved;
}

/**
 * Folds a subtask's direct `harness` / `model` / `effort` and its `override` into one explicit choice. A field given in both
 * places must name the same value (model aliases resolve first); anything else is INVALID_INPUT with the conflicting pair.
 */
function normalizeExplicitRoute(config: ConfigSnapshot, subtask: PlanSubtaskInput): NormalizedSubtask {
  const { harness, model, effort, override, ...rest } = subtask;
  const owner = subtaskOwner(subtask.id);
  if (override !== undefined && (typeof override !== "object" || override === null || Array.isArray(override))) {
    throw invalidRoute(owner, "override must be an object { harness?, model?, effort? }.", { field: "override" });
  }
  const direct: Record<string, unknown> = { harness, model, effort };
  const legacy: Record<string, unknown> = { ...override };
  const merged: { harness?: string; model?: string; effort?: string } = {};
  for (const field of ROUTE_FIELDS) {
    for (const [value, path] of [[direct[field], field], [legacy[field], `override.${field}`]] as const) {
      if (value !== undefined && !isNonBlankString(value)) throw invalidRoute(owner, `${path} must be a non-empty string.`, { field: path });
    }
    const [own, aliased] = [direct[field], legacy[field]] as Array<string | undefined>;
    const comparable = (value: string): string => field === "model" ? canonicalModelId(config, value.trim()) : value.trim();
    if (own !== undefined && aliased !== undefined && comparable(own) !== comparable(aliased)) {
      throw invalidRoute(owner, `${field} ${JSON.stringify(own)} conflicts with override.${field} ${JSON.stringify(aliased)}; name it once.`,
        { field, conflict: { field, value: own, override: aliased } });
    }
    const chosen = own ?? aliased;
    if (chosen !== undefined) merged[field] = chosen.trim();
  }
  return { ...rest, ...(Object.keys(merged).length > 0 ? { override: merged } : {}) };
}

/** The complexity that steers routing: "standard" for an exempt judging role, a missing value or an unknown one. */
function effectiveComplexity(subtask: Pick<PlanSubtaskInput, "task_type" | "complexity">, roleId: string): "fast" | "deep" | "standard" {
  if (COMPLEXITY_EXEMPT_ROLES.has(roleId) || COMPLEXITY_EXEMPT_ROLES.has(resolveRoleId(subtask.task_type))) return "standard";
  return subtask.complexity === "fast" || subtask.complexity === "deep" ? subtask.complexity : "standard";
}

/** Everything one preview's routing reads: fixed for the whole plan, so equal questions always get equal answers. */
interface RoutingContext {
  config: ConfigSnapshot;
  health: Record<string, HarnessHealth> | undefined;
  text: typeof en;
  /** Caller exclusions (canonical model IDs) and live cooldowns. */
  filters: RoutingFilters;
  /** Plan-level routes by canonical role. */
  routes: ReadonlyMap<string, ResolvedRoute>;
  /** Pool picks of this preview, so peers asking the same question share one answer. */
  memo: PoolSelectionMemo;
}

/** What narrows one row's routing beyond the subtask itself. */
interface RowRouting {
  /** The row's normalized `requires`; pool picks must satisfy it. */
  requires?: SubtaskRequirements;
  /** Vendor families the row should be independent of. A known vendor outside the set is preferred, never required. */
  avoidVendors?: ReadonlySet<string>;
  /** Models (canonical IDs) the pool must not pick for this row. */
  avoidModels?: ReadonlySet<string>;
  /**
   * Accept only an independent pool pick: ready, of a known vendor outside `avoidVendors`, and passing this check. When no
   * candidate qualifies the row is not routed at all (undefined), so the caller decides what a weaker pick means.
   */
  independentOnly?: (candidate: PoolCandidate) => boolean;
  /** An explicit route that outranks the plan's `routes[role]` (a tournament `candidate_routes` entry). */
  route?: ResolvedRoute;
  /** Skip the plan's `routes[role]`: used for a tournament candidate that must differ from the seeded first one. */
  ignorePlanRoute?: boolean;
}

function poolCandidateOf(candidate: PoolCandidate): Candidate {
  return { modelId: candidate.modelId, model: candidate.model, harness: candidate.harness };
}

/**
 * The pool's pick for a row, best first. Without extra constraints it is the memoized top candidate; an explicit effort
 * prefers a candidate that supports it, and `avoidModels` / `independentOnly` filter the ranking.
 */
function pickFromPool(
  context: RoutingContext, subtask: Pick<PlanSubtaskInput, "task_type" | "complexity">, mode: RunMode, row: RowRouting,
  options: { harnessOnly?: string; effort?: string } = {},
): PoolCandidate | undefined {
  const roleId = resolveRoleId(subtask.task_type);
  const complexity = effectiveComplexity(subtask, roleId);
  const query = {
    roleId, mode, ...(row.requires ? { requires: row.requires } : {}), ...(complexity === "standard" ? {} : { complexity }),
    ...(row.avoidVendors && row.avoidVendors.size > 0 ? { avoidVendors: row.avoidVendors } : {}),
    ...(options.harnessOnly !== undefined ? { harnessOnly: options.harnessOnly } : {}),
  };
  const avoidModels = row.avoidModels ?? new Set<string>();
  if (avoidModels.size === 0 && row.independentOnly === undefined && options.effort === undefined) return context.memo.select(query);
  const avoidVendors = row.avoidVendors ?? new Set<string>();
  const ranked = rankPoolCandidates({ config: context.config, health: context.health, filters: context.filters, ...query })
    .filter((candidate) => !avoidModels.has(candidate.modelId))
    .filter((candidate) => row.independentOnly === undefined || (candidate.readiness !== "unavailable" &&
      isKnownVendor(candidate.vendor) && !avoidVendors.has(candidate.vendor) && row.independentOnly(candidate)));
  // A candidate that cannot honour an explicit effort is skipped; with none able to, the best one stays and `requireEffort` reports it.
  return ranked.find((candidate) => options.effort === undefined || candidate.model.efforts.includes(options.effort)) ?? ranked[0];
}

/**
 * The row's route when the pool holds nothing eligible for it (operator policy, an enforced role floor, `requires`, a
 * cooldown or `avoid_roles` rule every model out): the best enabled candidate, so the row is still shown and the preview
 * flags exactly what blocks it instead of reporting an empty catalog. A subtask that pins an effort prefers a candidate
 * that supports it, so the row reports the real blocker (a floor, a policy) rather than an unsupported effort; when no
 * candidate supports the effort the best one is still returned and the effort check names it.
 */
function closestCandidate(
  context: RoutingContext, taskType: string, mode: RunMode, harnessOnly?: string, effort?: string,
): Candidate | undefined {
  const { config, health, filters } = context;
  const all = rankCandidates(config, taskType, mode, health, { ...filters, requires: undefined, ignoreOperatorPolicy: true }, harnessOnly);
  const supporting = effort === undefined ? [] : all.filter((candidate) => candidate.model.efforts.includes(effort));
  const ranked = supporting.length > 0 ? supporting : all;
  return ranked.find((candidate) => isProbeReady(health, candidate) && !activeFailure(candidate, filters)) ?? ranked[0];
}

function assertRouteSandbox(context: RoutingContext, candidate: Candidate, mode: RunMode, owner: RouteOwner): void {
  if (isAllowedBySandboxPolicy(context.config, candidate, mode, context.health)) return;
  const route = `${candidate.model.harness}/${candidate.modelId}`;
  throw new PlanPreviewError(
    "SANDBOX_POLICY_VIOLATION",
    mode === "readonly"
      ? `${owner.label}: driver ${candidate.harness.driver} cannot guarantee safe readonly execution (${route}).`
      : `${owner.label}: unsandboxed write operations are disabled by allow_unsandboxed_write = false (${route}).`,
    { ...owner.details, model: candidate.modelId, harness: candidate.model.harness, mode },
  );
}

/**
 * Routes one row, strictly in this order:
 *  1. the subtask's own harness / model ("override");
 *  2. the plan's `routes[role]`, or the row's own explicit route ("route"), whose effort the subtask's effort may refine;
 *  3. the model pool ("pool"; "override" when the subtask pinned the effort of the pool's pick).
 * An explicit route (1, 2) is never replaced: when it cannot run, the preview reports why on the row. Returns undefined
 * only when `row.independentOnly` found no independent pick.
 */
function selectModel(context: RoutingContext, subtask: NormalizedSubtask, mode: RunMode, row: RowRouting = {}): Selection | undefined {
  const { config, health, text, filters } = context;
  const override = subtask.override ?? {};
  const owner = subtaskOwner(subtask.id);
  const roleId = resolveRoleId(subtask.task_type);
  const complexity = effectiveComplexity(subtask, roleId);
  const planRoute = row.route ?? (row.ignorePlanRoute ? undefined : context.routes.get(roleId));

  let base: Candidate;
  let source: PlanRouteSource;
  let routeEffort: string | undefined;
  let poolEmpty = false;
  if (override.model) {
    base = requireModel(config, override.model, owner);
    if (override.harness && override.harness !== base.model.harness) {
      throw new PlanPreviewError(
        "MODEL_UNSUPPORTED",
        `Subtask ${subtask.id}: model ${JSON.stringify(base.modelId)} belongs to harness ${JSON.stringify(base.model.harness)}, ` +
          `not ${JSON.stringify(override.harness)}.`,
        { subtask_id: subtask.id, model: base.modelId, harness: override.harness },
      );
    }
    assertRouteSandbox(context, base, mode, owner);
    source = "override";
  } else if (override.harness) {
    const harness = requireHarness(config, override.harness, owner);
    if (!sandboxAllows(config, mode, securityGuaranteeFor(harness.driver, mode, health?.[override.harness]))) {
      throw new PlanPreviewError(
        "SANDBOX_POLICY_VIOLATION",
        `Subtask ${subtask.id}: harness ${JSON.stringify(override.harness)} ${sandboxViolationReason(mode)}.`,
        { subtask_id: subtask.id, harness: override.harness, mode },
      );
    }
    // The plan's route for the role serves a harness-only choice when it already lives on that harness.
    const onHarness = planRoute?.candidate.model.harness === override.harness ? planRoute : undefined;
    const pooled = onHarness ? undefined : pickFromPool(context, subtask, mode, { ...row, independentOnly: undefined },
      { harnessOnly: override.harness, effort: override.effort });
    const chosen = onHarness?.candidate ?? (pooled ? poolCandidateOf(pooled) : closestCandidate(context, subtask.task_type, mode, override.harness, override.effort));
    if (!chosen) {
      throw new PlanPreviewError("MODEL_UNSUPPORTED", `Subtask ${subtask.id}: harness ${JSON.stringify(override.harness)} has no enabled models.`, {
        subtask_id: subtask.id,
        harness: override.harness,
      });
    }
    base = chosen;
    routeEffort = onHarness?.effort;
    source = "override";
  } else if (planRoute) {
    base = planRoute.candidate;
    assertRouteSandbox(context, base, mode, owner);
    routeEffort = planRoute.effort;
    source = "route";
  } else {
    const pick = pickFromPool(context, subtask, mode, row, { effort: override.effort });
    if (!pick && row.independentOnly !== undefined) return undefined;
    const chosen = pick ? poolCandidateOf(pick) : closestCandidate(context, subtask.task_type, mode, undefined, override.effort);
    if (!chosen) {
      throw new PlanPreviewError("HARNESS_UNAVAILABLE", "No enabled models are available in the catalog.", {
        subtask_id: subtask.id, no_enabled_models: true,
      });
    }
    base = chosen;
    poolEmpty = pick === undefined;
    // Pinning the effort of a pool pick is the subtask's own choice of how the row runs.
    source = override.effort !== undefined ? "override" : "pool";
  }

  const notes: string[] = [];
  const active = activeFailure(base, filters);
  if (active) notes.push(text.recentFailure(active, false));
  // Without an explicit effort every route runs at the effort the pool would give its model for this role: the model's
  // default, lifted to the role's effort floor, shifted by complexity and kept under `defaults.max_effort`.
  // A model with no acceptable effort short of `max` is never picked by the pool; one named by the caller (or the last-resort
  // fallback on an empty pool) keeps the effort its own card declares, and the admission gate judges it.
  const routedEffort = routeEffort ??
    resolvePoolEffort(roleId, base.model, complexity === "standard" ? undefined : complexity, config.defaults.max_effort,
      (value) => nativeRouteEffort(base.harness, base.model, value)) ??
    base.model.default_effort;
  const pinned = override.effort !== undefined;
  const rightSizes = !pinned && subtask.delta_review === true && mode === "readonly";
  const effort = pinned ? requireEffort(base, override.effort!, owner)
    : rightSizes ? rightSizedDeltaEffort(routedEffort, base.model.efforts) : routedEffort;
  return {
    ...base, effort, source, notes, effortPinned: pinned, ...(poolEmpty ? { poolEmpty } : {}),
    // F10a: a right-sized delta row keeps its routed effort, so a run that still holds a round-1 lineage can restore it.
    ...(rightSizes && effort !== routedEffort ? { baseEffort: routedEffort } : {}),
  };
}

// ---------------------------------------------------------------------------
// Alternatives, warnings, rendering
// ---------------------------------------------------------------------------

function alternativeReason(chosen: Candidate, alternative: Candidate, text: typeof en): string {
  const reasons: string[] = [];
  const costDelta = COST_RANK[alternative.model.cost_tier] - COST_RANK[chosen.model.cost_tier];
  if (costDelta < 0) reasons.push(`${text.cheaper} (${alternative.model.cost_tier})`);
  if (costDelta > 0) reasons.push(`${text.moreExpensive} (${alternative.model.cost_tier})`);
  if (alternative.model.harness !== chosen.model.harness) reasons.push(`${text.otherHarness} (${alternative.model.harness})`);
  if (alternative.model.tier !== chosen.model.tier) reasons.push(`${text.tier} ${alternative.model.tier}`);
  return reasons.join(", ") || text.comparable;
}

/**
 * Strict independence (Option B): the vendor is known and none of the avoided vendors, and no avoided vendor is unknown
 * (an unknown vendor may be any vendor, so it never confirms independence).
 */
function isStrictlyIndependent(vendor: string, avoid: ReadonlySet<string>): boolean {
  return isKnownVendor(vendor) && !avoid.has(vendor) && !avoid.has(UNKNOWN_VENDOR);
}

/** Canonical vendor label (trimmed, lower case); a blank label is the unknown vendor, which never confirms independence. */
function normalizeVendorLabel(label: string): string {
  const normalized = label.trim().toLowerCase();
  return normalized === "" ? UNKNOWN_VENDOR : normalized;
}

function normalizedVendorSet(labels: Iterable<string> | undefined): Set<string> {
  return new Set([...(labels ?? [])].map(normalizeVendorLabel));
}

/** Vendors a review alternative should differ from: the model it replaces and the authors of the work under review. */
interface ReviewVendors {
  chosen: string;
  authors: ReadonlyMap<string, number>;
  /**
   * CONTENT_REFUSAL mode: only candidates of a known vendor that is neither `chosen` nor an author's qualify, and nothing else
   * ever fills the list (no same-vendor or unknown-vendor fallback), so the result may be empty.
   */
  strictIndependent?: boolean;
}

function pickAlternatives(
  config: ConfigSnapshot,
  chosen: Candidate,
  taskType: string,
  mode: RunMode,
  health: Record<string, HarnessHealth> | undefined,
  text: typeof en,
  filters: RoutingFilters,
  reviewVendors?: ReviewVendors,
  /** Applied before the list is capped: a candidate it rejects (at its suggested effort) is never offered. */
  keep?: (candidate: Candidate, effort: string) => boolean,
): PlanAlternative[] {
  const keywords = keywordsForRole(taskType);
  const suggestedEffort = (candidate: Candidate): string => suggestedRouteEffort(config, taskType, candidate.model);
  const floorStatus = (candidate: Candidate): RoleFloorEvaluation => evaluateRoleFloor(taskType, candidate, judgedEffort(config, taskType, candidate));
  const strict = reviewVendors?.strictIndependent === true;
  const chosenVendor = reviewVendors ? normalizeVendorLabel(reviewVendors.chosen) : undefined;
  const authorVendors = normalizedVendorSet(reviewVendors?.authors.keys());
  // Fail closed: when the vendor being replaced is unknown, no candidate can be confirmed independent of it.
  if (strict && !isKnownVendor(chosenVendor)) return [];
  const ranked = rankCandidates(config, taskType, mode, health, filters).filter((candidate) =>
    candidate.modelId !== chosen.modelId && !activeFailure(candidate, filters));
  const isReady = (candidate: Candidate): boolean => {
    const harnessHealth = healthForCandidate(health?.[candidate.model.harness], candidate);
    return !harnessHealth || (harnessHealth.installed && harnessHealth.auth_status !== "unauthenticated");
  };
  /** Strict mode offers only a candidate whose harness is probed, enabled, installed and logged in (no probes at all: offline planning). */
  const isStrictlyReady = (candidate: Candidate): boolean => isStrictlyReadyCandidate(health, candidate);
  const alternatives = ranked.flatMap((candidate): Array<{ candidate: Candidate; priority: number }> => {
    if (keep && !keep(candidate, judgedEffort(config, taskType, candidate))) return [];
    const relevant = countHits(candidate.model.best_for, keywords) > 0 || candidate.model.tier === chosen.model.tier;
    if (reviewVendors) {
      if (strict && !isStrictlyReady(candidate)) return [];
      const vendor = inferVendorFamily(candidate.model, candidate.harness.driver, candidate.harness.default_upstream_provider);
      // An author of unknown vendor may share any vendor, so no candidate is then a confirmed independent reviewer.
      if (isKnownVendor(vendor) && vendor !== chosenVendor && !authorVendors.has(vendor) && !authorVendors.has(UNKNOWN_VENDOR)) {
        return [{ candidate, priority: relevant ? 0 : 1 }];
      }
      if (strict) return [];
    }
    if (!relevant) return [];
    return [{ candidate, priority: candidate.model.harness !== chosen.model.harness ? 2 : 3 }];
  }).map((entry) => ({ ...entry, floor: floorStatus(entry.candidate) }))
    // Independence (priority) stays first; within a bucket a floor-compliant model leads.
    .sort((a, b) => Number(!isReady(a.candidate)) - Number(!isReady(b.candidate)) || a.priority - b.priority ||
      Number(!a.floor.ok) - Number(!b.floor.ok));
  return alternatives.slice(0, MAX_ALTERNATIVES).map(({ candidate, floor }) => ({
    harness: candidate.model.harness,
    model: candidate.modelId,
    effort: suggestedEffort(candidate),
    tier: candidate.model.tier,
    cost_tier: candidate.model.cost_tier,
    reason: floor.ok ? alternativeReason(chosen, candidate, text) : `${alternativeReason(chosen, candidate, text)}, below role floor`,
    ...(floor.ok ? {} : { below_role_floor: true as const }),
  }));
}

export interface RefusalAlternativesInput {
  config: ConfigSnapshot;
  /** The model that refused the content. */
  refusedModel: string;
  /** The harness the refusal was recorded on; when the model is now bound to another harness the record is stale and nothing is offered. */
  refusedHarness?: string;
  role: string;
  mode: RunMode;
  healthByHarness?: Record<string, HarnessHealth>;
  /** Vendors of the authors of the work under review; none of them is independent either. */
  authorVendors?: Iterable<string>;
  runtimeDegradations?: readonly RuntimeDegradation[];
  excludeHarnesses?: readonly string[];
  excludeModels?: readonly string[];
  requires?: SubtaskRequirements;
}

/**
 * Option B alternatives after a CONTENT_REFUSAL: only ready models of a known vendor that is neither the refuser's nor an
 * author's. There is no same-vendor or unknown-vendor fallback, so the list is empty when no independent model exists.
 */
export function pickStrictIndependentAlternatives(input: RefusalAlternativesInput): PlanAlternative[] {
  const { config, refusedModel, role, mode, healthByHarness } = input;
  const model = Object.hasOwn(config.models, refusedModel) ? config.models[refusedModel] : undefined;
  const harness = model && Object.hasOwn(config.harnesses, model.harness) ? config.harnesses[model.harness] : undefined;
  if (!model || !harness) return [];
  // Fail closed on a stale binding: the catalog now routes this model through another harness than the one that refused.
  if (input.refusedHarness !== undefined && model.harness !== input.refusedHarness) return [];
  const refuser: Candidate = { modelId: refusedModel, model, harness };
  const authors = new Map([...normalizedVendorSet(input.authorVendors)].map((vendor) => [vendor, 1] as [string, number]));
  const filters: RoutingFilters = {
    excludeHarnesses: input.excludeHarnesses, excludeModels: canonicalModelIds(config, input.excludeModels),
    runtimeDegradations: input.runtimeDegradations, requires: input.requires,
  };
  return pickAlternatives(config, refuser, role, mode, healthByHarness, en, filters,
    { chosen: inferVendorFamily(model, harness.driver, harness.default_upstream_provider), authors, strictIndependent: true });
}

/**
 * Whether a consultation replacement keeps the advisor's quality: it meets the role's floor at its suggested effort, and for a
 * floored role that prefers the deep tier it is itself deep, so a frontier advisor is never traded for a weaker model just to
 * add a vendor. Roles without a floor accept any candidate.
 */
function isFloorAdequateReplacement(taskType: string, candidate: Candidate, effort: string): boolean {
  // A structured avoid_roles hit disqualifies a replacement for any role, floored or not.
  if (!evaluateRoleFloor(taskType, candidate, effort).ok) return false;
  if (!roleQualityFloor(taskType)) return true;
  return preferredTierForRole(taskType) !== "deep" || candidate.model.tier === "deep";
}

/**
 * A pick a consultation may offer as a replacement: with health probes it must be enabled, installed, logged in and probed
 * (an unprobed model is never advertised as ready); without probes (offline planning) every candidate qualifies.
 */
function isStrictlyReadyCandidate(health: Record<string, HarnessHealth> | undefined, candidate: Candidate): boolean {
  if (!health) return true;
  const probe = healthForCandidate(health[candidate.model.harness], candidate);
  return probe !== undefined && probe.enabled && probe.installed && probe.auth_status !== "unauthenticated";
}

/** Alternatives from vendors other than the chosen model's (and the host's), for design consultations; never below the role's floor. */
function crossVendorAlternatives(
  config: ConfigSnapshot,
  chosen: Candidate,
  taskType: string,
  mode: RunMode,
  health: Record<string, HarnessHealth> | undefined,
  text: typeof en,
  filters: RoutingFilters,
  avoidVendors: ReadonlyMap<string, number>,
): PlanAlternative[] {
  const chosenVendor = inferVendorFamily(chosen.model, chosen.harness.driver, chosen.harness.default_upstream_provider);
  return pickAlternatives(config, chosen, taskType, mode, health, text, filters, { chosen: chosenVendor, authors: avoidVendors },
    // Readiness is checked before the list is capped, so a not-ready model never crowds out a ready one.
    (candidate, effort) => isStrictlyReadyCandidate(health, candidate) && isFloorAdequateReplacement(taskType, candidate, effort))
    .filter((alternative) => {
      const candidate = isUsable(config, alternative.model);
      if (!candidate) return false;
      const vendor = inferVendorFamily(candidate.model, candidate.harness.driver, candidate.harness.default_upstream_provider);
      return isKnownVendor(vendor) && !avoidVendors.has(vendor);
    });
}

interface RuntimeAlternativeInput {
  config: ConfigSnapshot;
  healthByHarness: Record<string, HarnessHealth>;
  failedHarness?: string;
  failedModel?: string;
  role?: string;
  mode: RunMode;
  failureScope: FailureScope;
  errorCode: ErrorCode;
  avoidVendors?: Iterable<string>;
  /**
   * Vendors a replacement should differ from (soft preference, unlike `avoidVendors`): other consultation advisors and the host.
   * Ready candidates of a known, different vendor rank first; an unknown vendor never counts as independent.
   */
  independentFrom?: Iterable<string>;
  runtimeDegradations?: readonly RuntimeDegradation[];
  excludeHarnesses?: readonly string[];
  excludeModels?: readonly string[];
  /** Structured error details; `limit_bytes` marks a local argv size limit that argv drivers cannot beat. */
  errorDetails?: Record<string, unknown>;
  /** Access the failed subtask needs; replacements whose envelope does not satisfy it are never suggested. */
  requires?: SubtaskRequirements;
  /**
   * `defaults.enforce_role_floors`: a replacement that breaches the (named) role's verdict floor, or lists the role in its
   * structured `avoid_roles`, is dropped instead of being ranked last, because the runner would refuse it at admission anyway.
   */
  dropBelowRoleFloor?: boolean;
}

export function suggestRuntimeAlternatives(rawInput: RuntimeAlternativeInput): PlanAlternative[] {
  const input = { ...rawInput, excludeModels: canonicalModelIds(rawInput.config, rawInput.excludeModels) };
  const { config, healthByHarness, failedHarness, failedModel, mode, failureScope, errorCode } = input;
  // A timeout is recovered by retrying the same model with a larger timeout_sec, never by switching models.
  if (errorCode === "TIMEOUT") return [];
  const failed = failedModel && Object.hasOwn(config.models, failedModel) ? config.models[failedModel] : undefined;
  const failedHarnessConfig = failed && Object.hasOwn(config.harnesses, failed.harness) ? config.harnesses[failed.harness] : undefined;
  const failedDriver = failedHarnessConfig?.driver;
  const vendor = failed && failedDriver ? inferVendorFamily(failed, failedDriver, failedHarnessConfig?.default_upstream_provider) : undefined;
  // Option B fails closed: a refuser missing from the catalog or of unknown vendor leaves nobody provably independent of it.
  if (errorCode === "CONTENT_REFUSAL" && !isKnownVendor(vendor)) return [];
  // The refusal was recorded on `failedHarness`; when the model is now bound elsewhere the catalog changed since, and the current
  // binding no longer says which vendor refused. Independence cannot be guaranteed, so nothing is suggested.
  if (errorCode === "CONTENT_REFUSAL" && failedHarness !== undefined && failed && failed.harness !== failedHarness) return [];
  const role = input.role ?? (mode === "write" ? "implementation" : "codebase_qa");
  const keywords = keywordsForRole(role);
  const preferredTier = preferredTierForRole(role);
  const avoidVendors = normalizedVendorSet(input.avoidVendors);
  const independentFrom = normalizedVendorSet(input.independentFrom);
  const contextKeywords = keywordsForRole("long_context");
  const localArgvLimit = errorCode === "PROMPT_TOO_LARGE" && input.errorDetails?.limit_bytes !== undefined;
  const candidates = Object.keys(config.models).flatMap((id) => {
    const candidate = isUsable(config, id);
    if (!candidate || excluded(candidate, input) || activeFailure(candidate, input) ||
        !isAllowedBySandboxPolicy(config, candidate, mode, healthByHarness)) return [];
    const { model, harness } = candidate;
    if (localArgvLimit && DRIVER_METADATA[harness.driver].promptDelivery === "argv") return [];
    const probe = healthForCandidate(healthByHarness[model.harness], candidate);
    if (!probe?.enabled || !probe.installed || probe.auth_status === "unauthenticated") return [];
    if (!satisfiesRequires(candidate, mode, healthByHarness, input.requires)) return [];
    const otherHarness = model.harness !== failedHarness;
    if ((failureScope === "harness" && !otherHarness) ||
        (id === failedModel && (failureScope === "model" || !otherHarness))) return [];
    const family = inferVendorFamily(model, harness.driver, harness.default_upstream_provider);
    if (avoidVendors.has(family)) return [];
    // Option B: a content refusal is rerouted only to a confirmed independent vendor, never to the refuser's or an author's.
    if (errorCode === "CONTENT_REFUSAL" &&
        !isStrictlyIndependent(family, new Set([...avoidVendors, ...independentFrom, ...(vendor ? [vendor] : [])]))) return [];
    const guarantee = securityGuaranteeFor(harness.driver, mode, probe);
    let score = scoreCandidate(candidate, keywords, preferredTier, probe);
    if (mode === "write" && guarantee !== "unsandboxed") score += 8;
    if (errorCode === "PROMPT_TOO_LARGE") score += countHits([...model.best_for, ...model.strengths], contextKeywords) * 6;
    const preferredDelivery = errorCode === "PROMPT_TOO_LARGE" && DRIVER_METADATA[harness.driver].promptDelivery !== "argv";
    const preferredRoute = failureScope === "harness" ? family !== vendor && family !== UNKNOWN_VENDOR : failureScope === "job" && otherHarness;
    const reason = preferredDelivery ? "Supports larger prompts via " + DRIVER_METADATA[harness.driver].promptDelivery :
      otherHarness ? "Role fit on another harness" : "Role fit on the same harness";
    const independent = independentFrom.size > 0 && isKnownVendor(family) && !independentFrom.has(family);
    const effort = suggestedRouteEffort(config, role, model);
    const judged = nativeRouteEffort(harness, model, effort);
    // The runner refuses a route outside the operator's routing policy at admission, so it is never offered as a replacement.
    if (!evaluateOperatorPolicy(config, candidate, judged).ok) return [];
    const floor = evaluateRoleFloor(role, candidate, judged);
    const meetsFloor = floor.ok;
    if (input.dropBelowRoleFloor === true && input.role !== undefined && !meetsFloor && (isVerdictFloorRole(role) || floor.avoidedByRole)) return [];
    return [{ id, score, preferredRoute, preferredDelivery, independent, meetsFloor, alternative: {
      harness: model.harness, model: id, effort, tier: model.tier, cost_tier: model.cost_tier,
      reason: `${reason} (${role}, ${harness.driver}, ${guarantee})${meetsFloor ? "" : ", below role floor"}`,
      ...(meetsFloor ? {} : { below_role_floor: true as const }),
    } }];
  });
  // Within one independence bucket a model that meets the role's quality floor ranks first.
  return candidates.sort((a, b) => Number(b.preferredDelivery) - Number(a.preferredDelivery) ||
    Number(b.independent) - Number(a.independent) || Number(b.meetsFloor) - Number(a.meetsFloor) ||
    Number(b.preferredRoute) - Number(a.preferredRoute) || b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 3).map(({ alternative }) => alternative);
}

export type DelegationState = "available" | "exhausted" | "unknown";
export type DelegationBlockReason = "not_installed" | "unauthenticated" | "sandbox_policy" | "cooldown" | "excluded";

export interface DelegationAvailability {
  state: DelegationState;
  usable_count: number;
  /** Enabled models whose harness has no health probe yet; never counted as blocked. */
  unknown_count: number;
  total_enabled_count: number;
  blocked_by_harness: Record<string, DelegationBlockReason>;
  /** Set only when every blocked model is blocked solely by a session cooldown. */
  earliest_retry_at?: string;
  retryable: boolean;
}

export interface DelegationAvailabilityInput {
  config: ConfigSnapshot;
  healthByHarness?: Record<string, HarnessHealth>;
  runtimeDegradations?: readonly RuntimeDegradation[];
  excludeHarnesses?: readonly string[];
  excludeModels?: readonly string[];
  /** Harnesses named by an explicit subtask override; `selectModel` lets them bypass `excludeHarnesses`. */
  explicitHarnesses?: readonly string[];
  /** Models named by an explicit subtask override; `selectModel` lets them bypass both exclusion lists. */
  explicitModels?: readonly string[];
  /**
   * Modes the delegated work needs. When non-empty, a model counts as usable only if its harness can run at least one of
   * them under the sandbox policy; otherwise it is blocked as "sandbox_policy".
   */
  modes?: readonly RunMode[];
}

/** Most informative reason first when several models of one harness are blocked differently. */
const BLOCK_REASON_PRIORITY: readonly DelegationBlockReason[] = ["not_installed", "unauthenticated", "sandbox_policy", "cooldown", "excluded"];

/**
 * Whether any enabled model could still run delegated work. A missing or inconclusive health probe counts as
 * "unknown", never as blocked, so a slow or failed probe cannot cause a false hard stop. Confirmed facts
 * (not installed, unauthenticated) outrank a cooldown, so such a harness is never reported as retryable.
 */
export function delegationAvailability(input: DelegationAvailabilityInput): DelegationAvailability {
  const { config, healthByHarness } = input;
  let usable = 0;
  let unknown = 0;
  let total = 0;
  let cooldownOnly = true;
  let earliestRetryMs: number | undefined;
  const reasonsByHarness = new Map<string, DelegationBlockReason>();
  const liveHarnesses = new Set<string>();
  const explicitHarnesses = new Set(input.explicitHarnesses);
  const explicitModels = new Set(canonicalModelIds(config, input.explicitModels));
  const excludeModels = canonicalModelIds(config, input.excludeModels);
  const requiredModes = [...new Set(input.modes ?? [])];

  const block = (harnessId: string, reason: DelegationBlockReason): void => {
    if (reason !== "cooldown") cooldownOnly = false;
    const current = reasonsByHarness.get(harnessId);
    if (!current || BLOCK_REASON_PRIORITY.indexOf(reason) < BLOCK_REASON_PRIORITY.indexOf(current)) {
      reasonsByHarness.set(harnessId, reason);
    }
  };
  const isExcluded = (modelId: string, harnessId: string): boolean => {
    if (explicitModels.has(modelId)) return false;
    return Boolean(excludeModels?.includes(modelId) ||
      (!explicitHarnesses.has(harnessId) && input.excludeHarnesses?.includes(harnessId)));
  };

  for (const modelId of Object.keys(config.models)) {
    const candidate = isUsable(config, modelId);
    if (!candidate) continue;
    total++;
    const harnessId = candidate.model.harness;
    if (isExcluded(modelId, harnessId)) {
      block(harnessId, "excluded");
      continue;
    }
    const hasProbe = Boolean(healthByHarness) && Object.hasOwn(healthByHarness!, harnessId);
    const probe = hasProbe ? healthForCandidate(healthByHarness![harnessId], candidate) : undefined;
    const conclusive = probe !== undefined && probe.probe_inconclusive !== true;
    if (conclusive && !probe.installed) {
      block(harnessId, "not_installed");
      continue;
    }
    if (conclusive && probe.auth_status === "unauthenticated") {
      block(harnessId, "unauthenticated");
      continue;
    }
    // A confirmed sandbox-policy block never lifts by waiting, so it outranks a cooldown and keeps the stop non-retryable.
    if (requiredModes.length > 0 && !requiredModes.some((mode) =>
      sandboxAllows(config, mode, securityGuaranteeFor(candidate.harness.driver, mode, probe)))) {
      block(harnessId, "sandbox_policy");
      continue;
    }
    const now = Date.now();
    const active = (input.runtimeDegradations ?? []).filter((entry) => Date.parse(entry.expires_at) > now &&
      entry.harness === harnessId && (entry.scope === "harness" || entry.model === modelId));
    if (active.length > 0) {
      block(harnessId, "cooldown");
      // The model is back once its last active cooldown expires.
      const freeAt = Math.max(...active.map((entry) => Date.parse(entry.expires_at)));
      earliestRetryMs = earliestRetryMs === undefined ? freeAt : Math.min(earliestRetryMs, freeAt);
      continue;
    }
    if (!conclusive) {
      unknown++;
      liveHarnesses.add(harnessId);
      continue;
    }
    usable++;
    liveHarnesses.add(harnessId);
  }

  if (total === 0) {
    return { state: "exhausted", usable_count: 0, unknown_count: 0, total_enabled_count: 0, blocked_by_harness: {}, retryable: false };
  }
  const state: DelegationState = usable > 0 ? "available" : unknown > 0 ? "unknown" : "exhausted";
  const blockedByHarness = Object.fromEntries([...reasonsByHarness].filter(([id]) => !liveHarnesses.has(id)));
  const retryAtMs = state === "exhausted" && cooldownOnly ? earliestRetryMs : undefined;
  return {
    state, usable_count: usable, unknown_count: unknown, total_enabled_count: total, blocked_by_harness: blockedByHarness,
    ...(retryAtMs === undefined ? {} : { earliest_retry_at: new Date(retryAtMs).toISOString() }),
    retryable: retryAtMs !== undefined,
  };
}

function shorten(text: string | undefined): string {
  if (!text) return "";
  const firstClause = text.split(/[:;]/)[0].trim();
  return firstClause.length <= NOTE_MAX_CHARS ? firstClause : `${firstClause.slice(0, NOTE_MAX_CHARS - 1).trimEnd()}…`;
}

function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function renderRow(item: PlanPreviewItem, showWave: boolean, planTags: readonly string[] = []): string {
  // Full warning text goes below the table; the cell carries only the short tag before " — ".
  const tags = [...item.warnings.map((warning) => `⚠ ${warning.split(" — ")[0]}`), ...planTags.map((tag) => `⚠ ${tag}`)];
  const prosAndRisks = [item.pros && `+ ${item.pros}`, item.risks && `− ${item.risks}`, ...tags]
    .filter(Boolean)
    .join("; ");
  const cells = [
    String(item.index),
    ...(showWave ? [String(item.wave)] : []),
    item.title,
    `${item.harness} / ${item.model}`,
    item.effort,
    item.mode,
    item.isolation,
    `${item.tier} / ${item.cost_tier}`,
    item.security_guarantee,
    prosAndRisks,
  ];
  return `| ${cells.map(escapeCell).join(" | ")} |`;
}

// ---------------------------------------------------------------------------
// Scope ownership
// ---------------------------------------------------------------------------

const GLOB_METACHARACTER = /[*?[{]/;
/** `*.md`: a single-segment extension glob without other metacharacters. */
const SIMPLE_EXTENSION_GLOB = /^\*\.([^/*?[\]{}]+)$/;
const MAX_GLOB_CACHE_ENTRIES = 512;
const globCache = new Map<string, RegExp>();
/** Display form of the repository root, which normalizes to "". */
const ROOT_SCOPE = ".";
const UNCLOSED_BRACKET_REASON = '"[" is not closed by a "]" in the same path segment';
/** V8 prefixes a RegExp syntax error with the whole generated source, which says nothing about the glob the caller wrote. */
const REGEXP_ERROR_PREFIX = /^Invalid regular expression: \/.*\/[a-z]*: /s;

/**
 * Canonical form of a repo-relative path or glob: trimmed, forward slashes, no `./` or empty segments, no trailing
 * slash. The repository root (".", "./") becomes ""; a leading "/" is kept so an absolute path never looks relative.
 */
export function normalizeScopePattern(pattern: string): string {
  const unified = pattern.trim().replace(/\\/g, "/");
  const segments = unified.split("/").filter((segment) => segment !== "" && segment !== ".");
  return `${unified.startsWith("/") ? "/" : ""}${segments.join("/")}`;
}

/** Non-blank entries, normalized; a blank entry carries no ownership and is ignored. */
function scopePatterns(scope: readonly string[]): string[] {
  return scope.filter((pattern) => typeof pattern === "string" && pattern.trim() !== "").map(normalizeScopePattern);
}

/** Whole leading segments before the first segment that contains a glob metacharacter. */
function staticScopePrefix(pattern: string): string {
  const segments = pattern.split("/");
  const firstGlob = segments.findIndex((segment) => GLOB_METACHARACTER.test(segment));
  return firstGlob === -1 ? pattern : segments.slice(0, firstGlob).join("/");
}

/** `*.md` and `*.ts` can never match one file; `*.d.ts` and `*.ts` can. */
function disjointExtensionGlobs(first: string, second: string): boolean {
  const left = SIMPLE_EXTENSION_GLOB.exec(first)?.[1]?.toLowerCase();
  const right = SIMPLE_EXTENSION_GLOB.exec(second)?.[1]?.toLowerCase();
  if (!left || !right) return false;
  return left !== right && !left.endsWith(`.${right}`) && !right.endsWith(`.${left}`);
}

function patternsOverlap(first: string, second: string): boolean {
  // Case-insensitive on purpose: on a case-insensitive file system "Src" and "src" are one directory.
  const left = staticScopePrefix(first).toLowerCase();
  const right = staticScopePrefix(second).toLowerCase();
  if (left === "" || right === "") return !disjointExtensionGlobs(first, second);
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * Conservative overlap check between two scopes: true whenever some file could belong to both. Patterns are compared
 * by their static directory prefix, so `src/a/**` and `src/b/*.ts` are disjoint while `src/**` and `src/a.ts` overlap.
 * A pattern without a static prefix (`**`, `*.ts`) overlaps everything except a simple glob of a different extension.
 */
export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  const left = scopePatterns(a);
  const right = scopePatterns(b);
  return left.some((first) => right.some((second) => patternsOverlap(first, second)));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Regex source for one path segment: `*` and `?` never cross "/", `[...]` is a class, `{a,b}` an alternation.
 * A "[" without a closing "]" is matched literally; `strict` rejects it instead (plan validation only).
 */
function segmentSource(segment: string, strict = false): string {
  let source = "";
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index];
    if (char === "*") {
      while (segment[index + 1] === "*") index++;
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[" && segment.indexOf("]", index + 2) !== -1) {
      const close = segment.indexOf("]", index + 2);
      const body = segment.slice(index + 1, close);
      const negated = body.startsWith("!") || body.startsWith("^");
      const members = (negated ? body.slice(1) : body).replace(/\\/g, "\\\\");
      source += negated ? `[^/${members}]` : `(?!/)[${members}]`;
      index = close;
    } else if (char === "{" && segment.indexOf("}", index + 1) !== -1 && !segment.slice(index + 1, segment.indexOf("}", index + 1)).includes("{")) {
      const close = segment.indexOf("}", index + 1);
      const options = segment.slice(index + 1, close).split(",").map((option) => segmentSource(option, strict));
      source += `(?:${options.join("|")})`;
      index = close;
    } else {
      if (strict && char === "[") throw new SyntaxError(UNCLOSED_BRACKET_REASON);
      source += escapeRegExp(char);
    }
  }
  return source;
}

/** `**` matches any number of whole segments; a match also covers everything below a matched directory. */
function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  const segments = pattern.split("/").filter((segment, index, all) => !(segment === "**" && all[index - 1] === "**"));
  let source = "";
  let needsSeparator = false;
  segments.forEach((segment, index) => {
    if (segment === "**") {
      if (segments.length === 1) source += ".*";
      else if (index === 0) source += "(?:.*/)?";
      else source += "(?:/.*)?";
      return;
    }
    source += `${needsSeparator ? "/" : ""}${segmentSource(segment)}`;
    needsSeparator = true;
  });
  const regex = new RegExp(`^${source}(?:/.*)?$`);
  if (globCache.size >= MAX_GLOB_CACHE_ENTRIES) globCache.clear();
  globCache.set(pattern, regex);
  return regex;
}

function patternMatches(pattern: string, file: string): boolean {
  if (pattern === "") return true;
  if (!GLOB_METACHARACTER.test(pattern)) return file === pattern || file.startsWith(`${pattern}/`);
  return globToRegExp(pattern).test(file);
}

/**
 * Whether a repo-relative file belongs to a scope. Supports exact files, directory prefixes (`src/planner` and
 * `src/planner/` both own `src/planner/preview.ts`), `*`, `?`, `**`, `[...]` and `{a,b}`. As in standard globs, `*`
 * stays inside one segment, so `*.md` owns top-level Markdown only and `**\/*.md` owns it at any depth. Case-sensitive.
 */
export function matchesScope(filePath: string, scope: readonly string[]): boolean {
  const file = normalizeScopePattern(filePath);
  if (file === "") return false;
  return scopePatterns(scope).some((pattern) => patternMatches(pattern, file));
}

/** Normalized changed files outside the scope, deduplicated in input order; an empty scope owns everything. */
export function findScopeViolations(changedFiles: readonly string[], scope: readonly string[]): string[] {
  if (scopePatterns(scope).length === 0) return [];
  const seen = new Set<string>();
  const violations: string[] = [];
  for (const changed of changedFiles) {
    const file = normalizeScopePattern(changed);
    if (file === "" || seen.has(file)) continue;
    seen.add(file);
    if (!matchesScope(file, scope)) violations.push(file);
  }
  return violations;
}

/**
 * Compiles every scope glob with the compiler `findScopeViolations` uses after a write job, so a malformed glob
 * (`[z-a]`) fails the plan up front instead of throwing once the job has already changed files. A "[" that opens no
 * class is rejected too: the runtime would silently match it as a literal character, which is never what a glob meant.
 * Blank entries are skipped, as the runtime skips them. `subtaskId` prefixes the error like other subtask errors.
 */
export function validateScopePatterns(scope: readonly string[], subtaskId?: string): void {
  for (const entry of scope) {
    if (typeof entry !== "string" || entry.trim() === "") continue;
    const pattern = normalizeScopePattern(entry);
    // Mirrors patternMatches: a pattern without metacharacters is a plain path and is never compiled.
    if (!GLOB_METACHARACTER.test(pattern)) continue;
    try {
      for (const segment of pattern.split("/")) segmentSource(segment, true);
      globToRegExp(pattern);
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      const reason = `is not a valid glob: ${cause.message.replace(REGEXP_ERROR_PREFIX, "")}`;
      const details = { field: "scope", scope_entry: entry };
      if (subtaskId !== undefined) throw subtaskError(subtaskId, `scope entry ${JSON.stringify(entry)} ${reason}.`, details);
      throw new PlanPreviewError("PLAN_REQUIRED", `Scope entry ${JSON.stringify(entry)} ${reason}.`, details);
    }
  }
}

// ---------------------------------------------------------------------------
// Plan graph: validation, expansion, references, waves
// ---------------------------------------------------------------------------

function subtaskError(subtaskId: string, message: string, details: Record<string, unknown> = {}): PlanPreviewError {
  return new PlanPreviewError("PLAN_REQUIRED", `Subtask ${JSON.stringify(subtaskId)}: ${message}`, { subtask_id: subtaskId, ...details });
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isStringList(value: unknown, allowBlank = true): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && (allowBlank || entry.trim() !== ""));
}

function isRepoRelativePattern(pattern: string): boolean {
  const unified = pattern.trim().replace(/\\/g, "/");
  return !unified.startsWith("/") && !/^[A-Za-z]:/.test(unified) && !unified.split("/").includes("..");
}

function invalidAngles(subtaskId: string, message: string, details: Record<string, unknown> = {}): PlanPreviewError {
  return new PlanPreviewError("INVALID_INPUT", `Subtask ${JSON.stringify(subtaskId)}: ${message}`,
    { subtask_id: subtaskId, field: "angles", ...details });
}

/**
 * The subtask's tournament angles, trimmed, or undefined when it has none. Refuses angles on a subtask that is not a tournament,
 * a list whose length differs from `candidates`, and any entry that is blank or longer than `MAX_TOURNAMENT_ANGLE_CHARS`.
 */
function trimmedAngles(subtask: Pick<PlanSubtaskInput, "id" | "angles" | "candidates">): string[] | undefined {
  const { id, angles, candidates } = subtask;
  if (angles === undefined) return undefined;
  if ((candidates ?? 1) < 2) throw invalidAngles(id, "angles require candidates >= 2.", { candidates });
  if (!Array.isArray(angles) || !angles.every((entry) => typeof entry === "string")) {
    throw invalidAngles(id, "angles must be a list of strings, one per candidate.");
  }
  if (angles.length !== candidates) {
    throw invalidAngles(id, `angles length (${angles.length}) must match candidates (${candidates})`, { angles_length: angles.length, candidates });
  }
  return angles.map((entry, position) => {
    const trimmed = entry.trim();
    if (trimmed.length === 0) throw invalidAngles(id, `angles[${position}] must not be empty.`, { index: position });
    if (trimmed.length > MAX_TOURNAMENT_ANGLE_CHARS) {
      throw invalidAngles(id, `angles[${position}] must be at most ${MAX_TOURNAMENT_ANGLE_CHARS} characters (got ${trimmed.length}).`,
        { index: position, length: trimmed.length, max_chars: MAX_TOURNAMENT_ANGLE_CHARS });
    }
    return trimmed;
  });
}

function validateCounts(subtask: PlanSubtaskInput): void {
  const { id, shards, candidates, judge_permutations: permutations, diversity } = subtask;
  if (shards !== undefined && (!Number.isInteger(shards) || shards < 1 || shards > MAX_SHARDS)) {
    throw new PlanPreviewError("PLAN_REQUIRED", `shards must be an integer from 1 to ${MAX_SHARDS}.`, { subtask_id: id, shards });
  }
  if (candidates !== undefined && (!Number.isInteger(candidates) || candidates < 1 || candidates > MAX_CANDIDATES)) {
    throw subtaskError(id, `candidates must be an integer from 1 to ${MAX_CANDIDATES}.`, { candidates });
  }
  if ((shards ?? 1) > 1 && (candidates ?? 1) > 1) {
    throw subtaskError(id, "shards and candidates cannot be combined: shards split one task, candidates compete on the same task.",
      { shards, candidates });
  }
  if ((candidates ?? 1) > 1 && subtask.mode === "readonly") {
    throw subtaskError(id, 'candidates runs competing write attempts and cannot be combined with mode "readonly".', { candidates });
  }
  if (permutations !== undefined && permutations !== 1 && permutations !== 2) {
    throw subtaskError(id, "judge_permutations must be 1 or 2.", { judge_permutations: permutations });
  }
  if (diversity !== undefined && !(TOURNAMENT_DIVERSITIES as readonly string[]).includes(diversity)) {
    throw subtaskError(id, `diversity must be one of ${TOURNAMENT_DIVERSITIES.join(", ")}.`, { diversity });
  }
  trimmedAngles(subtask);
  if (subtask.complexity !== undefined && !(COMPLEXITY_LEVELS as readonly string[]).includes(subtask.complexity)) {
    throw subtaskError(id, `complexity must be one of ${COMPLEXITY_LEVELS.join(", ")}.`, { field: "complexity", complexity: subtask.complexity });
  }
  if (subtask.delta_review !== undefined && typeof subtask.delta_review !== "boolean") {
    throw new PlanPreviewError("INVALID_INPUT", `Subtask ${JSON.stringify(id)}: delta_review must be true or false.`,
      { subtask_id: id, field: "delta_review", delta_review: subtask.delta_review });
  }
  if (subtask.optional !== undefined && typeof subtask.optional !== "boolean") {
    throw invalidOptional(id, "optional must be true or false.", { optional: subtask.optional });
  }
  validateCandidateRoutes(subtask);
}

function invalidOptional(subtaskId: string, message: string, details: Record<string, unknown> = {}): PlanPreviewError {
  return new PlanPreviewError("INVALID_INPUT", `Subtask ${JSON.stringify(subtaskId)}: ${message}`,
    { subtask_id: subtaskId, field: "optional", ...details });
}

/**
 * `candidate_routes` belongs to a tournament and gives every candidate one route: refused on any other subtask, on a value
 * that is not a list, and on a list whose length differs from `candidates`. The routes themselves are resolved at routing.
 */
function validateCandidateRoutes(
  subtask: Pick<PlanSubtaskInput, "id" | "candidates" | "candidate_routes" | "harness" | "model" | "override">,
): void {
  const { id, candidates, candidate_routes: routes } = subtask;
  if (routes === undefined) return;
  const invalid = (message: string, details: Record<string, unknown> = {}): PlanPreviewError =>
    new PlanPreviewError("INVALID_INPUT", `Subtask ${JSON.stringify(id)}: ${message}`, { subtask_id: id, field: "candidate_routes", ...details });
  if ((candidates ?? 1) < 2) throw invalid("candidate_routes require a tournament (candidates >= 2).", { candidates });
  if (!Array.isArray(routes)) throw invalid("candidate_routes must be a list of { model, harness?, effort? }, one per candidate.");
  if (routes.length !== candidates) {
    throw invalid(`candidate_routes length (${routes.length}) must match candidates (${candidates}).`,
      { candidate_routes_length: routes.length, candidates });
  }
  const named = [subtask.harness, subtask.model, subtask.override?.harness, subtask.override?.model].some((value) => value !== undefined);
  if (named) {
    throw invalid("candidate_routes cannot be combined with a harness or model named on the same subtask (harness, model, override): " +
      "the subtask's own route would outrank every candidate's.");
  }
}

/**
 * `optional: true` marks a result nothing waits for, so it is allowed only on an independent readonly leaf: refused on a
 * write subtask, a tournament, a judge or a verdict gate, a generated workflow stage, and any subtask another one names in
 * `depends_on`, `inputs` or `cwd_from`.
 */
function validateOptionalSubtasks(
  subtasks: readonly NormalizedSubtask[], generatedIds: ReadonlySet<string>, expanded: Pick<ExpandedPlan, "items" | "references">,
): void {
  // A reference may name a requested ID or any expanded one (`a#1`, `a@2`, `a.judge`, `a.judge#2`); both map back to the requested subtask.
  const originOf = new Map(expanded.items.map((item) => [item.id, item.origin]));
  const requestedId = (reference: string): string => (expanded.references.has(reference) ? reference : originOf.get(reference) ?? reference);
  const readerOf = new Map<string, string>();
  for (const subtask of subtasks) {
    const targets = [...(subtask.depends_on ?? []), ...(subtask.inputs ?? []).map((edge) => edge.from), ...(subtask.cwd_from ? [subtask.cwd_from] : [])];
    for (const target of targets) {
      const origin = requestedId(target);
      if (!readerOf.has(origin)) readerOf.set(origin, subtask.id);
    }
  }
  for (const subtask of subtasks) {
    if (subtask.optional !== true) continue;
    const { id } = subtask;
    if (generatedIds.has(id)) throw invalidOptional(id, "a generated workflow stage cannot be optional.");
    if ((subtask.mode ?? defaultModeForRole(subtask.task_type)) === "write") {
      throw invalidOptional(id, "optional is allowed only on a readonly subtask; a write subtask's result is always needed.", { mode: "write" });
    }
    if ((subtask.candidates ?? 1) > 1) throw invalidOptional(id, "a tournament cannot be optional.", { candidates: subtask.candidates });
    if (resolveRoleId(subtask.task_type) === "judge" || subtask.output === "verdict" || subtask.output === "judge") {
      throw invalidOptional(id, "a judge or a verdict gate cannot be optional: its result decides whether the plan may integrate.",
        { task_type: subtask.task_type, ...(subtask.output ? { output: subtask.output } : {}) });
    }
    const reader = readerOf.get(id);
    if (reader !== undefined) {
      throw invalidOptional(id, `subtask ${JSON.stringify(reader)} depends on it (depends_on, inputs or cwd_from), so it is not an independent leaf.`,
        { referenced_by: reader });
    }
  }
}

function validateLinks(subtask: PlanSubtaskInput): void {
  const { id } = subtask;
  if (subtask.output !== undefined && !isContractKind(subtask.output)) {
    throw subtaskError(id, `output must be one of ${CONTRACT_KINDS.join(", ")}.`, { output: subtask.output });
  }
  if (subtask.depends_on !== undefined && !isStringList(subtask.depends_on, false)) {
    throw subtaskError(id, "depends_on must be a list of subtask ids.", { field: "depends_on" });
  }
  if (subtask.scope !== undefined) {
    if (!isStringList(subtask.scope, false)) throw subtaskError(id, "scope must be a list of non-empty paths or globs.", { field: "scope" });
    const outside = subtask.scope.find((pattern) => !isRepoRelativePattern(pattern));
    if (outside !== undefined) {
      throw subtaskError(id, `scope entries must be repo-relative paths or globs without "..": ${JSON.stringify(outside)}.`, { scope_entry: outside });
    }
    validateScopePatterns(subtask.scope, id);
  }
  if (subtask.acceptance !== undefined && !isStringList(subtask.acceptance)) {
    throw subtaskError(id, "acceptance must be a list of strings.", { field: "acceptance" });
  }
  if (subtask.inputs !== undefined && !(Array.isArray(subtask.inputs) && subtask.inputs.every((edge) =>
    typeof edge === "object" && edge !== null && isNonBlankString(edge.from) &&
    (ARTIFACT_INPUT_PARTS as readonly string[]).includes(edge.part)))) {
    throw subtaskError(id, `inputs must be a list of { from: <subtask id>, part: ${ARTIFACT_INPUT_PARTS.join(" | ")} }.`, { field: "inputs" });
  }
  if (subtask.cwd_from !== undefined && !isNonBlankString(subtask.cwd_from)) {
    throw subtaskError(id, "cwd_from must be a subtask id.", { field: "cwd_from" });
  }
  if (subtask.prompt !== undefined && typeof subtask.prompt !== "string") {
    throw subtaskError(id, "prompt must be a string.", { field: "prompt" });
  }
  if (subtask.prompt !== undefined && Buffer.byteLength(subtask.prompt, "utf8") > MAX_SUBTASK_PROMPT_BYTES) {
    throw subtaskError(id, `prompt is larger than ${MAX_SUBTASK_PROMPT_BYTES} UTF-8 bytes; shorten it or put the detail in a file the subtask reads.`,
      { field: "prompt", prompt_bytes: Buffer.byteLength(subtask.prompt, "utf8"), max_bytes: MAX_SUBTASK_PROMPT_BYTES });
  }
}

/**
 * Checks IDs twice: on the caller's subtasks before expansion (so `a` + sharded `a` is rejected even though `a`, `a#1`,
 * `a#2` would be distinct), and on the expanded list (so a literal `a#1` cannot collide with a generated ID).
 */
function validateSubtasks(subtasks: readonly Pick<PlanSubtaskInput, "id">[], stage: "requested" | "expanded"): void {
  if (subtasks.length === 0) {
    throw new PlanPreviewError("PLAN_REQUIRED", "A plan preview needs at least one subtask.");
  }
  const seen = new Set<string>();
  for (const subtask of subtasks) {
    if (!subtask.id?.trim()) throw new PlanPreviewError("PLAN_REQUIRED", "Every subtask needs a non-empty id.");
    if (seen.has(subtask.id)) {
      const message = stage === "requested"
        ? `Duplicate subtask id ${JSON.stringify(subtask.id)}.`
        : `Duplicate subtask id ${JSON.stringify(subtask.id)}: it collides with a generated shard id (<id>#<n>), ` +
          "tournament candidate id (<id>@<n>) or judge id (<id>.judge); rename the subtask.";
      throw new PlanPreviewError("PLAN_REQUIRED", message, { subtask_id: subtask.id });
    }
    seen.add(subtask.id);
  }
}

interface TournamentGroup {
  id: string;
  candidates: string[];
  judges: string[];
  diversity: TournamentDiversity;
}

interface ExpandedPlan {
  items: ExpandedSubtask[];
  /** Requested ID -> the IDs a reference to it stands for: its shards, or a tournament's judge(s). */
  references: Map<string, string[]>;
  /** Requested IDs that expanded into several working copies, so they cannot serve as a single `cwd_from`. */
  multiItem: Map<string, string[]>;
  tournaments: TournamentGroup[];
}

function expandTournament(
  base: ExpandedSubtask, count: number, diversity: TournamentDiversity, permutations: 1 | 2, plan: ExpandedPlan,
  angles?: readonly string[], candidateRoutes?: readonly PlanRouteInput[],
): void {
  const candidateIds = Array.from({ length: count }, (_unused, position) => `${base.id}@${position + 1}`);
  const judgeIds = permutations === 2 ? [`${base.id}.judge`, `${base.id}.judge#2`] : [`${base.id}.judge`];
  const forced = base.isolation === "shared";
  const candidates = candidateIds.map((id, position): ExpandedSubtask => ({
    ...base, id, title: `${base.title} [candidate ${position + 1}/${count}]`,
    mode: "write", generatedMode: base.mode === undefined, output: base.output ?? "patch_report",
    ...(forced ? { isolation: "worktree" as const, isolationForced: "candidate" as const } : {}),
    tournament: { group: base.id, candidateIndex: position + 1 },
    ...(angles?.[position] !== undefined ? { approach_angle: angles[position] } : {}),
    ...(candidateRoutes?.[position] !== undefined ? { candidateRoute: candidateRoutes[position] } : {}),
  }));
  // Judges are fresh nodes: they inherit neither the candidates' override nor their prompt, only what they judge against.
  const judges = judgeIds.map((id, position): ExpandedSubtask => ({
    id, origin: base.id, task_type: "judge", mode: "readonly", generatedMode: true, output: "judge",
    title: position === 0 ? `${base.title} [blind judge]` : `${base.title} [blind judge, reversed order]`,
    depends_on: [...candidateIds],
    ...(base.acceptance ? { acceptance: [...base.acceptance] } : {}),
    tournament: { group: base.id, judgePermutation: position + 1, judgeCandidates: [...candidateIds] },
  }));
  plan.items.push(...candidates, ...judges);
  plan.references.set(base.id, judgeIds);
  plan.multiItem.set(base.id, candidateIds);
  plan.tournaments.push({ id: base.id, candidates: candidateIds, judges: judgeIds, diversity });
}

/** Splits shards into `<id>#<n>` and tournaments into `<id>@<n>` + `<id>.judge`; write shards are forced into worktrees. */
function expandSubtasks(subtasks: readonly NormalizedSubtask[]): ExpandedPlan {
  const plan: ExpandedPlan = { items: [], references: new Map(), multiItem: new Map(), tournaments: [] };
  for (const { shards, candidates, angles, diversity, judge_permutations: permutations, candidate_routes: candidateRoutes, ...subtask } of subtasks) {
    const base: ExpandedSubtask = { ...subtask, origin: subtask.id };
    if (candidates !== undefined && candidates > 1) {
      expandTournament(base, candidates, diversity ?? "vendor", permutations ?? 1, plan, trimmedAngles({ id: subtask.id, angles, candidates }),
        candidateRoutes);
      continue;
    }
    if (shards === undefined || shards === 1) {
      plan.items.push(base);
      plan.references.set(base.id, [base.id]);
      continue;
    }
    const isWrite = (subtask.mode ?? defaultModeForRole(subtask.task_type)) === "write";
    const forced = isWrite && subtask.isolation === "shared";
    const shardItems = Array.from({ length: shards }, (_unused, position): ExpandedSubtask => ({
      ...base,
      id: `${subtask.id}#${position + 1}`,
      title: `${subtask.title} [shard ${position + 1}/${shards}]`,
      shardIndex: position + 1,
      ...(forced ? { isolation: "worktree" as const, isolationForced: "shard" as const } : {}),
    }));
    const shardIds = shardItems.map((item) => item.id);
    plan.items.push(...shardItems);
    plan.references.set(subtask.id, shardIds);
    plan.multiItem.set(subtask.id, shardIds);
  }
  return plan;
}

interface ResolvedLinks {
  /** Effective dependencies: declared ones plus every artifact producer, deduplicated in that order. */
  dependsOn: string[];
  /** Producers that are only read as evidence: `inputs[].from` that no declared `depends_on`, `cwd_from` or judged candidate gates on, directly or through a gating dependency. */
  evidenceOnlyInputs: string[];
  inputs?: ArtifactInputEdge[];
  cwdFrom?: string;
}

/** Rewrites `depends_on`, `inputs[].from` and `cwd_from` to expanded IDs and folds every producer into the dependencies. */
function resolveLinks(plan: ExpandedPlan): Map<string, ResolvedLinks> {
  const finalIds = new Set(plan.items.map((item) => item.id));
  const resolved = new Map<string, ResolvedLinks>();
  /** Producers each node waits on by declaration (`depends_on`, `cwd_from`, judged candidates), apart from the inputs it only reads. */
  const gatingDirect = new Map<string, Set<string>>();
  for (const item of plan.items) {
    const resolve = (reference: string, field: string): string[] => {
      const targets = plan.references.get(reference) ?? (finalIds.has(reference) ? [reference] : undefined);
      if (!targets) {
        throw subtaskError(item.origin, `${field} references unknown subtask id ${JSON.stringify(reference)}.`, { field, reference });
      }
      if (reference === item.origin || targets.includes(item.id)) {
        throw subtaskError(item.origin, `${field} references the subtask itself (${JSON.stringify(reference)}); a subtask cannot depend on itself.`,
          { field, reference });
      }
      return targets;
    };
    const dependsOn = new Set<string>();
    for (const reference of item.depends_on ?? []) resolve(reference, "depends_on").forEach((id) => dependsOn.add(id));
    // Gating edges are the ones the author declared as approval or ordering; an input alone only supplies evidence.
    const gating = new Set<string>([...dependsOn, ...(item.tournament?.judgeCandidates ?? [])]);
    const edges = new Map<string, ArtifactInputEdge>();
    for (const edge of item.inputs ?? []) {
      for (const from of resolve(edge.from, "inputs.from")) edges.set(`${from}\u0000${edge.part}`, { from, part: edge.part });
    }
    const inputs = item.inputs ? [...edges.values()] : undefined;
    inputs?.forEach((edge) => dependsOn.add(edge.from));
    let cwdFrom: string | undefined;
    if (item.cwd_from !== undefined) {
      const several = plan.multiItem.get(item.cwd_from);
      if (several) {
        throw subtaskError(item.origin, `cwd_from ${JSON.stringify(item.cwd_from)} expands to several subtasks (${several.join(", ")}); ` +
          "name exactly one of them.", { field: "cwd_from", reference: item.cwd_from, candidates: several });
      }
      [cwdFrom] = resolve(item.cwd_from, "cwd_from");
      dependsOn.add(cwdFrom);
      gating.add(cwdFrom);
    }
    gatingDirect.set(item.id, gating);
    resolved.set(item.id, { dependsOn: [...dependsOn], evidenceOnlyInputs: [], ...(inputs ? { inputs } : {}), ...(cwdFrom ? { cwdFrom } : {}) });
  }
  // Everything a node is gated by: its gating dependencies and, recursively, theirs (a cycle is rejected later by the wave computation).
  const closures = new Map<string, Set<string>>();
  const gatingClosure = (id: string, visiting: ReadonlySet<string> = new Set()): ReadonlySet<string> => {
    const known = closures.get(id);
    if (known) return known;
    const closure = new Set<string>();
    if (!visiting.has(id)) {
      for (const dependency of gatingDirect.get(id) ?? []) {
        closure.add(dependency);
        for (const transitive of gatingClosure(dependency, new Set([...visiting, id]))) closure.add(transitive);
      }
      closures.set(id, closure);
    }
    return closure;
  };
  for (const [id, links] of resolved) {
    // A producer already gating through a declared dependency (a spec behind its critic) is not evidence-only just because it is also an input.
    const gated = gatingClosure(id);
    links.evidenceOnlyInputs = [...new Set((links.inputs ?? []).map((edge) => edge.from).filter((from) => !gated.has(from)))];
  }
  return resolved;
}

/** Follows unresolved dependencies from the first stuck node until one repeats; every stuck node has a stuck dependency. */
function findCycle(items: readonly ExpandedSubtask[], links: ReadonlyMap<string, ResolvedLinks>, done: ReadonlyMap<string, number>): string[] {
  const stuck = (id: string): boolean => !done.has(id);
  let current = items.find((item) => stuck(item.id))!.id;
  const path: string[] = [];
  const position = new Map<string, number>();
  while (!position.has(current)) {
    position.set(current, path.length);
    path.push(current);
    current = links.get(current)!.dependsOn.find(stuck)!;
  }
  return path.slice(position.get(current));
}

/** Kahn's algorithm: rejects cycles and gives each item wave 1 + its latest dependency's wave (1 without dependencies). */
function computeWaves(items: readonly ExpandedSubtask[], links: ReadonlyMap<string, ResolvedLinks>): { waveById: Map<string, number>; waves: string[][] } {
  const pending = new Map(items.map((item) => [item.id, links.get(item.id)!.dependsOn.length]));
  const dependents = new Map<string, string[]>();
  for (const item of items) {
    for (const dependency of links.get(item.id)!.dependsOn) dependents.set(dependency, [...(dependents.get(dependency) ?? []), item.id]);
  }
  const queue = items.filter((item) => pending.get(item.id) === 0).map((item) => item.id);
  const waveById = new Map<string, number>();
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    const dependencies = links.get(id)!.dependsOn;
    waveById.set(id, dependencies.length === 0 ? 1 : 1 + Math.max(...dependencies.map((dependency) => waveById.get(dependency)!)));
    for (const next of dependents.get(id) ?? []) {
      const left = pending.get(next)! - 1;
      pending.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  if (waveById.size < items.length) {
    const cycle = findCycle(items, links, waveById);
    throw new PlanPreviewError("PLAN_REQUIRED", `Dependency cycle detected in plan subtasks: ${[...cycle, cycle[0]].join(" -> ")}.`, { cycle });
  }
  const waves = Array.from({ length: Math.max(...waveById.values()) }, (): string[] => []);
  for (const item of items) waves[waveById.get(item.id)! - 1].push(item.id);
  return { waveById, waves };
}

/** Transitive dependencies of every item; built in wave order, so each dependency's own set is complete when it is read. */
function computeAncestors(waves: readonly string[][], links: ReadonlyMap<string, ResolvedLinks>): Map<string, Set<string>> {
  const ancestors = new Map<string, Set<string>>();
  for (const id of waves.flat()) {
    const reachable = new Set<string>();
    for (const dependency of links.get(id)!.dependsOn) {
      reachable.add(dependency);
      for (const transitive of ancestors.get(dependency)!) reachable.add(transitive);
    }
    ancestors.set(id, reachable);
  }
  return ancestors;
}

/**
 * Two items may run at the same time exactly when neither reaches the other through dependencies: readiness is decided
 * per node, so a writer in wave 2 still overlaps an unrelated writer in wave 1 that is slow to finish.
 */
function mayRunConcurrently(first: string, second: string, ancestors: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  return first !== second && !ancestors.get(first)!.has(second) && !ancestors.get(second)!.has(first);
}

/**
 * Groups items linked by "may run concurrently" (connected components, in plan order); every member of a returned group
 * overlaps at least one other member. Items that overlap no other item are left out.
 */
function concurrentGroups<T extends { id: string }>(items: readonly T[], ancestors: ReadonlyMap<string, ReadonlySet<string>>): T[][] {
  const assigned = new Set<string>();
  const groups: T[][] = [];
  for (const seed of items) {
    if (assigned.has(seed.id)) continue;
    assigned.add(seed.id);
    const group = [seed];
    for (let head = 0; head < group.length; head++) {
      for (const other of items) {
        if (assigned.has(other.id) || !mayRunConcurrently(group[head].id, other.id, ancestors)) continue;
        assigned.add(other.id);
        group.push(other);
      }
    }
    if (group.length >= 2) groups.push(group.sort((left, right) => items.indexOf(left) - items.indexOf(right)));
  }
  return groups;
}

/** Expanded producer ID -> the subtasks that inspect its worktree through `cwd_from`, in plan order. */
function cwdFromReaders(items: readonly ExpandedSubtask[], links: ReadonlyMap<string, ResolvedLinks>): Map<string, string[]> {
  const readers = new Map<string, string[]>();
  for (const item of items) {
    const producer = links.get(item.id)!.cwdFrom;
    if (producer !== undefined) readers.set(producer, [...(readers.get(producer) ?? []), item.id]);
  }
  return readers;
}

/** A `cwd_from` reader runs inside its producer's finished worktree, so an explicitly shared producer leaves it nothing to inspect. */
function assertCwdFromProducersIsolated(items: readonly ExpandedSubtask[], readers: ReadonlyMap<string, string[]>): void {
  for (const item of items) {
    const itemReaders = readers.get(item.id);
    if (!itemReaders || item.isolation !== "shared") continue;
    const named = itemReaders.map((id) => JSON.stringify(id)).join(", ");
    throw subtaskError(item.origin,
      `isolation "shared" is not allowed because ${named} ${itemReaders.length === 1 ? "inspects" : "inspect"} the worktree of ` +
        `${JSON.stringify(item.id)} through cwd_from; a cwd_from target must use isolation "worktree" (omit isolation to get it).`,
      { field: "isolation", isolation: item.isolation, cwd_from_readers: [...itemReaders] });
  }
}

function expandWorkflowSubtasks(workflow: WorkflowSpec, extra: PlanSubtaskInput[] | undefined): ReturnType<typeof expandWorkflow> {
  try {
    return expandWorkflow(workflow, extra);
  } catch (cause) {
    if (cause instanceof WorkflowSpecError) throw new PlanPreviewError(cause.code, cause.message, cause.details);
    throw cause;
  }
}

/** The driver a label names, either by its kind ("antigravity") or by its default binary ("agy"). */
function driverForLabel(label: string): DriverKind | undefined {
  const drivers = Object.keys(DRIVER_METADATA) as DriverKind[];
  return drivers.find((driver) => driver === label) ?? drivers.find((driver) => DRIVER_METADATA[driver].defaultBinary === label);
}

/**
 * Maps a free-form vendor label ("zai", "Claude", "codex", "agy") to the catalog's vendor family; unknown labels stay as typed.
 * A driver kind or binary name maps through that driver's native vendor first, so "codex" means "openai".
 */
export function normalizeHostVendor(value: string | undefined): string | undefined {
  const label = value?.trim().toLowerCase();
  if (!label) return undefined;
  const driver = driverForLabel(label);
  const nativeVendor = driver && DRIVER_METADATA[driver].nativeVendor;
  if (nativeVendor) return nativeVendor;
  // "pi" has no native vendor, so an unrecognized label falls through unchanged.
  return inferVendorFamily({ harness: label, cli_model: label }, "pi");
}

interface SelectedSubtask { subtask: PlanSubtaskInput & { workflowNode?: boolean }; mode: RunMode; category?: string; vendor: string }

/**
 * A plan is a design consultation when asked for explicitly, or (intent omitted) when it pairs concurrent readonly
 * `architecture` and `second_opinion` advisors (all readonly). A sequential fan-in where `second_opinion` depends on
 * upstream `architecture` nodes is a review pipeline, not a side-by-side consultation.
 */
function isDesignConsultation(
  selected: SelectedSubtask[], intent: PlanIntent | undefined, ancestors: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (intent === "design_consult") return true;
  if (intent !== undefined) return false;
  if (!selected.every(({ mode }) => mode === "readonly")) return false;
  const arch = selected.filter(({ subtask }) => resolveRoleId(subtask.task_type) === "architecture");
  const second = selected.filter(({ subtask }) => resolveRoleId(subtask.task_type) === "second_opinion");
  return arch.some((a) => second.some((s) => mayRunConcurrently(a.subtask.id, s.subtask.id, ancestors)));
}

/**
 * How a review row relates to the plan's other authors: "same" vendor, "unverified" when any vendor involved is unknown
 * (it may match), or undefined when the plan has no other author or the vendors are known and different.
 */
function reviewIndependence(vendor: string, isAuthor: boolean, authorVendors: ReadonlyMap<string, number>): "same" | "unverified" | undefined {
  const others = [...authorVendors].flatMap(([name, count]) => count - (isAuthor && name === vendor ? 1 : 0) > 0 ? [name] : []);
  if (others.length === 0) return undefined;
  if (!isKnownVendor(vendor) || others.some((name) => !isKnownVendor(name))) return "unverified";
  return others.includes(vendor) ? "same" : undefined;
}

interface UpstreamProducers {
  /** Every artifact producer the reviewer depends on: direct ones and, through upstream reviews, theirs (reviews included). */
  all: string[];
  /** The reviewer's own direct producers (`depends_on`, `inputs[].from`, `cwd_from`). */
  direct: string[];
}

/**
 * The subtasks a reviewer actually judges: its direct producers (`depends_on`, `inputs[].from`, `cwd_from`), and through
 * every upstream review that review's producers too, so a coherence review after per-item verifiers is checked against
 * the verifiers and the items both. An upstream review of the same worktree (same `cwd_from`, e.g. the spec review before a
 * code review) is a sibling check of one author, not a producer, so only its own producers count.
 */
function upstreamProducers(id: string, links: ReadonlyMap<string, ResolvedLinks>, isReview: (id: string) => boolean): UpstreamProducers {
  const ownWorktree = links.get(id)!.cwdFrom;
  const all = new Set<string>();
  const direct = new Set<string>();
  const visited = new Set<string>();
  // Breadth-first, so every direct producer is visited (and marked direct) before anything reached through a review.
  const pending = links.get(id)!.dependsOn.map((next) => ({ next, isDirect: true }));
  while (pending.length > 0) {
    const { next, isDirect } = pending.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    const review = isReview(next);
    const sibling = review && ownWorktree !== undefined && links.get(next)!.cwdFrom === ownWorktree;
    if (!sibling) {
      all.add(next);
      if (isDirect) direct.add(next);
    }
    if (review) pending.push(...links.get(next)!.dependsOn.map((dependency) => ({ next: dependency, isDirect: false })));
  }
  return { all: [...all], direct: [...direct] };
}

/** An ultraplan explorer node: `explore_<n>`, optionally namespaced by a deliverable (`<deliverable>.explore_<n>`). */
const EXPLORER_NODE_ID = /(?:^|\.)explore_\d+$/;

const UNIFIED_DELTA_REVIEW_ID =new RegExp(`(?:^|\\.)${UNIFIED_REVIEW_NODE_ID}_r\\d+$`);

/**
 * The single combined reviewer of `review_mode: "unified"`: the workflow's own node (`unified_review`, `<id>.unified_review`)
 * or a later round's delta re-review of it (`unified_review_r<N>`, which a caller appends as an ordinary subtask).
 */
function isUnifiedReviewNode(subtask: ExpandedSubtask): boolean {
  const origin = subtask.origin;
  const initial = subtask.workflowNode === true && (origin === UNIFIED_REVIEW_NODE_ID || origin.endsWith(`.${UNIFIED_REVIEW_NODE_ID}`));
  return initial || UNIFIED_DELTA_REVIEW_ID.test(origin);
}

/** Independence of a reviewer from its own producers: "same" vendor, "unverified" when any vendor is unknown, else undefined. */
function producerIndependence(vendor: string, producerVendors: readonly string[]): "same" | "unverified" | undefined {
  if (!isKnownVendor(vendor) || producerVendors.some((name) => !isKnownVendor(name))) return "unverified";
  return producerVendors.includes(vendor) ? "same" : undefined;
}

/** Roles that give a design consultation its independent perspectives; research, reviews of work, judges and support do not. */
const CONSULT_ADVISOR_ROLES: ReadonlySet<string> = new Set(["architecture", "second_opinion", "security", "root_cause"]);

/**
 * Readonly consultation advisors only: a subtask whose role is an advisor role, or a node a consultation workflow generated.
 * A research, ui_review, spec_review or judge row is the host's own legwork or a verdict on work, so its vendor is not checked.
 */
function advisoryIndexes(selected: SelectedSubtask[], consultWorkflow: boolean): number[] {
  return selected.flatMap(({ subtask, mode, category }, index) => {
    if (mode !== "readonly" || category === "support") return [];
    const advisor = CONSULT_ADVISOR_ROLES.has(resolveRoleId(subtask.task_type)) ||
      (consultWorkflow && subtask.workflowNode === true);
    return advisor ? [index] : [];
  });
}

/** Known vendors that two or more advisors share: each such advisor adds no independent perspective. */
function duplicatedAdvisorVendors(advisorVendors: readonly string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const vendor of advisorVendors) {
    if (isKnownVendor(vendor)) counts.set(vendor, (counts.get(vendor) ?? 0) + 1);
  }
  return new Set([...counts].flatMap(([vendor, count]) => count >= 2 ? [vendor] : []));
}

function summarizeTimeouts(defaults: ConfigSnapshot["defaults"]): PlanTimeoutSummary {
  return {
    default_timeout_sec: defaults.default_timeout_sec,
    high_effort_timeout_sec: defaults.high_effort_timeout_sec,
    max_timeout_sec: defaults.max_timeout_sec,
    auto_extend_timeout: defaults.auto_extend_timeout,
    idle_timeout_sec: defaults.idle_timeout_sec,
    timeout_extension_sec: defaults.timeout_extension_sec,
    activity_window_sec: defaults.activity_window_sec,
  };
}

function summarizeConcurrency(
  config: ConfigSnapshot, items: PlanPreviewItem[], known: Record<string, HarnessConcurrencyInfo> | undefined,
  live: PlanLiveConcurrency | undefined,
): PlanConcurrencySummary {
  const planned = new Map<string, number>();
  for (const item of items) planned.set(item.harness, (planned.get(item.harness) ?? 0) + 1);
  const perHarness: PlanConcurrencySummary["per_harness"] = {};
  for (const [harnessId, count] of planned) {
    const harness = config.harnesses[harnessId];
    const info = known?.[harnessId]
      ?? resolveHarnessConcurrency({ harnessId, harness, defaults: config.defaults, cliLimits: emptyCliLimits(harness.driver) });
    perHarness[harnessId] = {
      ...info, planned_subtasks: count,
      ...(live ? { session_active: live.harness_active?.[harnessId] ?? 0 } : {}),
    };
  }
  const { max_concurrency, host_max_concurrency, concurrency_scope, max_queue_size } = config.defaults;
  return {
    global_max_concurrency: max_concurrency,
    session_max_concurrency: max_concurrency,
    host_max_concurrency: Math.max(host_max_concurrency, max_concurrency),
    concurrency_scope,
    ...(live ? { session_id: live.session_id, session_active: live.session_active, host_active: live.host_active } : {}),
    max_queue_size,
    per_harness: perHarness,
  };
}

function isStructuredErrorLike(value: unknown): value is StructuredError {
  return typeof value === "object" && value !== null && "code" in value && "message" in value && "retryable" in value;
}

/** Checks that a requested subtask is allowed to carry `requires` (readonly-only, non-tournament, with `cwd` when paths are given). */
function assertSubtaskRequiresAllowed(subtask: PlanSubtaskInput, input: BuildPlanPreviewInput): void {
  if (subtask.requires === undefined) return;
  const raw = subtask.requires;
  const mode = subtask.mode ?? defaultModeForRole(subtask.task_type);
  if (mode === "write" || (subtask.candidates ?? 1) > 1) {
    throw new PlanPreviewError("INVALID_INPUT",
      `Subtask ${JSON.stringify(subtask.id)}: requires applies to readonly subtasks only; a write subtask ${(subtask.candidates ?? 1) > 1 ? "(tournament candidates write) " : ""}` +
        'runs in a sandbox that confines it to its worktree. Set mode: "readonly" or remove requires.',
      { subtask_id: subtask.id, field: "requires", mode: "write" });
  }
  const paths = typeof raw === "object" && raw !== null ? (raw as SubtaskRequirements).external_read_paths : undefined;
  if (Array.isArray(paths) && paths.length > 0 && !input.cwd?.trim()) {
    throw new PlanPreviewError("INVALID_INPUT",
      `Subtask ${JSON.stringify(subtask.id)}: cwd is required to evaluate requires.external_read_paths (paths inside the working directory are dropped, ` +
        "the rest are checked against ORCH_ALLOWED_ROOTS). Pass the project's absolute cwd.",
      { subtask_id: subtask.id, field: "requires.external_read_paths" });
  }
}

/**
 * Normalizes an expanded subtask's `requires` using its actual checkout isolation: a shard or producer that runs in a
 * worktree (explicit `isolation: "worktree"`, `cwd_from`, or named as a producer by a later `cwd_from`) keeps paths
 * inside the source checkout, whereas a sibling shard running in the shared checkout drops them as cwd-local.
 */
function normalizeExpandedSubtaskRequires(
  subtask: ExpandedSubtask, input: BuildPlanPreviewInput, locale: "en" | "ru", messages: Map<string, string[]>,
  readersByProducer: ReadonlyMap<string, string[]>,
): ExpandedSubtask {
  if (subtask.requires === undefined) return subtask;
  const { requires: raw, ...rest } = subtask;
  try {
    const readsOtherCheckout = subtask.isolation === "worktree" || subtask.cwd_from !== undefined || readersByProducer.has(subtask.id);
    const normalized = normalizeRequirements(raw, input.cwd?.trim() || process.cwd(), { env: input.env, locale, keepPathsInsideCwd: readsOtherCheckout });
    messages.set(subtask.id, [...normalized.warnings, ...normalized.notes]);
    return normalized.requires ? { ...rest, requires: normalized.requires } : rest;
  } catch (cause) {
    if (isStructuredErrorLike(cause)) {
      throw new PlanPreviewError(cause.code, `Subtask ${JSON.stringify(subtask.id)}: ${cause.message}`, { subtask_id: subtask.id, field: "requires" });
    }
    throw cause;
  }
}

// ---------------------------------------------------------------------------
// Peer diagnostics: one kind of item dealt across models or run without per-item review
// ---------------------------------------------------------------------------

interface PeerWarning { ids: string[]; message: string }

/** Peers of one resolved role, in plan order. */
function groupByRole(items: readonly PlanPreviewItem[], extraKey: (item: PlanPreviewItem) => string = () => ""): PlanPreviewItem[][] {
  const groups = new Map<string, PlanPreviewItem[]>();
  for (const item of items) {
    const key = `${resolveRoleId(item.task_type)}\u0000${extraKey(item)}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()];
}

const routeOf = (item: Pick<PlanPreviewItem, "harness" | "model">): string => `${item.harness}/${item.model}`;

/**
 * Concurrent subtasks of one role whose routes differ because an explicit override moved at least one of them: without
 * the overrides (`unpinnedRoute`, routed under the same `requires` and cooldowns) both would share one route. A cooldown
 * failover is a catalog_match, never an override; an effort-only or redundant pin leaves the route where routing put it.
 */
function peerRouteSkewWarnings(
  peers: readonly PlanPreviewItem[], subtasks: readonly ExpandedSubtask[], ancestors: ReadonlyMap<string, ReadonlySet<string>>,
  unpinnedRoute: (item: PlanPreviewItem) => string | undefined, text: typeof en,
): PeerWarning[] {
  const warnings: PeerWarning[] = [];
  /** The route a peer would take without its override; undefined when it could not be routed at all. */
  const baselineRoute = (item: PlanPreviewItem): string | undefined => item.selection_source === "override" ? unpinnedRoute(item) : routeOf(item);
  for (const roleGroup of groupByRole(peers)) {
    if (roleGroup.length < 2 || !roleGroup.some((item) => item.selection_source === "override")) continue;
    // Bucket by the unpinned baseline first, so every reported group shares one baseline route.
    const routable = roleGroup.filter((item) => baselineRoute(item) !== undefined);
    for (const bucket of groupByRole(routable, (item) => baselineRoute(item)!)) {
      const order = peerOrder(bucket, ancestors);
      const { sorted } = order;
      const routes = sorted.map(routeOf);
      const origins = sorted.map((item) => subtasks[item.index - 1].origin);
      const overridden = sorted.map((item) => item.selection_source === "override");
      /** partners[i]: the canonical indices skewed against sorted[i], ascending. */
      const partners = sorted.map((): number[] => []);
      for (let first = 0; first < sorted.length; first += 1) {
        for (let second = first + 1; second < sorted.length; second += 1) {
          if (!overridden[first] && !overridden[second]) continue;
          if (origins[first] === origins[second] || routes[first] === routes[second] || !order.concurrent(first, second)) continue;
          partners[first].push(second);
          partners[second].push(first);
        }
      }
      const hasSkewedPair = (group: readonly number[]): boolean => {
        const members = new Set(group);
        return group.some((member) => partners[member].some((partner) => members.has(partner)));
      };
      // An uncovered-first pairwise-concurrent group around every uncovered skewed row, so sequential waves [a,b] then
      // [c,d] are never called mutually concurrent and overlapping groups (a -> c next to b and d) still cover every row.
      const covered = new Uint8Array(sorted.length);
      for (let row = 0; row < sorted.length; row += 1) {
        if (partners[row].length === 0 || covered[row]) continue;
        const neighbours = order.concurrentWith([row]).filter((other) => partners[other].length > 0);
        let group = order.uncoveredFirstGroup([row], neighbours, covered);
        if (!hasSkewedPair(group)) {
          // Any skewed partner qualifies together with the row, so the first canonical partner is enough.
          const partner = partners[row][0];
          group = order.uncoveredFirstGroup([row, partner], neighbours.filter((other) => order.concurrent(other, partner)), covered);
        }
        for (const member of group) covered[member] = 1;
        const clique = order.inPoolOrder(group);
        const ids = clique.map((item) => item.id);
        const routeList = clique.map((item) => `${item.id}: ${item.harness}/${item.model}`).join(", ");
        warnings.push({ ids, message: text.peerRouteSkew(resolveRoleId(clique[0].task_type), ids, routeList) });
      }
    }
  }
  return warnings;
}

/** A row that delivers a verdict on other rows' work: a review-category role, or a dedicated ui_review. */
function isReviewerItem(item: Pick<PlanPreviewItem, "task_type">): boolean {
  return getRoleDefinition(item.task_type)?.category === "review" || resolveRoleId(item.task_type) === "ui_review";
}

/** No match / no local index yet in the antichain bookkeeping. */
const UNREACHED = -1;
/** Hopcroft-Karp layer of a left vertex that no shortest augmenting path reaches (largest Int32). */
const LAYER_UNSET = 0x7fffffff;

/**
 * The dependency order of one pool of peers, in compact integer indices: index `i` always means `sorted[i]`, the pool in
 * canonical ID order, so every result below is independent of declaration order. Built once per pool (O(N^2) bytes for
 * the precedence matrix, O(N + E) for the successor lists) and reused by every antichain query on that pool.
 */
interface PeerOrder<T> {
  readonly sorted: readonly T[];
  /** Neither item reaches the other through dependencies (see `mayRunConcurrently`). */
  concurrent(first: number, second: number): boolean;
  /** Every index other than the seed that may run concurrently with each seed member, ascending. */
  concurrentWith(seed: readonly number[]): number[];
  /** Exact largest pairwise-concurrent subset of `members` (canonical: independent of matching order), ascending. */
  maxAntichain(members: readonly number[]): number[];
  /**
   * A pairwise-concurrent group around `seed` drawn from `compatible` (each already concurrent with every seed member)
   * that reaches as many uncovered rows as possible: a largest antichain of the uncovered rows first, then the largest
   * extension by covered rows concurrent with all of it.
   */
  uncoveredFirstGroup(seed: readonly number[], compatible: readonly number[], covered: Uint8Array): number[];
  /** The items of `members` in pool (plan) order. */
  inPoolOrder(members: readonly number[]): T[];
}

/** Total code-unit order on IDs so distinct Unicode strings that collate equally under `localeCompare` still have one order. */
function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function peerOrder<T extends { id: string }>(pool: readonly T[], ancestors: ReadonlyMap<string, ReadonlySet<string>>): PeerOrder<T> {
  const sorted = [...pool].sort((left, right) => compareIds(left.id, right.id));
  const count = sorted.length;
  const indexById = new Map(sorted.map((item, index) => [item.id, index] as const));
  const poolPosition = new Map(pool.map((item, position) => [item.id, position] as const));
  /** precedes[i * count + j] is 1 when sorted[i] is an ancestor of sorted[j]. */
  const precedes = new Uint8Array(count * count);
  /** successors[i] lists every j that sorted[i] precedes. */
  const successors = sorted.map((): number[] => []);
  sorted.forEach((item, later) => {
    for (const ancestorId of ancestors.get(item.id) ?? []) {
      const earlier = indexById.get(ancestorId);
      if (earlier === undefined) continue;
      precedes[earlier * count + later] = 1;
      successors[earlier].push(later);
    }
  });
  const concurrent = (first: number, second: number): boolean =>
    first !== second && precedes[first * count + second] === 0 && precedes[second * count + first] === 0;
  /** Reused global -> local index map of one antichain query; reset to UNREACHED after each query. */
  const localIndex = new Int32Array(count).fill(UNREACHED);

  /**
   * Dilworth's theorem via Konig's theorem on the bipartite split of the (transitively closed) order: a maximum matching by
   * Hopcroft-Karp (O(E sqrt V)), then Z = vertices reachable from unmatched left copies along alternating paths; the items
   * whose left copy is in Z and right copy is not form a maximum antichain. Z does not depend on which maximum matching was
   * found (Dulmage-Mendelsohn), so the antichain is canonical.
   */
  const maxAntichain = (members: readonly number[]): number[] => {
    const nodes = [...members].sort((left, right) => left - right);
    const size = nodes.length;
    if (size <= 1) return nodes;
    nodes.forEach((node, local) => { localIndex[node] = local; });
    const adjacency = nodes.map((node) => successors[node].flatMap((next) => localIndex[next] === UNREACHED ? [] : [localIndex[next]]));
    nodes.forEach((node) => { localIndex[node] = UNREACHED; });
    if (adjacency.every((edges) => edges.length === 0)) return nodes;
    const leftMatch = new Int32Array(size).fill(UNREACHED);
    const rightMatch = new Int32Array(size).fill(UNREACHED);
    const layer = new Int32Array(size);
    let freeLayer = LAYER_UNSET;
    const buildLayers = (): boolean => {
      const queue: number[] = [];
      freeLayer = LAYER_UNSET;
      for (let left = 0; left < size; left += 1) {
        layer[left] = leftMatch[left] === UNREACHED ? 0 : LAYER_UNSET;
        if (layer[left] === 0) queue.push(left);
      }
      for (let head = 0; head < queue.length; head += 1) {
        const left = queue[head];
        if (layer[left] >= freeLayer) continue;
        for (const right of adjacency[left]) {
          const next = rightMatch[right];
          if (next === UNREACHED) {
            if (freeLayer === LAYER_UNSET) freeLayer = layer[left] + 1;
          } else if (layer[next] === LAYER_UNSET) {
            layer[next] = layer[left] + 1;
            queue.push(next);
          }
        }
      }
      return freeLayer !== LAYER_UNSET;
    };
    const augment = (left: number): boolean => {
      for (const right of adjacency[left]) {
        const next = rightMatch[right];
        if (next === UNREACHED) {
          if (layer[left] + 1 !== freeLayer) continue;
          leftMatch[left] = right;
          rightMatch[right] = left;
          return true;
        }
        if (layer[next] === layer[left] + 1 && augment(next)) {
          leftMatch[left] = right;
          rightMatch[right] = left;
          return true;
        }
      }
      layer[left] = LAYER_UNSET;
      return false;
    };
    while (buildLayers()) {
      for (let left = 0; left < size; left += 1) if (leftMatch[left] === UNREACHED) augment(left);
    }
    const reachedLeft = Array.from(leftMatch, (right) => right === UNREACHED);
    const reachedRight = new Array<boolean>(size).fill(false);
    const stack = reachedLeft.flatMap((reached, left) => reached ? [left] : []);
    while (stack.length > 0) {
      const left = stack.pop()!;
      for (const right of adjacency[left]) {
        if (reachedRight[right]) continue;
        reachedRight[right] = true;
        const next = rightMatch[right];
        if (next !== UNREACHED && !reachedLeft[next]) {
          reachedLeft[next] = true;
          stack.push(next);
        }
      }
    }
    return nodes.filter((_, local) => reachedLeft[local] && !reachedRight[local]);
  };

  return {
    sorted,
    concurrent,
    concurrentWith: (seed) => {
      const result: number[] = [];
      for (let other = 0; other < count; other += 1) if (seed.every((member) => concurrent(other, member))) result.push(other);
      return result;
    },
    maxAntichain,
    uncoveredFirstGroup: (seed, compatible, covered) => {
      const fresh = maxAntichain(compatible.filter((other) => covered[other] === 0));
      const rest = maxAntichain(compatible.filter((other) => covered[other] === 1 && fresh.every((member) => concurrent(other, member))));
      return [...seed, ...fresh, ...rest];
    },
    inPoolOrder: (members) => members.map((member) => sorted[member])
      .sort((left, right) => poolPosition.get(left.id)! - poolPosition.get(right.id)!),
  };
}

/**
 * Pairwise-concurrent groups of at least `minPeers` writers on two or more routes that together cover every writer of the
 * pool that belongs to any such group. Rows go in canonical order and each uncovered row seeds an uncovered-first group,
 * then the largest group around it; only when both stay on one route does it try the largest group around the row and a
 * partner on another route.
 */
function mixedRouteGroups(order: PeerOrder<PlanPreviewItem>, minPeers: number): PlanPreviewItem[][] {
  const routes = order.sorted.map(routeOf);
  const qualifies = (group: readonly number[]): boolean =>
    group.length >= minPeers && new Set(group.map((member) => routes[member])).size >= 2;
  const covered = new Uint8Array(order.sorted.length);
  const groups: PlanPreviewItem[][] = [];
  for (let row = 0; row < order.sorted.length; row += 1) {
    if (covered[row]) continue;
    const neighbours = order.concurrentWith([row]);
    if (neighbours.length + 1 < minPeers || neighbours.every((other) => routes[other] === routes[row])) continue;
    let group: number[] | undefined = order.uncoveredFirstGroup([row], neighbours, covered);
    if (!qualifies(group)) group = [row, ...order.maxAntichain(neighbours)];
    if (!qualifies(group)) group = largestGroupWithOtherRoute(order, row, neighbours, routes, minPeers);
    if (!group) continue;
    for (const member of group) covered[member] = 1;
    groups.push(order.inPoolOrder(group));
  }
  return groups;
}

/**
 * The first (canonical) partner of `row` on another route whose largest concurrent group with `row` reaches `minPeers`.
 * Partners with the same concurrency neighbourhood among `neighbours` reach the same size, so such twins are tried once.
 */
function largestGroupWithOtherRoute(
  order: PeerOrder<PlanPreviewItem>, row: number, neighbours: readonly number[], routes: readonly string[], minPeers: number,
): number[] | undefined {
  const tried = new Set<string>();
  for (const partner of neighbours) {
    if (routes[partner] === routes[row]) continue;
    const shared = neighbours.filter((other) => order.concurrent(other, partner));
    const signature = shared.join(",");
    if (shared.length + 2 < minPeers || tried.has(signature)) continue;
    tried.add(signature);
    const group = [row, partner, ...order.maxAntichain(shared)];
    if (group.length >= minPeers) return group;
  }
  return undefined;
}

/**
 * Three or more concurrent peers of one role and mode (writers, or authoring/analysis readers) that each run once with no
 * review of their own (a reviewer whose direct targets hold that peer and none of the others), where either (a) one node
 * fans them in, judged on exactly the peers that feed it, or (b) they are writers dealt across several models. A review of
 * something else in the plan, or a shared preparation step before the peers, is no review of the peers. Shards are left
 * out by the caller: they split one task on purpose.
 */
function peerSinglePassWarnings(
  peers: readonly PlanPreviewItem[], items: readonly PlanPreviewItem[],
  links: ReadonlyMap<string, ResolvedLinks>, ancestors: ReadonlyMap<string, ReadonlySet<string>>, text: typeof en,
): PeerWarning[] {
  const MIN_PEERS = 3;
  const categoryOf = (item: PlanPreviewItem) => getRoleDefinition(item.task_type)?.category;
  const reviewers = items.filter(isReviewerItem);
  const eligible = peers.filter((item) => !isReviewerItem(item) &&
    (item.mode === "write" || categoryOf(item) === "author" || categoryOf(item) === "analysis"));
  const directTargets = (reviewer: PlanPreviewItem): Set<string> => {
    const link = links.get(reviewer.id)!;
    // Judge coverage from the work the reviewer directly inspects (`cwd_from`, `inputs`, or direct `depends_on`),
    // never transitive ancestors through an unrelated downstream task or a shared preparation step.
    const targets = new Set<string>(link.cwdFrom ? [link.cwdFrom] : []);
    for (const edge of link.inputs ?? []) targets.add(edge.from);
    if (targets.size === 0) {
      for (const dep of link.dependsOn) targets.add(dep);
    }
    return targets;
  };
  /** The peers of `set` that no reviewer looks at directly and individually. */
  const unreviewed = (set: readonly PlanPreviewItem[]): PlanPreviewItem[] => set.filter((peer) => !reviewers.some((reviewer) => {
    const targets = directTargets(reviewer);
    return targets.has(peer.id) && set.every((other) => other === peer || !targets.has(other.id));
  }));
  const warnings: PeerWarning[] = [];
  const flagged = new Set<string>();
  const report = (group: readonly PlanPreviewItem[], fanIn: string | undefined): void => {
    const ids = group.map((item) => item.id);
    if (ids.every((id) => flagged.has(id))) return;
    ids.forEach((id) => flagged.add(id));
    warnings.push({ ids, message: text.peerSinglePass(resolveRoleId(group[0].task_type), ids, fanIn) });
  };
  // (a) Fan-in: for every node, the same-role peers it consumes directly. Fan-ins go in canonical ID order, so reordering
  // two equivalent fan-ins never changes which one the warning names.
  for (const fanIn of [...items].sort((left, right) => compareIds(left.id, right.id))) {
    const feeding = eligible.filter((peer) => links.get(fanIn.id)!.dependsOn.includes(peer.id));
    for (const sameRole of groupByRole(feeding, (item) => item.mode)) {
      if (sameRole.length < MIN_PEERS) continue;
      const pool = unreviewed(sameRole);
      if (pool.length < MIN_PEERS) continue;
      // An uncovered-first concurrent group around every uncovered peer, falling back to the largest one around it;
      // together they report every peer of some qualifying group.
      const order = peerOrder(pool, ancestors);
      const covered = new Uint8Array(pool.length);
      for (let row = 0; row < pool.length; row += 1) {
        if (covered[row]) continue;
        const neighbours = order.concurrentWith([row]);
        if (neighbours.length + 1 < MIN_PEERS) continue;
        let group = order.uncoveredFirstGroup([row], neighbours, covered);
        if (group.length < MIN_PEERS) group = [row, ...order.maxAntichain(neighbours)];
        if (group.length < MIN_PEERS) continue;
        for (const member of group) covered[member] = 1;
        report(order.inPoolOrder(group), fanIn.id);
      }
    }
  }
  // (b) Writers dealt across several models; one model for all is a plain parallel split, not dealing.
  const routeCount = (group: readonly PlanPreviewItem[]): number => new Set(group.map(routeOf)).size;
  for (const sameRole of groupByRole(eligible.filter((item) => item.mode === "write"))) {
    for (const component of concurrentGroups(sameRole, ancestors)) {
      const pool = unreviewed(component);
      if (pool.length < MIN_PEERS || routeCount(pool) < 2) continue;
      for (const group of mixedRouteGroups(peerOrder(pool, ancestors), MIN_PEERS)) report(group, undefined);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Prospective review slicing and wave latency (advisory only, never block a plan)
// ---------------------------------------------------------------------------

/** Top-level directories that hold several subsystems side by side, so the second path segment names the subsystem. */
const SUBSYSTEM_CONTAINERS: ReadonlySet<string> = new Set(["src", "lib", "packages", "apps", "app", "services", "internal", "cmd", "pkg", "crates", "modules"]);

/** The subsystem a normalized scope path belongs to: `src/planner` for `src/planner/a.ts`, else its top-level directory. */
function subsystemOf(pattern: string): string {
  if (pattern === ROOT_SCOPE) return ROOT_SCOPE;
  const [first, second, ...rest] = pattern.toLowerCase().split("/");
  const secondIsDirectory = second !== undefined && !GLOB_METACHARACTER.test(second) && (rest.length > 0 || !second.includes("."));
  return SUBSYSTEM_CONTAINERS.has(first) && secondIsDirectory ? `${first}/${second}` : first;
}

/** The first checker word (validator, linter, parser, guard, classifier) a scope path or title names, singular. */
function checkerWordOf(texts: readonly string[]): string | undefined {
  for (const text of texts) {
    const word = text.split(CHECKER_WORD_SPLIT).map((part) => part.toLowerCase()).find((part) => BOUNDED_CHECKER_WORDS.has(part));
    if (word) return word.replace(/s$/, "");
  }
  return undefined;
}

/** The "- " bullets a stored prompt lists under an "Acceptance criteria:" or "Acceptance:" heading. */
function promptAcceptanceCriteria(prompt: string | undefined): string[] {
  if (!prompt) return [];
  const criteria: string[] = [];
  let inList = false;
  for (const line of prompt.split(/\r?\n/)) {
    if (PROMPT_ACCEPTANCE_HEADING.test(line.trim())) inList = true;
    else if (inList && line.startsWith("- ")) criteria.push(line.slice(2));
    else inList = false;
  }
  return criteria;
}

/** A criterion without its acceptance-ID or deliverable-tag labels, so `[A1]` never counts as a concrete value. */
function criterionBody(criterion: string): string {
  return criterion.replace(CRITERION_LABEL_PREFIX, "").replace(CRITERION_ID_SUFFIX, "").trim();
}

function isBoundingCriterion(criterion: string): boolean {
  return CHECKER_BOUND_HINT.test(criterion) || CHECKER_BOUND_HINT_RU.test(criterion);
}

function isDocsScopeEntry(entry: string): boolean {
  const path = normalizeScopePattern(entry);
  return path !== "" && (DOCS_ROOTS.has(path.split("/")[0].toLowerCase()) || DOCS_FILE.test(path));
}

/** A documentation or copy task: a docs-only scope, or a docs title with no scope outside documentation. */
function isDocsOnlyTask(subtask: Pick<PlanSubtaskInput, "title" | "scope">): boolean {
  const scope = (subtask.scope ?? []).filter((entry) => normalizeScopePattern(entry) !== "");
  if (scope.length > 0 && scope.every(isDocsScopeEntry)) return true;
  return scope.length === 0 && DOCS_TASK_TITLE.test(subtask.title);
}

/**
 * The checker a write or review subtask works on when its effective acceptance criteria leave it unbounded: none, or a
 * single criterion that names no case, input, limit, example or concrete value (English or Russian). Effective criteria
 * are the subtask's own, those its stored prompt lists (generated stage prompts embed them) and `inheritedCriteria` (a
 * generated node's workflow criteria). Documentation and copy tasks are skipped. Advisory only; it never blocks the plan.
 */
function unboundedCheckerOf(
  subtask: Pick<PlanSubtaskInput, "title" | "scope" | "acceptance" | "task_type" | "prompt">, mode: RunMode,
  inheritedCriteria: readonly string[] = [],
): string | undefined {
  const role = resolveRoleId(subtask.task_type);
  if (mode !== "write" && role !== "review" && role !== "spec_review") return undefined;
  if (isDocsOnlyTask(subtask)) return undefined;
  const checker = checkerWordOf([...(subtask.scope ?? []), subtask.title]);
  if (!checker) return undefined;
  const raw = [...(subtask.acceptance ?? []), ...promptAcceptanceCriteria(subtask.prompt), ...inheritedCriteria];
  const criteria = [...new Set(raw.map(criterionBody).filter(Boolean))];
  if (criteria.length >= MIN_BOUNDED_CHECKER_CRITERIA) return undefined;
  return criteria.some(isBoundingCriterion) ? undefined : checker;
}

/**
 * Acceptance criteria a workflow contributes to a specific generated node: shared workflow criteria always apply; in
 * `per_deliverable` layouts each deliverable's nodes inherit only their own deliverable's criteria (while `coherence`
 * and `unified` nodes inherit all deliverables' criteria).
 */
function workflowCriteriaForNode(workflow: WorkflowSpec | undefined, nodeId: string): string[] {
  if (!workflow) return [];
  const shared = workflow.acceptance ?? [];
  const deliverables = Array.isArray(workflow.deliverables) ? workflow.deliverables : [];
  if (deliverables.length === 0) return [...shared];
  if (workflow.layout === "unified" || nodeId === "coherence") {
    return [...shared, ...deliverables.flatMap((entry) => entry.acceptance ?? [])];
  }
  const dot = nodeId.indexOf(".");
  const prefix = dot > 0 ? nodeId.slice(0, dot) : undefined;
  const own = prefix ? deliverables.find((entry) => entry.id === prefix)?.acceptance ?? [] : [];
  return [...shared, ...own];
}

/** Roles whose readonly runs judge existing work; "audit" is accepted by name because it is not a registered role. */
function isSliceableReviewRole(taskType: string): boolean {
  const role = resolveRoleId(taskType);
  return role === "review" || role === "spec_review" || role === "security" || role === "audit";
}

/**
 * The scope a scope-less review inherits from the work it judges: the first producer that declares one, looking at the
 * worktree it reads (`cwd_from`), then its artifact inputs, then its other dependencies.
 */
function inheritedReviewScope(links: ResolvedLinks, scopeByItemId: ReadonlyMap<string, readonly string[] | undefined>): string[] | undefined {
  const producers = [...(links.cwdFrom ? [links.cwdFrom] : []), ...(links.inputs ?? []).map((edge) => edge.from), ...links.dependsOn];
  for (const id of producers) {
    const scope = scopeByItemId.get(id);
    if (scope && scope.length > 0) return [...scope];
  }
  return undefined;
}

/** Paths that must stay in one slice because their patterns can match the same file. A lone path is an atom of one. */
type SliceAtom = readonly string[];

/** Groups `paths` into atoms: connected sets of patterns where each pattern may overlap another (`src/**` with `src/a.ts`). */
function overlapAtoms(paths: readonly string[]): SliceAtom[] {
  const parent = paths.map((_path, index) => index);
  const root = (index: number): number => (parent[index] === index ? index : (parent[index] = root(parent[index])));
  paths.forEach((first, left) => {
    for (let right = left + 1; right < paths.length; right++) {
      if (scopesOverlap([first], [paths[right]])) parent[root(right)] = root(left);
    }
  });
  const atoms = new Map<number, string[]>();
  paths.forEach((path, index) => atoms.set(root(index), [...(atoms.get(root(index)) ?? []), path]));
  return [...atoms.values()].sort((left, right) => compareIds(left[0], right[0]));
}

const sizeOf = (atoms: readonly SliceAtom[]): number => atoms.reduce((total, atom) => total + atom.length, 0);

/** Cuts atoms into at most `parts` consecutive runs of near-equal path counts; a run never splits an atom. */
function splitAtomsEvenly(atoms: readonly SliceAtom[], parts: number): SliceAtom[][] {
  const total = sizeOf(atoms);
  const runs: SliceAtom[][] = Array.from({ length: parts }, () => []);
  let before = 0;
  for (const atom of atoms) {
    let part = 0;
    while (part + 1 < parts && Math.floor(((part + 1) * total) / parts) <= before) part++;
    runs[part].push(atom);
    before += atom.length;
  }
  return runs.filter((run) => run.length > 0);
}

/**
 * Splits `groups` of atoms into at most MAX_REVIEW_SLICES balanced chunks of paths, keeping a subsystem together when it can.
 * An atom (overlapping patterns) is never divided, so the chunks stay strictly disjoint; fewer than two chunks may result.
 */
function balanceSlices(groups: readonly (readonly SliceAtom[])[], pathCount: number): string[][] {
  let chunks: SliceAtom[][] = groups.map((group) => [...group]);
  if (chunks.length > MAX_REVIEW_SLICES) {
    // Largest first into the currently smallest slice keeps the shares even.
    const bins: SliceAtom[][] = Array.from({ length: MAX_REVIEW_SLICES }, () => []);
    for (const chunk of [...chunks].sort((left, right) => sizeOf(right) - sizeOf(left) || compareIds(left[0][0], right[0][0]))) {
      bins.reduce((smallest, bin) => (sizeOf(bin) < sizeOf(smallest) ? bin : smallest)).push(...chunk);
    }
    chunks = bins;
  }
  const target = pathCount > MAX_UNSLICED_PATHS ? MAX_REVIEW_SLICES : chunks.length;
  if (chunks.length === 1 && target > 1) chunks = splitAtomsEvenly(chunks[0], target);
  while (chunks.length < target) {
    const splittable = chunks.filter((chunk) => chunk.length >= 2);
    if (splittable.length === 0) break;
    const largest = splittable.reduce((best, chunk) => (sizeOf(chunk) > sizeOf(best) ? chunk : best));
    const half = Math.ceil(largest.length / 2);
    chunks.splice(chunks.indexOf(largest), 1, largest.slice(0, half), largest.slice(half));
  }
  return chunks.map((chunk) => chunk.flat().sort(compareIds)).sort((left, right) => compareIds(left[0], right[0]));
}

/**
 * Scope geometry only: three or more scope paths across two or more subsystems, or more than eight paths, make a readonly
 * review worth slicing. Never reads the prompt, the subject or any refusal history. Patterns that can match the same file
 * (`src/**` and `src/a.ts`) always share a slice, so two slices never cover one file; when that leaves fewer than two
 * slices there is nothing to suggest.
 */
function suggestReviewSlicing(
  id: string, title: string, scope: readonly string[],
): { advice: SuggestedSlicing; paths: number; subsystems: number } | undefined {
  const paths = [...new Set(scope)].sort(compareIds);
  const subsystems = new Set(paths.map(subsystemOf)).size;
  const triggered = (paths.length >= MIN_SLICING_PATHS && subsystems >= MIN_SLICING_SUBSYSTEMS) || paths.length > MAX_UNSLICED_PATHS;
  if (!triggered) return undefined;
  const groups = new Map<string, SliceAtom[]>();
  for (const atom of overlapAtoms(paths)) groups.set(subsystemOf(atom[0]), [...(groups.get(subsystemOf(atom[0])) ?? []), atom]);
  const chunks = balanceSlices([...groups.values()], paths.length);
  if (chunks.length < 2) return undefined;
  const slices = chunks.map((chunk, index): ReviewSlice => ({
    id: `${id}.slice${index + 1}`, title: `${title} [slice ${index + 1}/${chunks.length}]`, scope: chunk,
  }));
  return {
    advice: {
      slices,
      invariants_node: { id: `${id}.invariants`, depends_on: slices.map((slice) => slice.id), task_type: "review", output: "verdict" },
    },
    paths: paths.length, subsystems,
  };
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Built-in typical run times (seconds) of the core models, a planning aid for `wave_floor_p50` and never a limit. They live in
 * code rather than in `defaults/catalog.toml` so a catalog parsed by an older strict server stays valid. A `[latency]` entry in
 * the config replaces the built-in entry of the same model as a whole; an empty entry (`{}`) leaves that model without figures.
 */
export const DEFAULT_MODEL_LATENCY: Readonly<Record<string, Readonly<ModelLatency>>> = Object.freeze({
  "claude-opus-5-5": { readonly_p50_sec: 120, readonly_p90_sec: 240, write_p50_sec: 480, write_p90_sec: 900 },
  "claude-fable-5-2": { readonly_p50_sec: 150, readonly_p90_sec: 300, write_p50_sec: 600, write_p90_sec: 1100 },
  "claude-sonnet-5-5": { readonly_p50_sec: 60, readonly_p90_sec: 120, write_p50_sec: 240, write_p90_sec: 480 },
  "claude-haiku-5-5": { readonly_p50_sec: 20, readonly_p90_sec: 45, write_p50_sec: 90, write_p90_sec: 180 },
  "gpt-6.2-astra": { readonly_p50_sec: 180, readonly_p90_sec: 360, write_p50_sec: 600, write_p90_sec: 1200 },
  "gpt-6.2-sol": { readonly_p50_sec: 75, readonly_p90_sec: 150, write_p50_sec: 300, write_p90_sec: 600 },
  "gpt-6.1-terra": { readonly_p50_sec: 40, readonly_p90_sec: 90, write_p50_sec: 150, write_p90_sec: 300 },
});

/** The latency hint of one model: the config's entry when it has one (even an empty one), else the built-in baseline. */
function latencyHint(config: ConfigSnapshot, modelId: string): Readonly<ModelLatency> | undefined {
  if (config.latency && Object.hasOwn(config.latency, modelId)) return config.latency[modelId];
  return Object.hasOwn(DEFAULT_MODEL_LATENCY, modelId) ? DEFAULT_MODEL_LATENCY[modelId] : undefined;
}

/** p50 of the row's model in its mode, or undefined when neither the config nor the built-in baselines have a figure for it. */
function latencyP50(config: ConfigSnapshot, item: Pick<PlanPreviewItem, "model" | "mode">): number | undefined {
  const hint = latencyHint(config, item.model);
  return item.mode === "write" ? hint?.write_p50_sec : hint?.readonly_p50_sec;
}

/** Per wave, the slowest subtask by catalog p50: the wave cannot end before it does. Waves with no latency data are left out. */
function computeWaveFloors(config: ConfigSnapshot, itemsByWave: readonly (readonly PlanPreviewItem[])[]): WaveFloor[] {
  return itemsByWave.flatMap((waveItems, index) => {
    const timed = waveItems.flatMap((item) => {
      const p50 = latencyP50(config, item);
      return p50 === undefined ? [] : [{ item, p50 }];
    });
    if (timed.length === 0) return [];
    const slowest = timed.reduce((best, entry) => (entry.p50 > best.p50 ? entry : best));
    return [{ wave: index + 1, p50_sec: slowest.p50, slowest_id: slowest.item.id, slowest_model: slowest.item.model,
      median_sec: medianOf(timed.map((entry) => entry.p50)) }];
  });
}

const DEFAULT_PLAN_WIND_DOWN_RATIO = 0.9;
const MIN_WIND_DOWN_RATIO = 0.5;
const MAX_WIND_DOWN_RATIO = 0.99;
const MAX_PLAN_JOBS = 1_000;
const MAX_PLAN_WALL_CLOCK_SEC = 604_800;
const MAX_PLAN_OUTPUT_TOKENS = 100_000_000;
const MAX_PLAN_COST_USD = 10_000;
const MAX_KILL_AFTER_FAILURES = 50;
const PLAN_BUDGET_KEYS: ReadonlySet<string> = new Set([
  "max_jobs", "max_wall_clock_sec", "max_output_tokens", "max_cost_usd", "wind_down_ratio",
]);

function invalidBudget(field: string, message: string, value: unknown): PlanPreviewError {
  return new PlanPreviewError("INVALID_INPUT", `${field} ${message}`, { field, value });
}

function integerInRange(field: string, value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalidBudget(field, `must be an integer from ${min} to ${max}.`, value);
  }
  return value;
}

function numberInRange(field: string, value: unknown, min: number, max: number, minExclusive = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || (minExclusive ? value <= min : value < min) || value > max) {
    throw invalidBudget(field, `must be a number ${minExclusive ? "above" : "from"} ${min} and at most ${max}.`, value);
  }
  return value;
}

/** A caller's limit against the operator's cap (0 = no cap): the caller inherits an active cap and may only go below it. */
function tightenOnly(field: string, capField: string, requested: number | undefined, cap: number | undefined): number | undefined {
  const active = cap !== undefined && cap > 0 ? cap : undefined;
  if (requested === undefined) return active;
  if (active !== undefined && requested > active) {
    throw new PlanPreviewError("SANDBOX_POLICY_VIOLATION",
      `${field} (${requested}) is above the operator cap defaults.${capField} (${active}); a plan budget can only be tightened.`,
      { field, requested, operator_cap: active, operator_setting: `defaults.${capField}` });
  }
  return requested;
}

/**
 * The plan budget and circuit-breaker threshold in force: the caller's request validated and checked against the operator's
 * `defaults`. An omitted limit inherits an active default cap; a limit above a cap is refused with SANDBOX_POLICY_VIOLATION.
 * `budget.wind_down_ratio` is always tighten-only against `defaults.plan_wind_down_ratio` (or the built-in default when unset),
 * even when no operator cap is active: a ratio later than that is refused too, an earlier one is accepted.
 * Limits without a default (`max_output_tokens`) are free.
 */
export function resolvePlanBudget(
  input: Pick<BuildPlanPreviewInput, "budget" | "kill_after_consecutive_failures">, defaults: ConfigSnapshot["defaults"],
): { budget_policy?: PlanBudgetPolicy; kill_after_consecutive_failures?: number } {
  const request: unknown = input.budget;
  if (request !== undefined && (typeof request !== "object" || request === null || Array.isArray(request))) {
    throw invalidBudget("budget", "must be an object.", request);
  }
  const budget = (request ?? {}) as PlanBudgetRequest;
  const unknownKey = Object.keys(budget).find((key) => !PLAN_BUDGET_KEYS.has(key));
  if (unknownKey !== undefined) {
    throw invalidBudget("budget", `has an unknown field ${JSON.stringify(unknownKey)}; allowed: ${[...PLAN_BUDGET_KEYS].join(", ")}.`, unknownKey);
  }
  const requestedJobs = integerInRange("budget.max_jobs", budget.max_jobs, 1, MAX_PLAN_JOBS);
  const requestedWallClock = integerInRange("budget.max_wall_clock_sec", budget.max_wall_clock_sec, 1, MAX_PLAN_WALL_CLOCK_SEC);
  const requestedTokens = integerInRange("budget.max_output_tokens", budget.max_output_tokens, 1, MAX_PLAN_OUTPUT_TOKENS);
  const requestedCost = numberInRange("budget.max_cost_usd", budget.max_cost_usd, 0, MAX_PLAN_COST_USD, true);
  const requestedRatio = numberInRange("budget.wind_down_ratio", budget.wind_down_ratio, MIN_WIND_DOWN_RATIO, MAX_WIND_DOWN_RATIO);
  const requestedKill = integerInRange("kill_after_consecutive_failures", input.kill_after_consecutive_failures, 1, MAX_KILL_AFTER_FAILURES);

  const maxJobs = tightenOnly("budget.max_jobs", "max_jobs_per_plan", requestedJobs, defaults.max_jobs_per_plan);
  const maxWallClock = tightenOnly("budget.max_wall_clock_sec", "max_wall_clock_sec_per_plan", requestedWallClock, defaults.max_wall_clock_sec_per_plan);
  const maxCost = tightenOnly("budget.max_cost_usd", "max_cost_usd_per_plan", requestedCost, defaults.max_cost_usd_per_plan);
  const kill = tightenOnly("kill_after_consecutive_failures", "max_consecutive_plan_failures", requestedKill, defaults.max_consecutive_plan_failures);

  const defaultRatio = defaults.plan_wind_down_ratio ?? DEFAULT_PLAN_WIND_DOWN_RATIO;
  // Always tighten-only, whether or not an operator cap is active: an agent can never push the wind-down later than the operator set it.
  if (requestedRatio !== undefined && requestedRatio > defaultRatio) {
    throw new PlanPreviewError("SANDBOX_POLICY_VIOLATION",
      `budget.wind_down_ratio (${requestedRatio}) is later than the operator's defaults.plan_wind_down_ratio (${defaultRatio}); ` +
        "a plan can only wind down earlier, never later.",
      { field: "budget.wind_down_ratio", requested: requestedRatio, operator_cap: defaultRatio, operator_setting: "defaults.plan_wind_down_ratio" });
  }
  const limits = {
    ...(maxJobs !== undefined ? { max_jobs: maxJobs } : {}),
    ...(maxWallClock !== undefined ? { max_wall_clock_sec: maxWallClock } : {}),
    ...(requestedTokens !== undefined ? { max_output_tokens: requestedTokens } : {}),
    ...(maxCost !== undefined ? { max_cost_usd: maxCost } : {}),
  };
  return {
    ...(Object.keys(limits).length > 0 ? { budget_policy: { ...limits, wind_down_ratio: requestedRatio ?? defaultRatio } } : {}),
    ...(kill !== undefined && kill > 0 ? { kill_after_consecutive_failures: kill } : {}),
  };
}

export function buildPlanPreview(input: BuildPlanPreviewInput): PlanPreviewResult {
  const { config, healthByHarness: health } = input;
  const text = messages[input.locale ?? config.defaults.locale ?? "en"];
  // A retired `preset` is accepted and reported, never an error and never a route: routing reads routes, overrides and the pool only.
  const deprecation = legacyPresetDeprecation(
    { preset: input.preset, include_preset_roles: input.include_preset_roles }, ["preset", "include_preset_roles"]);
  if (input.auto_advance !== undefined && typeof input.auto_advance !== "boolean") {
    throw new PlanPreviewError("PLAN_REQUIRED", "auto_advance must be true or false.", { auto_advance: input.auto_advance });
  }
  const planBudget = resolvePlanBudget(input, config.defaults);
  const workflow = input.workflow === undefined ? undefined : expandWorkflowSubtasks(input.workflow, input.subtasks);
  const rawRequested = workflow?.subtasks ?? input.subtasks ?? [];
  const intent = input.intent ?? workflow?.inferredIntent;
  validateSubtasks(rawRequested, "requested");
  const planRoutes = resolvePlanRoutes(config, input.routes);
  for (const subtask of rawRequested) {
    validateCounts(subtask);
    validateLinks(subtask);
  }
  const locale = input.locale ?? config.defaults.locale ?? "en";
  for (const subtask of rawRequested) assertSubtaskRequiresAllowed(subtask, input);
  // Direct `harness` / `model` / `effort` fold into `override` once, so the rest of the preview reads one explicit choice.
  const requested = rawRequested.map((subtask) => normalizeExplicitRoute(config, subtask));
  const plan = expandSubtasks(requested);
  validateOptionalSubtasks(requested, new Set(workflow?.generatedIds ?? []), plan);
  validateSubtasks(plan.items, "expanded");
  const generatedIds = new Set(workflow?.generatedIds ?? []);
  for (const item of plan.items) {
    if (!generatedIds.has(item.origin)) continue;
    item.workflowNode = true;
    if (workflow?.deliverables) item.deliverablesNode = true;
  }
  if (input.auto_advance === true && plan.items.length > MAX_AUTO_ADVANCE_SUBTASKS) {
    const deliverables = workflow?.deliverables;
    throw new PlanPreviewError(
      "PLAN_REQUIRED",
      `auto_advance supports at most ${MAX_AUTO_ADVANCE_SUBTASKS} subtasks after expansion; this plan has ${plan.items.length}. ` +
        (deliverables
          ? `The ${deliverables.ids.length} deliverables expand to one pipeline each; use layout: "unified", a leaner workflow ` +
            "(two_stage_review or research_review), fewer deliverables, or set auto_advance: false and advance the plan manually."
          : "Split the plan or advance it manually."),
      { subtask_count: plan.items.length, max_subtasks: MAX_AUTO_ADVANCE_SUBTASKS,
        ...(deliverables ? { suggestions: ['layout: "unified"', "kind: two_stage_review or research_review", "auto_advance: false"] } : {}) },
    );
  }
  const links = resolveLinks(plan);
  const { waveById, waves } = computeWaves(plan.items, links);
  const ancestors = computeAncestors(waves, links);
  const readersByProducer = cwdFromReaders(plan.items, links);
  assertCwdFromProducersIsolated(plan.items, readersByProducer);
  /** Warnings and notes of each expanded subtask's `requires` normalization, keyed by its expanded ID. */
  const requiresMessages = new Map<string, string[]>();
  const subtasks = plan.items.map((subtask) => normalizeExpandedSubtaskRequires(subtask, input, locale, requiresMessages, readersByProducer));
  const tournaments = new Map(plan.tournaments.map((group) => [group.id, group]));
  // Aliases resolve to canonical IDs once, so every ranking and availability check compares like with like.
  const filters: RoutingFilters = { ...input, excludeModels: canonicalModelIds(config, input.excludeModels) };
  // An unidentified host vendor cannot be compared with anything, so it is treated as not provided.
  const normalizedHostVendor = normalizeHostVendor(input.host_vendor);
  const hostVendor = isKnownVendor(normalizedHostVendor) ? normalizedHostVendor : undefined;

  const vendorOf = (candidate: Candidate): string =>
    inferVendorFamily(candidate.model, candidate.harness.driver, candidate.harness.default_upstream_provider);

  // Explicit routes of the plan are resolved once, up front, so a bad model, harness or effort fails before any routing.
  /** Each tournament candidate's own route (`candidate_routes`), keyed by its expanded ID. */
  const candidateRoutes = new Map<string, ResolvedRoute>();
  for (const subtask of subtasks) {
    if (subtask.candidateRoute === undefined) continue;
    const index = subtask.tournament?.candidateIndex ?? 0;
    candidateRoutes.set(subtask.id, resolveRoute(config, subtask.candidateRoute, {
      label: `Subtask ${subtask.origin} candidate_routes[${index - 1}]`,
      details: { subtask_id: subtask.origin, field: "candidate_routes", candidate_index: index },
    }));
  }
  for (const group of plan.tournaments) {
    if (group.diversity === "same") continue;
    const resolved = group.candidates.flatMap((id) => candidateRoutes.has(id) ? [candidateRoutes.get(id)!.candidate] : []);
    if (resolved.length < 2) continue;
    const seen = new Set<string>();
    for (const candidate of resolved) {
      const key = group.diversity === "model" ? candidate.modelId : vendorOf(candidate);
      if (seen.has(key) && (group.diversity === "model" || isKnownVendor(key))) {
        throw new PlanPreviewError("INVALID_INPUT",
          `Subtask ${JSON.stringify(group.id)}: candidate_routes repeat ${group.diversity === "model" ? "the model" : "the vendor"} ${JSON.stringify(key)} ` +
            `but diversity is ${JSON.stringify(group.diversity)}; route every candidate to a different ${group.diversity}, or set diversity "same".`,
          { subtask_id: group.id, field: "candidate_routes", diversity: group.diversity, repeated: key });
      }
      seen.add(key);
    }
  }

  // Models and harnesses the plan names itself bypass the caller's exclusions and must stay selectable after a timeout.
  const unpinnedRoles = new Set(subtasks.flatMap((subtask) => subtask.override?.model || subtask.override?.harness ? [] : [resolveRoleId(subtask.task_type)]));
  const explicitModels = [...new Set([
    ...subtasks.flatMap(({ override }) => override?.model ? [canonicalModelId(config, override.model)] : []),
    ...[...planRoutes].flatMap(([role, route]) => unpinnedRoles.has(role) ? [route.candidate.modelId] : []),
    ...[...candidateRoutes.values()].map((route) => route.candidate.modelId),
  ])];
  const explicitHarnesses = [...new Set(subtasks.flatMap(({ override }) => override?.harness && !override.model ? [override.harness] : []))];
  const delegation = delegationAvailability({
    config, healthByHarness: health, runtimeDegradations: input.runtimeDegradations,
    excludeHarnesses: filters.excludeHarnesses, excludeModels: filters.excludeModels, explicitModels, explicitHarnesses,
    modes: subtasks.map((subtask) => subtask.mode ?? defaultModeForRole(subtask.task_type)),
  });
  if (delegation.total_enabled_count === 0) {
    throw new PlanPreviewError(
      "DELEGATION_UNAVAILABLE",
      "All enabled delegation models are unavailable: no enabled models in the catalog. Stop main work and notify the user.",
      { all_delegation_models_unavailable: true },
    );
  }

  /** Installed, authenticated (when probed) and not cooling down: a pick a diversity rule may rely on. */
  const isReady = (candidate: Candidate): boolean => {
    if (activeFailure(candidate, filters)) return false;
    if (!health) return true;
    const probe = healthForCandidate(health[candidate.model.harness], candidate);
    return Boolean(probe?.installed && probe.auth_status !== "unauthenticated");
  };
  const routingContext: RoutingContext = {
    config, health, text, filters, routes: planRoutes, memo: new PoolSelectionMemo({ config, health, filters }),
  };
  /** What narrows one row beyond its subtask: its `requires` (the pool pick must be capable), then whatever the caller adds. */
  const rowFor = (subtask: ExpandedSubtask, row: RowRouting = {}): RowRouting =>
    ({ ...(subtask.requires !== undefined ? { requires: subtask.requires } : {}), ...row });
  /**
   * Routes one row through `selectModel` (subtask override -> plan route -> pool). Exclusions or cooldowns that remove every
   * candidate are a delegation hard stop, not a routing hiccup. Undefined only when `row.independentOnly` found no pick.
   */
  /** The hard stop for a row nothing can run: every enabled model is blocked for the row's own mode (a mode runnable elsewhere in the plan does not hide it). */
  const assertRowDelegation = (subtask: ExpandedSubtask, mode: RunMode): void => {
    const rowDelegation = delegation.state === "exhausted" ? delegation : delegationAvailability({
      config, healthByHarness: health, runtimeDegradations: input.runtimeDegradations,
      excludeHarnesses: filters.excludeHarnesses, excludeModels: filters.excludeModels, explicitModels, explicitHarnesses, modes: [mode],
    });
    if (rowDelegation.state !== "exhausted") return;
    throw new PlanPreviewError(
      "DELEGATION_UNAVAILABLE",
      delegation.state === "exhausted"
        ? "All enabled delegation models are unavailable. Stop main work and notify the user."
        : `All enabled delegation models are unavailable for subtask ${subtask.id} (${mode}). Stop main work and notify the user.`,
      { all_delegation_models_unavailable: true, subtask_id: subtask.id, blocked_by_harness: rowDelegation.blocked_by_harness,
        ...(rowDelegation.earliest_retry_at ? { earliest_retry_at: rowDelegation.earliest_retry_at } : {}) },
    );
  };
  const routeRow = (subtask: ExpandedSubtask, mode: RunMode, row: RowRouting): Selection | undefined => {
    let selection: Selection | undefined;
    try {
      selection = selectModel(routingContext, subtask, mode, row);
    } catch (cause) {
      // Exclusions or cooldowns that remove every candidate are a delegation hard stop, not a routing hiccup.
      if (cause instanceof PlanPreviewError && cause.structured.details?.no_enabled_models === true) assertRowDelegation(subtask, mode);
      throw cause;
    }
    // An empty pool shows the closest model so a plan-local diagnostic can name what blocks it; with every model blocked it is a hard stop.
    if (selection?.poolEmpty) assertRowDelegation(subtask, mode);
    return selection;
  };
  /** Routes one row; `requires` narrow the pool pick, and with no capable candidate the row is still routed and flagged below. */
  const selectRow = (subtask: ExpandedSubtask, mode: RunMode, row: RowRouting = {}): Selection => {
    const selection = routeRow(subtask, mode, rowFor(subtask, { ...row, independentOnly: undefined }));
    if (selection === undefined) {
      throw new PlanPreviewError("HARNESS_UNAVAILABLE", `No route is available for subtask ${subtask.id}.`, { subtask_id: subtask.id });
    }
    return selection;
  };
  /**
   * An independent route for the row: a ready model of a known vendor outside `avoid` that also passes `accept`. Undefined when
   * none exists, or when an explicit route (override, `routes[role]`, candidate route) names a vendor in `avoid`: an explicit
   * route is never replaced, so the caller falls back to ordinary routing and its own diagnostics.
   */
  const selectIndependent = (subtask: ExpandedSubtask, mode: RunMode, avoid: ReadonlySet<string>, accept: (candidate: PoolCandidate) => boolean = () => true,
    row: RowRouting = {}): Selection | undefined => {
    if (avoid.size === 0) return undefined;
    const selection = routeRow(subtask, mode, rowFor(subtask, { ...row, avoidVendors: avoid, independentOnly: accept }));
    if (selection === undefined) return undefined;
    const vendor = vendorOf(selection);
    return isKnownVendor(vendor) && !avoid.has(vendor) && isReady(selection) ? selection : undefined;
  };
  /** A capable, ready route on a model none of `usedModels` runs, or undefined when the pool only offers a repeat. */
  const selectDistinctModel = (subtask: ExpandedSubtask, mode: RunMode, usedModels: readonly string[]): Selection | undefined => {
    // Looking for a model the earlier candidates did not use, so the plan's `routes[role]` (which they already took) is not consulted.
    const selection = routeRow(subtask, mode, rowFor(subtask, { avoidModels: new Set(usedModels), ignorePlanRoute: true }));
    return selection !== undefined && !usedModels.includes(selection.modelId) && isReady(selection) &&
      satisfiesRequires(selection, mode, health, subtask.requires) ? selection : undefined;
  };
  /** Ordinary routing that prefers (never requires) a vendor outside `avoid`. */
  const selectAvoiding = (subtask: ExpandedSubtask, mode: RunMode, avoid: ReadonlySet<string>): Selection =>
    selectRow(subtask, mode, avoid.size > 0 ? { avoidVendors: avoid } : {});

  const picksByGroup = new Map<string, { models: string[]; vendors: string[] }>();
  /**
   * Candidate 1 routes normally; later ones take their own `candidate_routes` entry, or avoid the vendors (or at least the
   * models) already picked, warning when they cannot. A `routes[role]` entry for the author role seeds candidate 1 and
   * serves every candidate that has no distinct alternative (or whose diversity is "same"); the diversity search skips it.
   */
  const selectCandidate = (subtask: ExpandedSubtask, mode: RunMode, group: TournamentGroup, index: number): Selection => {
    const picks = picksByGroup.get(group.id) ?? { models: [], vendors: [] };
    picksByGroup.set(group.id, picks);
    const route = candidateRoutes.get(subtask.id);
    const diverse = route === undefined && index > 1 && group.diversity !== "same";
    let selection: Selection | undefined;
    if (diverse && group.diversity === "vendor") {
      selection = selectIndependent(subtask, mode, new Set(picks.vendors), undefined, { ignorePlanRoute: true });
    }
    if (diverse) selection ??= selectDistinctModel(subtask, mode, picks.models);
    selection ??= selectRow(subtask, mode, route ? { route } : {});
    const vendor = vendorOf(selection);
    if (diverse && picks.models.includes(selection.modelId)) {
      selection.notes.push(text.tournamentSameModel(subtask.id, selection.modelId));
    } else if (diverse && group.diversity === "vendor" && (!isKnownVendor(vendor) || picks.vendors.includes(vendor))) {
      selection.notes.push(text.tournamentSharedVendor(subtask.id, vendor));
    }
    picks.models.push(selection.modelId);
    picks.vendors.push(vendor);
    return selection;
  };
  /** A judge avoids every vendor its candidates use; when no independent route exists routing is ordinary and the self-review check flags it. */
  const selectJudge = (subtask: ExpandedSubtask, mode: RunMode, group: TournamentGroup): Selection => {
    const used = new Set(picksByGroup.get(group.id)?.vendors ?? []);
    return selectIndependent(subtask, mode, used) ?? selectAvoiding(subtask, mode, used);
  };

  /** Enabled, ready harnesses whose envelope in `mode` satisfies `requires`, in config order. */
  const capableHarnesses = (requires: SubtaskRequirements, mode: RunMode): string[] => [...new Set(Object.keys(config.models).flatMap((modelId) => {
    const candidate = isUsable(config, modelId);
    return candidate && satisfiesRequires(candidate, mode, health, requires) && isAllowedBySandboxPolicy(config, candidate, mode, health) &&
      !excluded(candidate, filters) && !activeFailure(candidate, filters)
      ? [candidate.model.harness] : [];
  }))];

  const categoryById = new Map(subtasks.map((subtask) => [subtask.id, getRoleDefinition(subtask.task_type)?.category]));
  const roleById = new Map(subtasks.map((subtask) => [subtask.id, resolveRoleId(subtask.task_type)]));
  // A ui_review is an "analysis" role, yet it delivers a verdict on its producer's work, so it is held to the same independence.
  const isReviewNode = (id: string): boolean => categoryById.get(id) === "review" || roleById.get(id) === "ui_review";
  const producersById = new Map(subtasks.flatMap((subtask) =>
    isReviewNode(subtask.id) ? [[subtask.id, upstreamProducers(subtask.id, links, isReviewNode)] as const] : []));
  const vendorById = new Map<string, string>();
  const vendorsOf = (ids: readonly string[]): Set<string> => new Set(ids.flatMap((id) => vendorById.has(id) ? [vendorById.get(id)!] : []));
  /**
   * A generated review of a deliverables plan prefers a vendor none of its producers use (reviews upstream included); when
   * no such vendor is ready, it prioritizes avoiding its direct terminal review/verifier producers, then any direct producer;
   * an explicit override always wins.
   */
  const selectDeliverableReview = (subtask: ExpandedSubtask, mode: RunMode): Selection => {
    const producers = producersById.get(subtask.id);
    const terminalReviews = producers ? producers.direct.filter(isReviewNode) : [];
    for (const used of producers ? [vendorsOf(producers.all), vendorsOf(terminalReviews), vendorsOf(producers.direct)] : []) {
      const pick = selectIndependent(subtask, mode, used);
      if (pick) return pick;
    }
    return selectAvoiding(subtask, mode, producers ? vendorsOf(producers.all) : new Set<string>());
  };
  /** Modes by subtask ID, to find the authors (writers) upstream of a review. */
  const modeById = new Map(subtasks.map((subtask) => [subtask.id, subtask.mode ?? defaultModeForRole(subtask.task_type)] as const));
  /** Vendors a unified review must differ from: its producers and every writer upstream of it (the repair author and the authors it repairs). */
  const reviewedVendorsOf = (id: string): Set<string> =>
    vendorsOf([...(producersById.get(id)?.all ?? []), ...[...ancestors.get(id) ?? []].filter((ancestor) => modeById.get(ancestor) === "write")]);
  /**
   * The single combined reviewer (and its delta re-reviews) has no second reviewer to make up for a shared vendor, so only
   * a ready model of a known vendor that no reviewed author uses qualifies; a weaker fallback is flagged unlaunchable below.
   */
  const selectUnifiedReview = (subtask: ExpandedSubtask, mode: RunMode): Selection => {
    const used = reviewedVendorsOf(subtask.id);
    return selectIndependent(subtask, mode, used) ?? selectAvoiding(subtask, mode, used);
  };
  /** Unified reviews whose final route is not independent of the reviewed authors and/or cannot take the job now. */
  const unifiedBlocked = new Map<string, { vendor: string; reviewed: string[]; independent: boolean; unavailable?: string }>();
  const authorVendors = new Map<string, number>();
  const scopeByItemId = new Map(subtasks.map((subtask) => [subtask.id, subtask.scope] as const));
  // Advisors of a design consultation are known before routing, so each one can steer clear of the host's vendor and its peers' vendors.
  const unrouted = subtasks.map((subtask) => ({
    subtask, mode: subtask.mode ?? defaultModeForRole(subtask.task_type), category: categoryById.get(subtask.id), vendor: "",
  }));
  const advisorIds = new Set(isDesignConsultation(unrouted, intent, ancestors)
    ? advisoryIndexes(unrouted, intent === "design_consult" || input.workflow?.kind === "design_consult").map((index) => subtasks[index].id)
    : []);
  const routedAdvisorVendors = new Set<string>();
  /** Explorers of one ultraplan (or one deliverable's ultraplan) spread across vendors: the vendors already taken, by pipeline. */
  const explorerVendors = new Map<string, Set<string>>();
  const explorerPipelineOf = (subtask: ExpandedSubtask): string | undefined =>
    subtask.workflowNode === true && EXPLORER_NODE_ID.test(subtask.origin) ? subtask.origin.replace(EXPLORER_NODE_ID, "") : undefined;
  /** A generated critic or verifier (a second opinion on upstream work) that is no review node but still judges its producers. */
  const isGeneratedChecker = (subtask: ExpandedSubtask): boolean => subtask.workflowNode === true &&
    resolveRoleId(subtask.task_type) === "second_opinion" && links.get(subtask.id)!.dependsOn.length > 0;
  /** The stage a `per_deliverable` node shares with the same node of every peer deliverable ("implement" for "m1.implement"). */
  const peerStageOf = (subtask: ExpandedSubtask): string | undefined => {
    const deliverables = workflow?.deliverables;
    if (deliverables?.layout !== "per_deliverable" || subtask.deliverablesNode !== true) return undefined;
    const owner = deliverables.ids.find((id) => subtask.origin.startsWith(`${id}.`));
    return owner === undefined ? undefined : subtask.origin.slice(owner.length + 1);
  };
  /** Peers of one stage run on one route, so the first peer's route (pool pick or `routes[role]`) serves the whole stage. */
  const peerSelections = new Map<string, Selection>();
  /** A readonly review with no `depends_on`: its independence is judged against the plan's write authors, not against producers. */
  const isStandaloneReview = (subtask: ExpandedSubtask, mode: RunMode): boolean =>
    isReviewNode(subtask.id) && mode !== "write" && links.get(subtask.id)!.dependsOn.length === 0;
  /** The route for one row: tournament seats, deliverables and unified reviews, advisors, explorers and checkers each avoid the vendors they must be independent of. */
  const chooseRoute = (subtask: ExpandedSubtask, mode: RunMode): Selection => {
    const role = subtask.tournament;
    const group = role ? tournaments.get(role.group) : undefined;
    if (group && role?.candidateIndex !== undefined) return selectCandidate(subtask, mode, group, role.candidateIndex);
    if (group && role?.judgePermutation !== undefined) return selectJudge(subtask, mode, group);
    // A deliverables review, and the single combined reviewer of a unified workflow, route to a vendor none of their producers use.
    const unifiedReview = isUnifiedReviewNode(subtask);
    if ((subtask.deliverablesNode === true || unifiedReview) && isReviewNode(subtask.id) &&
        subtask.override?.model === undefined && subtask.override?.harness === undefined) {
      return unifiedReview ? selectUnifiedReview(subtask, mode) : selectDeliverableReview(subtask, mode);
    }
    if (advisorIds.has(subtask.id)) {
      return selectAvoiding(subtask, mode, new Set([...(hostVendor ? [hostVendor] : []), ...routedAdvisorVendors]));
    }
    const pipeline = explorerPipelineOf(subtask);
    if (pipeline !== undefined) return selectAvoiding(subtask, mode, explorerVendors.get(pipeline) ?? new Set<string>());
    if (isReviewNode(subtask.id) || isGeneratedChecker(subtask)) {
      // A reviewer with no upstream edge is judged against the plan's write authors, so it prefers a vendor none of them used.
      const avoid = isStandaloneReview(subtask, mode) ? new Set(authorVendors.keys()) : vendorsOf(upstreamProducers(subtask.id, links, isReviewNode).all);
      return selectAvoiding(subtask, mode, avoid);
    }
    return selectRow(subtask, mode);
  };
  const routeSubtask = (subtask: ExpandedSubtask) => {
    const mode = subtask.mode ?? defaultModeForRole(subtask.task_type);
    const category = categoryById.get(subtask.id);
    const unifiedReview = isUnifiedReviewNode(subtask);
    const stage = peerStageOf(subtask);
    const peerKey = stage === undefined ? undefined : `${stage}\u0000${mode}\u0000${JSON.stringify(subtask.requires ?? null)}`;
    const peerPick = peerKey === undefined ? undefined : peerSelections.get(peerKey);
    const selection = peerPick ? { ...peerPick, notes: [...peerPick.notes] } : chooseRoute(subtask, mode);
    if (peerKey !== undefined && peerPick === undefined) peerSelections.set(peerKey, selection);
    const vendor = vendorOf(selection);
    vendorById.set(subtask.id, vendor);
    if (advisorIds.has(subtask.id) && isKnownVendor(vendor)) routedAdvisorVendors.add(vendor);
    const pipeline = explorerPipelineOf(subtask);
    if (pipeline !== undefined && isKnownVendor(vendor)) explorerVendors.set(pipeline, new Set([...(explorerVendors.get(pipeline) ?? []), vendor]));
    if (unifiedReview && isReviewNode(subtask.id)) {
      const reviewed = reviewedVendorsOf(subtask.id);
      // Even an explicit override is held to this: a unified review on an author's (or an unknown) vendor is not independent.
      const independent = !(reviewed.size > 0 && (!isKnownVendor(vendor) || reviewed.has(vendor) || reviewed.has(UNKNOWN_VENDOR)));
      // The final route must also be able to take the job now: a fallback to an uninstalled or cooling-down harness is no review.
      const unavailable = harnessUnavailableReason(selection, filters, health);
      if (!independent || unavailable) unifiedBlocked.set(subtask.id, { vendor, reviewed: [...reviewed].sort(), independent, unavailable });
    }
    const isAuthor = mode === "write";
    if (isAuthor) authorVendors.set(vendor, (authorVendors.get(vendor) ?? 0) + 1);
    return { subtask, mode, category, selection, vendor, isAuthor, wave: waveById.get(subtask.id)! };
  };
  // Routing runs in dependency order (stable within a wave), so a review always sees the vendors of every producer and upstream
  // author, whatever order subtasks[] declares them in; a standalone review goes after the writers of its wave so it sees their
  // vendors too. The result keeps the declared order.
  const routedById = new Map<string, ReturnType<typeof routeSubtask>>();
  const routingTurn = (subtask: ExpandedSubtask): number => isStandaloneReview(subtask, subtask.mode ?? defaultModeForRole(subtask.task_type)) ? 1 : 0;
  for (const subtask of [...subtasks].sort((first, second) =>
    waveById.get(first.id)! - waveById.get(second.id)! || routingTurn(first) - routingTurn(second))) {
    routedById.set(subtask.id, routeSubtask(subtask));
  }
  const selected = subtasks.map((subtask) => routedById.get(subtask.id)!);
  const designConsultation = isDesignConsultation(selected, intent, ancestors);
  const consultWorkflow = intent === "design_consult" || input.workflow?.kind === "design_consult";
  const advisory = designConsultation ? advisoryIndexes(selected, consultWorkflow) : [];
  // Both a full collapse (every advisor on one vendor) and a partial one (two of three share a vendor) are flagged.
  const advisorVendors = advisory.map((index) => selected[index].vendor);
  const duplicatedVendors = advisory.length >= 2 ? duplicatedAdvisorVendors(advisorVendors) : new Set<string>();
  // Independent coverage counts only known vendors other than the host's: an unknown vendor may be anyone's, and a host-vendor
  // advisor adds no independent perspective, so neither turns a single-independent-vendor plan into a "partial" one.
  const independentAdvisorVendors = new Set(advisorVendors.filter((vendor) => isKnownVendor(vendor) && vendor !== hostVendor));
  const partialDuplication = independentAdvisorVendors.size > 1;
  /** Vendors a replacement for the advisor at `position` must avoid: its own, the host's, and every other advisor's known one. */
  const consultAvoidVendors = (position: number, vendor: string): Map<string, number> => {
    const avoid = new Map<string, number>([[vendor, 1]]);
    if (hostVendor) avoid.set(hostVendor, 1);
    for (const index of advisory) {
      const other = selected[index].vendor;
      if (index !== position && isKnownVendor(other)) avoid.set(other, 1);
    }
    return avoid;
  };
  /** Floor-filtered replacements from an unused non-host vendor for the advisor at `position`. */
  const consultReplacements = (position: number): PlanAlternative[] => {
    const { subtask, mode, selection, vendor } = selected[position];
    const rowFilters: RoutingFilters = subtask.requires ? { ...filters, requires: subtask.requires } : filters;
    return crossVendorAlternatives(config, selection, subtask.task_type, mode, health, text, rowFilters, consultAvoidVendors(position, vendor));
  };
  /** True when at least one ready, floor-compliant model of an unused non-host vendor can replace the advisor at `position`. */
  const hasReadyReplacement = (position: number): boolean => consultReplacements(position).length > 0;
  /** `alternatives` set only when the consult check already decided them (a scarcity case with no ready replacement). */
  const consultWarnings = new Map<number, { message: string; alternatives?: PlanAlternative[] }>();
  for (const index of advisory) {
    const advisorVendor = selected[index].vendor;
    // An advisor of unknown vendor may be the host's vendor or another advisor's, so it never counts as independent.
    if (!isKnownVendor(advisorVendor)) {
      consultWarnings.set(index, { message: text.designConsultUnknownVendor });
    } else if (hostVendor !== undefined && advisorVendor === hostVendor) {
      // Every advisor that repeats the host's vendor adds no independent perspective, even when others differ. When no ready,
      // floor-compliant model of an unused non-host vendor exists, telling the host to switch would point at nothing.
      consultWarnings.set(index, hasReadyReplacement(index)
        ? { message: text.designConsultHostVendor(hostVendor) }
        : { message: text.designConsultScarceHostVendor(hostVendor), alternatives: [] });
    } else if (duplicatedVendors.has(advisorVendor)) {
      // A further vendor is worth asking for only when a ready model of it meets the role's floor; otherwise switching would
      // trade a stronger advisor for a weaker one, so the route is kept and only noted. A partial duplication keeps its own
      // wording and only for floored roles; a full collapse of the independent coverage always gets the scarcity wording.
      const noReplacement = !hasReadyReplacement(index);
      if (partialDuplication) {
        const keepStronger = roleQualityFloor(selected[index].subtask.task_type) !== undefined && noReplacement;
        consultWarnings.set(index, keepStronger
          ? { message: text.designConsultKeptStronger(advisorVendor), alternatives: [] }
          : { message: text.designConsultSameVendor(advisorVendor, true) });
      } else {
        consultWarnings.set(index, noReplacement
          ? { message: text.designConsultScarceVendor(advisorVendor), alternatives: [] }
          : { message: text.designConsultSameVendor(advisorVendor, false) });
      }
    }
  }
  // Only writers that may run at the same time can conflict; a writer ordered before another by depends_on never counts.
  const writerIds = selected.flatMap(({ subtask, mode }) => mode === "write" ? [subtask.id] : []);
  const parallelWriters = new Set<string>();
  writerIds.forEach((first, position) => {
    for (const second of writerIds.slice(position + 1)) {
      if (mayRunConcurrently(first, second, ancestors)) parallelWriters.add(first).add(second);
    }
  });
  const parallelWrite = parallelWriters.size > 0;
  const planWarnings: string[] = [...config.config_warnings];
  if (intent === "design_consult" && advisory.length === 0) planWarnings.push(text.designConsultNoAdvisors);

  /** Warning-only: prompt text that asks for access the row's readonly envelope lacks, unless `requires` already grants it. */
  const accessHints = (subtask: ExpandedSubtask, envelope: ExecutionEnvelope, selection: Selection, mode: RunMode): string[] => {
    const scanned = envelopeCoveredByRequires(envelope, subtask.requires);
    const capable = [...new Set([...capableHarnesses({ read_scope: "host_readable" }, mode), ...capableHarnesses({ shell: "readonly" }, mode)])];
    return detectPromptAccessHints([subtask.prompt ?? "", ...(subtask.acceptance ?? [])], input.cwd!.trim(), scanned, {
      driver: selection.harness.driver, harness: selection.model.harness, locale, capableHarnesses: capable,
    });
  };

  const items = selected.map(({ subtask, mode, category, selection, vendor, isAuthor, wave }, position): PlanPreviewItem => {
    const parallelWriter = parallelWriters.has(subtask.id);
    // A cwd_from target must leave a worktree behind for its reader, whatever its mode.
    const mustIsolate = parallelWriter || readersByProducer.has(subtask.id) ||
      (mode === "write" && (subtask.shardIndex !== undefined || subtask.tournament?.candidateIndex !== undefined));
    const recommendedIsolation: IsolationMode = mustIsolate ? "worktree" : "shared";
    const isolation = subtask.isolation ?? recommendedIsolation;
    const resolvedLinks = links.get(subtask.id)!;
    const harnessHealth = healthForCandidate(health?.[selection.model.harness], selection);
    const securityGuarantee = securityGuaranteeFor(selection.harness.driver, mode, harnessHealth);
    const warnings = [...selection.notes];
    const requires = subtask.requires;
    const envelope = resolveExecutionEnvelope(selection.harness.driver, mode, { harness: selection.harness, health: harnessHealth });
    const envelopeCheck = requires === undefined ? undefined
      : envelope ? envelopeSatisfiesRequirements(envelope, requires)
        : { ok: false, missing: ["execution_envelope: unknown"] };
    const rowFilters: RoutingFilters = requires ? { ...filters, requires } : filters;
    // A capable envelope does not help when the harness itself cannot take the job now (excluded, cooling down, not ready);
    // that holds for an explicit override too: a pin the harness cannot serve is not launchable.
    const unavailable = requires !== undefined && envelopeCheck?.ok === true
      ? harnessUnavailableReason(selection, rowFilters, health) : undefined;
    const envelopeBlock = unavailable ? { ok: false, missing: [`harness: ${unavailable}`] } : envelopeCheck;
    // A unified review that cannot be independent of its authors is not launchable (plan-local, like a capability gap).
    const reviewBlock = unifiedBlocked.get(subtask.id);
    const capability = reviewBlock
      ? {
        ok: false,
        missing: [
          ...(envelopeBlock && !envelopeBlock.ok ? envelopeBlock.missing : []),
          ...(reviewBlock.independent ? [] : [`independent_reviewer: not ${reviewBlock.reviewed.join("/")}`]),
          ...(reviewBlock.unavailable ? [`reviewer_route: ${reviewBlock.unavailable}`] : []),
        ],
      }
      : envelopeBlock;
    warnings.push(...(requiresMessages.get(subtask.id) ?? []));
    if (reviewBlock && !reviewBlock.independent) warnings.push(text.unifiedReviewNotIndependent(reviewBlock.vendor, reviewBlock.reviewed.join(", ")));
    else if (reviewBlock?.unavailable) warnings.push(text.unifiedReviewUnavailable(`${selection.model.harness}/${selection.modelId}`, reviewBlock.unavailable));
    if (envelopeBlock && !envelopeBlock.ok) {
      warnings.push(unavailable
        ? text.capableHarnessUnavailable(`${selection.model.harness}/${selection.modelId}`, unavailable, capableHarnesses(requires!, mode))
        : text.capabilityMismatch(`${selection.model.harness}/${selection.modelId}`, selection.harness.driver,
          envelopeBlock.missing.join(", "), describeEnvelope(envelope), capableHarnesses(requires!, mode)));
    } else if (mode === "readonly" && input.cwd?.trim() && envelope) {
      warnings.push(...accessHints(subtask, envelope, selection, mode));
    }

    if (selection.model.cost_tier === "premium") warnings.push(text.premium);
    if (securityGuarantee === "unsandboxed") warnings.push(text.unsandboxed);
    // A readonly Antigravity run cannot switch configured MCP servers off; it is still allowed (ORCH_DEPTH blocks recursion).
    if (mode === "readonly" && selection.harness.driver === "antigravity" &&
        (harnessHealth?.mcp_isolation ?? DRIVER_METADATA.antigravity.mcpIsolation) === "none") {
      warnings.push(text.readonlyMcpVisible(DRIVER_METADATA.antigravity.label));
    }
    if (DRIVER_METADATA[selection.harness.driver]?.contract === "experimental") {
      warnings.push(text.experimental(selection.harness.driver));
    }
    if (selection.model.is_stale) warnings.push(text.stale(selection.model.checked_at ?? "unknown"));
    if (harnessHealth && !harnessHealth.installed) warnings.push(text.missing(selection.model.harness));
    else if (harnessHealth?.auth_status === "unauthenticated") warnings.push(text.unauthenticated(selection.model.harness));
    if (parallelWriter && isolation === "shared") {
      warnings.push(text.shared);
    }
    if (subtask.isolationForced) warnings.push(subtask.isolationForced === "candidate" ? text.candidateWorktree : text.shardWorktree);
    if (input.cwdDirty && (recommendedIsolation === "worktree" || isolation === "worktree")) {
      warnings.push(text.dirty);
    }
    // A reviewer with upstream edges is judged against its own producers only; any standalone reviewer (including ui_review)
    // falls back to comparing against the plan's write authors.
    const producers = isReviewNode(subtask.id) ? producersById.get(subtask.id)?.all ?? [] : [];
    const producerVendors = producers.map((id) => vendorById.get(id)!);
    const hasUpstream = resolvedLinks.dependsOn.length > 0;
    const independenceCheck = !isReviewNode(subtask.id) ? undefined : hasUpstream ? "producers" as const : "plan" as const;
    const reviewVendors = independenceCheck === undefined ? undefined : independenceCheck === "producers"
      ? { chosen: vendor, authors: new Map(producerVendors.map((name) => [name, 1] as [string, number])) }
      : { chosen: vendor, authors: authorVendors };
    const independence = independenceCheck === undefined ? undefined : independenceCheck === "producers"
      ? producers.length > 0 ? producerIndependence(vendor, producerVendors) : undefined
      : reviewIndependence(vendor, isAuthor, authorVendors);
    if (independence === "same") warnings.push(text.selfReview(vendor));
    else if (independence === "unverified") warnings.push(text.selfReviewUnverified);
    const consultWarning = consultWarnings.get(position);
    if (consultWarning) warnings.push(consultWarning.message);
    const alternatives = consultWarning
      ? consultWarning.alternatives ?? consultReplacements(position)
      : pickAlternatives(config, selection, subtask.task_type, mode, health, text, rowFilters, reviewVendors);

    // The same gate the runner applies before a spawn: the operator's routing policy judges every row, the role's quality
    // floor every row except an unchanged preset pick (the operator's intent).
    const admission = admitRoute({
      config, role: subtask.task_type, candidate: selection, effort: selection.effort, selectionSource: selection.source,
    });
    // The effort the gate judged: the CLI's native one when the model name pins its own.
    const judgedRowEffort = admission.effort;
    const floorBreach = admission.floor && !admission.floor.ok ? admission.floor : undefined;
    // The hard block covers the verdict roles (those with a tier floor) and any role the model lists in avoid_roles.
    const enforceFloor = admission.floorBlocked;
    const route = `${selection.model.harness}/${selection.modelId}`;
    if (!admission.policy.ok) {
      warnings.push(text.operatorPolicyBlocked(route, judgedRowEffort, admission.policy.violations.map(({ policy, reason }) => `${policy}: ${reason}`)));
    }
    if (admission.implicitMax) warnings.push(text.implicitMaxBlocked(route));
    if (admission.policy.effortAvoided) warnings.push(text.effortAvoided(route, judgedRowEffort));
    if (floorBreach) {
      if (floorBreach.tierBelow || floorBreach.effortBelow) {
        // Any explicit choice (override, plan route, candidate route) is reported as one; only an unchanged pool pick is a fallback.
        const belowFloor = selection.source !== "pool" ? text.overrideBelowRoleFloor : text.fallbackBelowRoleFloor;
        warnings.push(belowFloor(subtask.task_type, route, `tier ${selection.model.tier}, effort ${judgedRowEffort}`,
          describeFloorRequirement(subtask.task_type), enforceFloor));
      }
      if (floorBreach.avoidedNotes.length > 0) warnings.push(text.roleAvoidedModel(subtask.task_type, route, floorBreach.avoidedNotes));
      if (floorBreach.avoidedByRole) warnings.push(text.roleAvoidedByRole(subtask.task_type, route, enforceFloor));
    }
    const missingCapabilities = [...(capability && !capability.ok ? capability.missing : []), ...admission.missingCapabilities];

    // Warn-only hints: none of them changes routing or blocks the plan.
    // The complexity that actually steered routing: an exempt role ignores "deep", so it keeps this warning.
    if (mode === "write" && selection.model.tier === "deep" && effectiveComplexity(subtask, subtask.task_type) !== "deep" && subtask.prompt !== undefined &&
        subtask.prompt.length < SHORT_WRITE_PROMPT_CHARS) {
      warnings.push(text.deepModelShortPrompt(selection.modelId, subtask.prompt.length));
    }
    // A review that declares no scope judges its producer's work, so it is sliced by the scope that work declared.
    const slicingScope = subtask.scope ?? inheritedReviewScope(resolvedLinks, scopeByItemId);
    const slicing = mode === "readonly" && subtask.shardIndex === undefined && slicingScope && isSliceableReviewRole(subtask.task_type)
      ? suggestReviewSlicing(subtask.id, subtask.title, slicingScope.map((pattern) => normalizeScopePattern(pattern) || ROOT_SCOPE))
      : undefined;
    if (slicing) {
      warnings.push(text.reviewSlicing(subtask.id, slicing.paths, slicing.subsystems, slicing.advice.slices.map((slice) => slice.id)));
    }
    const unboundedChecker = unboundedCheckerOf(
      subtask, mode, subtask.workflowNode ? workflowCriteriaForNode(input.workflow, subtask.origin) : [],
    );
    if (unboundedChecker) warnings.push(text.boundedCheckerScope(subtask.id, unboundedChecker));
    const skillHintWarning = previewSkillHintWarning({
      role: subtask.task_type, mode: config.defaults.role_personas, roles: config.roles, harnessId: selection.model.harness, runMode: mode,
      skills: harnessEcosystemEnvelopes(
        { driver: selection.harness.driver, ecosystemEnvelopes: DRIVER_ECOSYSTEM_ENVELOPES[selection.harness.driver] }, selection.harness,
      )[mode].skills,
    });
    if (skillHintWarning) warnings.push(skillHintWarning);

    const tournament = subtask.tournament;
    return {
      index: position + 1,
      wave,
      id: subtask.id,
      title: subtask.title,
      task_type: subtask.task_type,
      harness: selection.model.harness,
      harness_display_name: selection.harness.display_name,
      driver: selection.harness.driver,
      model: selection.modelId,
      model_display_name: selection.model.display_name,
      cli_model: selection.model.cli_model,
      effort: selection.effort,
      ...(judgedRowEffort !== selection.effort ? { native_effort: judgedRowEffort } : {}),
      mode,
      mode_source: subtask.mode && !subtask.generatedMode ? "user" : "default",
      isolation,
      recommended_isolation: recommendedIsolation,
      isolation_source: subtask.isolation && !subtask.isolationForced ? "user" : "recommended",
      tier: selection.model.tier,
      cost_tier: selection.model.cost_tier,
      cost_note: selection.model.cost_note,
      security_guarantee: securityGuarantee,
      ...(envelope ? { execution_envelope: envelope } : {}),
      ...(requires ? { requires: structuredClone(requires) } : {}),
      ...((capability && !capability.ok) || !admission.ok ? {
        launchable: false as const, blocked_reason: "CAPABILITY_MISMATCH" as const, missing_capabilities: missingCapabilities,
      } : {}),
      selection_source: selection.source,
      ...(subtask.override?.effort !== undefined ? { effort_pinned: true as const } : {}),
      ...(subtask.optional === true ? { optional: true as const } : {}),
      ...(peerStageOf(subtask) !== undefined ? { peer_group: peerStageOf(subtask) } : {}),
      ...(selection.baseEffort !== undefined ? { base_effort: selection.baseEffort } : {}),
      ...(harnessHealth ? { harness_auth_status: harnessHealth.auth_status, harness_installed: harnessHealth.installed } : {}),
      is_stale: selection.model.is_stale,
      pros: shorten(selection.model.strengths[0]),
      risks: shorten(selection.model.weaknesses[0]),
      warnings,
      alternatives,
      ...(resolvedLinks.dependsOn.length > 0 ? { depends_on: [...resolvedLinks.dependsOn] } : {}),
      ...(resolvedLinks.evidenceOnlyInputs.length > 0 ? { evidence_only_inputs: [...resolvedLinks.evidenceOnlyInputs] } : {}),
      ...(subtask.scope ? { scope: subtask.scope.map((pattern) => normalizeScopePattern(pattern) || ROOT_SCOPE) } : {}),
      ...(subtask.acceptance ? { acceptance: [...subtask.acceptance] } : {}),
      ...(subtask.output ? { output: subtask.output } : {}),
      ...(resolvedLinks.inputs ? { inputs: resolvedLinks.inputs.map((edge) => ({ ...edge })) } : {}),
      ...(resolvedLinks.cwdFrom ? { cwd_from: resolvedLinks.cwdFrom } : {}),
      ...(subtask.prompt !== undefined ? { prompt: subtask.prompt } : {}),
      ...(tournament ? { tournament_group: tournament.group } : {}),
      ...(tournament?.candidateIndex !== undefined ? { candidate_index: tournament.candidateIndex } : {}),
      ...(tournament?.candidateIndex !== undefined && subtask.approach_angle !== undefined ? { approach_angle: subtask.approach_angle } : {}),
      ...(tournament?.judgePermutation !== undefined ? {
        is_judge: true, judge_candidates: [...(tournament.judgeCandidates ?? [])], judge_permutation: tournament.judgePermutation,
      } : {}),
      ...(slicing ? { suggested_slicing: slicing.advice } : {}),
      ...(floorBreach ? { role_floor: { ok: false as const, reasons: [...floorBreach.reasons] } } : {}),
    };
  });

  const belowFloorIds = items.flatMap((item) => item.role_floor ? [item.id] : []);
  if (belowFloorIds.length > 0) planWarnings.push(text.roleFloorPlan(belowFloorIds));

  const itemsByWave = waves.map((_ids, index) => items.filter((item) => item.wave === index + 1));
  const waveFloors = computeWaveFloors(config, itemsByWave);
  for (const floor of waveFloors) {
    const timedCount = itemsByWave[floor.wave - 1].filter((item) => latencyP50(config, item) !== undefined).length;
    if (timedCount >= 2 && floor.p50_sec >= WAVE_OUTLIER_RATIO * floor.median_sec) {
      planWarnings.push(text.waveFloor(floor.wave, Math.round(floor.p50_sec), floor.slowest_id, floor.slowest_model, Math.round(floor.median_sec)));
    }
  }
  for (const group of concurrentGroups(items.filter((item) => item.mode === "write" && item.isolation === "shared"), ancestors)) {
    planWarnings.push(text.sharedWrites(group.map((item) => `#${item.index}`).join(", ")));
  }
  // Shards and candidates of one subtask share its scope by construction and never merge into one checkout.
  const scopedWriters = items.filter((item) => item.mode === "write" && item.scope && item.scope.length > 0);
  scopedWriters.forEach((first, position) => {
    for (const second of scopedWriters.slice(position + 1)) {
      if (subtasks[first.index - 1].origin === subtasks[second.index - 1].origin) continue;
      if (!mayRunConcurrently(first.id, second.id, ancestors) || !scopesOverlap(first.scope!, second.scope!)) continue;
      const overlapWaves = [...new Set([first.wave, second.wave])].sort((left, right) => left - right);
      planWarnings.push(text.scopeOverlap(first.id, second.id, overlapWaves));
    }
  });
  const peerTags = new Map<string, string[]>();
  const tagPeers = (ids: readonly string[], tag: string): void => {
    for (const id of ids) {
      const existing = peerTags.get(id) ?? [];
      // Overlapping groups share rows; each tag renders once per row.
      if (!existing.includes(tag)) peerTags.set(id, [...existing, tag]);
    }
  };
  const advisorPositions = new Set(advisory);
  // Any design consultation (explicit or inferred) compares independent advisors on purpose, support rows included;
  // shards split one task on purpose, so neither is ever a set of dealt-out peers.
  const peerCandidates = designConsultation ? [] : items.filter((item) => {
    const subtask = subtasks[item.index - 1];
    return !subtask.tournament && !subtask.workflowNode && subtask.shardIndex === undefined && !advisorPositions.has(item.index - 1);
  });
  /** Where routing would send an overridden row without its override (same requires, cooldowns and exclusions). */
  const unpinnedRoutes = new Map<string, string | undefined>();
  const unpinnedRoute = (item: PlanPreviewItem): string | undefined => {
    if (unpinnedRoutes.has(item.id)) return unpinnedRoutes.get(item.id);
    const { subtask, mode } = selected[item.index - 1];
    let route: string | undefined;
    try {
      const pick = selectRow({ ...subtask, override: undefined }, mode);
      route = `${pick.model.harness}/${pick.modelId}`;
    } catch (cause) {
      if (!(cause instanceof PlanPreviewError)) throw cause;
    }
    unpinnedRoutes.set(item.id, route);
    return route;
  };
  for (const warning of peerRouteSkewWarnings(peerCandidates, subtasks, ancestors, unpinnedRoute, text)) {
    planWarnings.push(warning.message);
    tagPeers(warning.ids, "peer_route_skew");
  }
  for (const warning of peerSinglePassWarnings(peerCandidates, items, links, ancestors, text)) {
    planWarnings.push(warning.message);
    tagPeers(warning.ids, "peer_single_pass");
  }
  const concurrency = summarizeConcurrency(config, items, input.concurrencyByHarness, input.liveConcurrency);
  // Waves run one after another, so the queue warning looks at the busiest wave of each harness, not the whole plan.
  const peakPerHarness = new Map<string, number>();
  for (const waveItems of itemsByWave) {
    const counts = new Map<string, number>();
    for (const item of waveItems) counts.set(item.harness, (counts.get(item.harness) ?? 0) + 1);
    for (const [harnessId, count] of counts) peakPerHarness.set(harnessId, Math.max(peakPerHarness.get(harnessId) ?? 0, count));
  }
  for (const [harnessId, entry] of Object.entries(concurrency.per_harness)) {
    const peak = peakPerHarness.get(harnessId) ?? entry.planned_subtasks;
    if (peak > entry.effective_cap) {
      planWarnings.push(text.harnessQueue(harnessId, peak, entry.effective_cap, concurrency.max_queue_size === 0));
    }
  }
  const exhausted = delegation.state === "exhausted";
  if (exhausted) {
    const blocked = Object.entries(delegation.blocked_by_harness).map(([id, reason]) => `${id}: ${reason}`).join(", ");
    planWarnings.push(text.delegationExhausted(blocked));
  }
  // Plan-wide availability is not enough: every row must itself be allowed to run under the sandbox policy.
  const unrunnableRows = items.filter((item) => !sandboxAllows(config, item.mode, item.security_guarantee));
  const capabilityRows = items.filter((item) => item.blocked_reason === "CAPABILITY_MISMATCH");
  const delegationBlocked = exhausted || unrunnableRows.length > 0;
  const launchable = !delegationBlocked && capabilityRows.length === 0;
  const blockedByHarness: Record<string, DelegationBlockReason> = exhausted
    ? delegation.blocked_by_harness : Object.fromEntries(unrunnableRows.map((item) => [item.harness, "sandbox_policy" as const]));
  const showWave = waves.length > 1 || items.some((item) => item.depends_on !== undefined);

  return {
    plan_id: `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    ...(deprecation ? { deprecations: [deprecation] } : {}),
    config_revision: config.revision,
    created_at: new Date().toISOString(),
    parallel_write_detected: parallelWrite,
    items,
    waves,
    warnings: [...items.flatMap((item) => item.warnings.map((warning) => `#${item.index}: ${warning}`)), ...planWarnings],
    markdown_table: [
      showWave ? text.headerWithWave : text.header, showWave ? WAVE_TABLE_DIVIDER : TABLE_DIVIDER,
      ...items.map((item) => renderRow(item, showWave, peerTags.get(item.id))),
    ].join("\n"),
    ...(input.workflow ? { workflow_kind: input.workflow.kind } : {}),
    ...(workflow?.policy ? { workflow_policy: workflow.policy } : {}),
    ...(waveFloors.length > 0 ? { wave_floor_p50: waveFloors } : {}),
    ...(input.auto_advance !== undefined ? { auto_advance: input.auto_advance } : {}),
    ...(plan.tournaments.length > 0 ? {
      tournament_groups: Object.fromEntries(plan.tournaments.map((group): [string, PlanTournamentGroup] => [group.id, {
        candidates: [...group.candidates], judge_ids: [...group.judges], diversity: group.diversity, cost_multiplier: group.candidates.length,
      }])),
    } : {}),
    ...planBudget,
    ...(input.excludeHarnesses ? { exclude_harnesses: [...input.excludeHarnesses] } : {}),
    ...(filters.excludeModels ? { exclude_models: [...filters.excludeModels] } : {}),
    ...(explicitHarnesses.length > 0 ? { explicit_harnesses: explicitHarnesses } : {}),
    ...(explicitModels.length > 0 ? { explicit_models: explicitModels } : {}),
    concurrency,
    timeouts: summarizeTimeouts(config.defaults),
    delegation_status: delegation.state,
    launchable,
    ...(designConsultation ? { intent: "design_consult" as const } : intent ? { intent } : {}),
    ...(hostVendor ? { host_vendor: hostVendor } : {}),
    ...(launchable ? {} : delegationBlocked ? {
      blocked_reason: "DELEGATION_UNAVAILABLE" as const,
      blocked_by_harness: blockedByHarness,
      ...(exhausted && delegation.earliest_retry_at ? { earliest_retry_at: delegation.earliest_retry_at } : {}),
    } : { blocked_reason: "CAPABILITY_MISMATCH" as const }),
  };
}
