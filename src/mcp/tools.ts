import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AdapterRegistryLike } from "../adapters/types.js";
import { resolveHarnessEnvelopes } from "../adapters/probe-utils.js";
import { harnessEcosystemEnvelopes } from "../adapters/registry.js";
import { requirementsMatchSaved, resolveExecutionEnvelope } from "../planner/capabilities.js";
import { discoverAllCliLimits } from "../config/cli-limits.js";
import { getRunsDir, getWorktreesDir } from "../config/paths.js";
import { DRIVER_METADATA } from "../drivers.js";
import type { HarnessConfig } from "../config/schema.js";
import { resolveModelAlias, type ConfigManager, type ConfigSnapshot, type ResolvedModel } from "../config/resolver.js";
import { createSecretRedactor, logger, redactSecrets } from "../logging.js";
import {
  ARTIFACT_INPUT_PARTS, buildPlanPreview, COMPLEXITY_LEVELS, delegationAvailability, MAX_CANDIDATES, MAX_SHARDS, PlanPreviewError,
  legacyPresetDeprecation, suggestRuntimeAlternatives, TOURNAMENT_DIVERSITIES, type DelegationAvailability,
  type PlanLiveConcurrency, type PlanPreviewResult, type PlanRouteInput, type PlanSubtaskInput,
} from "../planner/preview.js";
import { rankPoolCandidates } from "../planner/pool.js";
import {
  DELIVERABLE_ROUTING_KEYS, MAX_DELIVERABLES, MIN_DELIVERABLES, REVIEW_MODES, WORKFLOW_KINDS, WORKFLOW_LAYOUTS, WORKFLOW_TIERS,
  type WorkflowDeliverable, type WorkflowSpec,
} from "../planner/workflows.js";
import {
  ROLES, ROLE_FLOORS, UNKNOWN_VENDOR, defaultModeForRole, getRoleDefinition, inferVendorFamily, keywordsForRole, resolveRoleId,
} from "../roles/registry.js";
import { resolveHarnessConcurrency } from "../runtime/concurrency.js";
import { CONTRACT_KINDS } from "../runtime/contracts.js";
import { allowedRootsFromEnv, checkRecursionLimit, revalidateCwd, validateCwd, type ValidatedCwd } from "../runtime/guard.js";
import type { LogPart } from "../runtime/job-store.js";
import { truncateUtf8 } from "../runtime/output.js";
import type { PlanProgressSummary } from "../runtime/plan-ledger.js";
import { deriveSessionKey, sessionDisplayId } from "../runtime/session-key.js";
import {
  assertSystemContextFits, defaultFailureScope, type IntegrateResponse, type JobActivity, type OrchestratorRunner, type QueueExplanation,
  type RunJobRequest, type WaitForStatusOptions, type WaitForStatusResult,
} from "../runtime/runner.js";
import type {
  ConfigDeprecation, EcosystemEnvelope, ErrorCode, HarnessConcurrencyInfo, HarnessHealth, JobRecord, ReviewExhaustedDetails, RunMode,
  StructuredError, SubtaskRequirements,
} from "../types.js";
import { RunIdempotencyLedger, canonicalMcpRequest, runFingerprint, type IdempotentRun } from "./idempotency.js";
import {
  invalidInputError, looseEnum, normalizeContextId, optBool, optInt, optNum, optObj, optObjList, optStr, optStrList, pickKnown,
  unknownArgsWarning, type NestedArgs,
} from "./input.js";

export interface ToolDependencies {
  configManager: ConfigManager;
  adapterRegistry: AdapterRegistryLike;
  runner: Pick<OrchestratorRunner<PlanPreviewResult>, "savePlan" | "getPlan" | "getRuntimeDegradations" | "clearRuntimeDegradations" | "run" | "getJob" | "listJobs" |
    "waitForStatus" | "readLogs" | "cancelJob" | "shutdown"> &
    Partial<Pick<OrchestratorRunner<PlanPreviewResult>, "waitForStatusDetailed" | "getJobActivity" | "getConcurrencySnapshot" | "explainQueue" |
      "savePlanDurable" | "getPersistedPlan" | "getPlanProgress" | "integrate" | "launchReady" | "cancelPlan" | "skipNode" | "getJudgeLabelMap" | "getJobSavedSubtaskRef" | "recursionLimitError">>;
  /** Interval between `notifications/progress` heartbeats while orch_status holds (default 15000). */
  progressIntervalMs?: number;
  /** Hold cap for clients that send no progress token, and the first ramp step for those that do (default 40000). */
  initialHoldCapMs?: number;
  /** Largest hold cap the self-calibrating ramp may reach (default 600000). */
  maxHoldCapMs?: number;
  /** Window for coalescing tightly clustered completions into one `any_terminal` wake (default 1500). */
  settleMs?: number;
  /** Where orchestrator worktrees live, so a job running in one counts against its main repository; default is the state dir. */
  worktreesDir?: string;
}

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const BRIEF_CATALOG_BYTES = 8_000;
/** Bounds of the `orch_catalog` filters `roles`, `top` and `models`. */
const MAX_CATALOG_ROLES = 25;
const MAX_CATALOG_TOP = 20;
const MAX_CATALOG_MODELS = 12;
/** Page size of a full catalog when the caller sets no `limit` (a brief page defaults to every matching model). */
const DEFAULT_FULL_CATALOG_LIMIT = 20;
const PLAN_TTL_MS = 60 * 60 * 1_000;
const DEFAULT_OUTPUT_BYTES = 24_000;
/** Top-level note of a full catalog page that had to drop the per-harness ecosystem tables to fit its byte budget. */
const ECOSYSTEM_OMITTED_HINT =
  'Per-harness ecosystem_envelopes did not fit this page; pass harness: "<id>" (or run agrmcp doctor --json) to see them.';
const DIAGNOSTICS_TRIMMED_HINT = 'Probe diagnostics and model card prose did not fit this page; pass harness: "<id>" or run agrmcp doctor --json for them.';
/** Optional probe diagnostics a full catalog row sheds before its ecosystem tables (top level and inside `concurrency`). */
const TRIMMABLE_ROW_DIAGNOSTICS: readonly string[] = ["binary_path", "note", "reason", "warnings", "config_files"];
/** Free-text fields of a full model card, shed together with the probe diagnostics. */
const TRIMMABLE_MODEL_PROSE: readonly string[] = ["description", "cost_note", "speed_note", "strengths", "weaknesses", "best_for", "avoid_for"];
/** A model's `role_fit` score (0..3) at or above which a `task_type` filter counts it as made for the role. */
const STRONG_ROLE_FIT = 3;
/** Hint of a brief catalog page: where the rest of a model's card, and a ranking by role, come from. */
const BRIEF_CATALOG_HINT = 'detail: "full" or models: [ids] give full cards; roles: [ids] with top ranks the pool per role.';

function withoutKeys<T extends object>(value: T, keys: readonly string[]): T {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))) as T;
}

/** Byte caps of a row's free-text `version` and cooldown `runtime_warning` once a catalog page has to shed diagnostics. */
const TRIMMED_VERSION_BYTES = 64;
const TRIMMED_RUNTIME_WARNING_BYTES = 160;
/** The last-resort cooldown note length, kept (rather than the ecosystem tables or `eco` codes dropped) on a crowded page. */
const LEAN_RUNTIME_WARNING_BYTES = 48;
/** A brief page that sheds its optional metadata keeps at most this many config warnings, each clipped to the byte cap. */
const SLIM_CONFIG_WARNINGS = 2;
const SLIM_CONFIG_WARNING_BYTES = 120;
/** Top-level note of a brief catalog page that dropped its config paths and hint, and clipped its config warnings, to fit. */
const METADATA_TRIMMED_HINT = "Config paths and full config warnings did not fit this page; run agrmcp config show --json for them.";

/** Brief page metadata with long values shed: no paths or hint, and config warnings clipped (never emptied when present). */
function slimConfigWarnings(warnings: readonly string[]): { config_warnings: string[]; config_warnings_total?: number } {
  const clip = (text: string) => Buffer.byteLength(text) <= SLIM_CONFIG_WARNING_BYTES ? text : `${clipBytes(text, SLIM_CONFIG_WARNING_BYTES - 3)}...`;
  return {
    config_warnings: warnings.slice(0, SLIM_CONFIG_WARNINGS).map(clip),
    ...(warnings.length > SLIM_CONFIG_WARNINGS ? { config_warnings_total: warnings.length } : {}),
  };
}

/** A tool reply names at most this many retired keys per notice (fewer once it sheds metadata); `agrmcp config show --json` lists them all. */
const TOOL_DEPRECATION_KEYS = 8;
const SLIM_TOOL_DEPRECATION_KEYS = 3;
const TOOL_DEPRECATION_KEY_BYTES = 80;

/**
 * The `config_deprecations` field of a tool reply: absent when the user config carries no retired keys, so a clean config
 * costs no bytes. `slim` drops the message (the code and the keys say the same) for a reply that is shedding detail to fit.
 */
function configDeprecationNote(deprecations: readonly ConfigDeprecation[], slim = false): { config_deprecations?: object[] } {
  if (deprecations.length === 0) return {};
  const maxKeys = slim ? SLIM_TOOL_DEPRECATION_KEYS : TOOL_DEPRECATION_KEYS;
  const clip = (key: string) => Buffer.byteLength(key) <= TOOL_DEPRECATION_KEY_BYTES ? key : `${clipBytes(key, TOOL_DEPRECATION_KEY_BYTES - 3)}...`;
  return {
    config_deprecations: deprecations.map(({ code, keys, message }) => ({
      code,
      keys: keys.slice(0, maxKeys).map(clip),
      ...(keys.length > maxKeys ? { keys_total: keys.length } : {}),
      ...(slim ? {} : { message }),
    })),
  };
}

/** `row` with its `runtime_warning` clipped to `maxBytes` (an ellipsis marks the cut) and, given a cap, its `version` too. */
function clipRowText<T extends object>(row: T, warningBytes: number, versionBytes?: number): T {
  const { runtime_warning: warning, version } = row as { runtime_warning?: unknown; version?: unknown };
  const clip = (text: string, maxBytes: number) => Buffer.byteLength(text) <= maxBytes ? text : `${clipBytes(text, maxBytes - 3)}...`;
  return {
    ...row,
    ...(typeof warning === "string" ? { runtime_warning: clip(warning, warningBytes) } : {}),
    ...(typeof version === "string" && versionBytes !== undefined ? { version: clip(version, versionBytes) } : {}),
  };
}

/**
 * A full catalog row without its optional probe diagnostics, `version` and cooldown note clipped (`lean`: the version
 * dropped and the note cut to a stub); identity, health, contract and both envelope tables stay.
 */
function trimRowDiagnostics(row: object, lean = false): object {
  const trimmed = withoutKeys(row, lean ? [...TRIMMABLE_ROW_DIAGNOSTICS, "version"] : TRIMMABLE_ROW_DIAGNOSTICS) as { concurrency?: object };
  const clipped = lean ? clipRowText(trimmed, LEAN_RUNTIME_WARNING_BYTES) : clipRowText(trimmed, TRIMMED_RUNTIME_WARNING_BYTES, TRIMMED_VERSION_BYTES);
  return clipped.concurrency ? { ...clipped, concurrency: withoutKeys(clipped.concurrency, TRIMMABLE_ROW_DIAGNOSTICS) } : clipped;
}

/**
 * Legend of the brief `eco` code: one letter per ecosystem field (instructions, skills, native_subagents, mcp_isolation),
 * readonly before the slash, write after it.
 */
const ECO_LEGEND = "readonly/write; letters = instructions,skills,native_subagents,mcp_isolation: n native, s stripped, " +
  "r readonly_disabled, c enforced_clamp, d disabled_in_mode, o always_off, e enforced, a selective_allowlist, ? unknown/unverified";
const ECO_CODES = {
  instructions: { native: "n", stripped: "s", unknown: "?" },
  skills: { native: "n", stripped: "s", readonly_disabled: "r", unknown: "?" },
  native_subagents: { enforced_clamp: "c", disabled_in_mode: "d", always_off: "o", unverified: "?" },
  mcp_isolation: { enforced: "e", selective_allowlist: "a", unverified: "?" },
} as const;

/** One mode's ecosystem envelope as four letters (see `ECO_LEGEND`). */
function ecoLetters(envelope: EcosystemEnvelope): string {
  return ECO_CODES.instructions[envelope.instructions] + ECO_CODES.skills[envelope.skills]
    + ECO_CODES.native_subagents[envelope.native_subagents] + ECO_CODES.mcp_isolation[envelope.mcp_isolation];
}

/** The brief catalog's compact ecosystem code, e.g. `nrde/nnca`: readonly letters, a slash, write letters. */
export function compactEcosystemCode(envelopes: Record<RunMode, EcosystemEnvelope>): string {
  return `${ecoLetters(envelopes.readonly)}/${ecoLetters(envelopes.write)}`;
}
// Leave room for the SDK's outer JSON-RPC encoding even with an oversized config value.
const MAX_OUTPUT_BYTES = 1_048_576;
const MAX_WAIT_MS = 600_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 15_000;
const DEFAULT_INITIAL_HOLD_CAP_MS = 40_000;
const DEFAULT_MAX_HOLD_CAP_MS = 600_000;
const DEFAULT_SETTLE_MS = 1_500;
const INTERMEDIATE_HOLD_CAPS_MS = [90_000, 180_000, 300_000];
/** A dropped hold implies the host limit is somewhere below the elapsed time; stay this far under it. */
const HOLD_SAFETY_MARGIN_MS = 15_000;
const MIN_LEARNED_HOLD_CAP_MS = 15_000;
const CLEAN_STREAK_TO_RAISE_CAP = 2;
const LEARNED_CAP_RECOVERY_FACTOR = 1.5;
const MIN_EXPLICIT_HOLD_CAP_MS = 1_000;
const HEALTH_PROBE_CEILING_MS = 2_000;
const MAX_PROGRESS_RUNNING_JOBS = 3;
const PROGRESS_INITIAL_FRAME_MS = 1_000;
/** How long a progress notification may stay unflushed once its hold is over; a stalled stdout reader must not hold the reply. */
const PROGRESS_FLUSH_GRACE_MS = 1_000;
const STATUS_SUMMARY_BYTES = 1_024;
const STATUS_STRUCTURED_BYTES = 4_096;
const STATUS_LABEL_READ_CONCURRENCY = 8;
const MIN_CANDIDATES = 2;
const MAX_STAGED_TARGETS = 200;
const MAX_LOG_CHUNK_BYTES = 24_000;
const OVERSIZED_ERROR: StructuredError = {
  code: "INTERNAL_ERROR",
  message: "The response exceeds max_mcp_output_bytes. Request fewer items or increase the configured limit.",
  retryable: false,
};
const EXHAUSTED_MESSAGE = "All enabled delegation models are unavailable. Stop all main work, do not run subtasks directly, " +
  "and notify the user with the blocked harnesses and recovery options.";
const EXHAUSTED_SHORT_MESSAGE = "All delegation models are unavailable. Stop all main work and notify the user.";
const MODES = ["readonly", "write"] as const;
const ISOLATIONS = ["shared", "worktree"] as const;
const MODE_ALIASES = { read_only: "readonly", read_write: "write" } as const;
const ISOLATION_ALIASES = { git_worktree: "worktree" } as const;
const UNTIL_VALUES = ["any_change", "any_terminal", "all_terminal", "quorum"] as const;
const UNTIL_ALIASES = {
  any: "any_terminal", terminal: "any_terminal", all: "all_terminal", change: "any_change", changes: "any_change",
} as const;
const LOG_PARTS = ["summary", "stdout", "stderr", "diff", "files", "checkpoint"] as const;
const LOG_PART_ALIASES = {
  result: "summary", output: "stdout", log: "stdout", err: "stderr", error: "stderr", patch: "diff", meta: "files",
} as const;
const MAX_INVALID_INPUT_ITEMS = 20;
const MAX_INVALID_INPUT_ITEM_CHARS = 120;
const MAX_INVALID_INPUT_EXAMPLE_CHARS = 1_500;
const TIGHT_INVALID_INPUT_EXAMPLE_CHARS = 500;
const MAX_RESUME_CHARS = 1_000;
const PREVIEW_EXAMPLE = {
  cwd: "/abs/project", subtasks: [{ id: "review", title: "Review the change", task_type: "review", mode: "readonly" }],
};
/**
 * Errors raised before any CLI started and caused by provider/model admission: another route is safe.
 * QUEUE_FULL and CONCURRENCY_LIMIT are deliberately absent: they are local capacity limits that follow the caller to any
 * harness, so rerouting only moves the load; the caller should wait for running jobs or lower the parallelism instead.
 */
const REROUTABLE_ADMISSION_ERRORS: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "HARNESS_UNAVAILABLE", "MODEL_UNSUPPORTED", "CLI_NOT_FOUND", "AUTH_REQUIRED", "QUOTA_EXCEEDED", "RATE_LIMITED",
  "PROVIDER_OVERLOADED", "PROMPT_TOO_LARGE", "CAPABILITY_MISMATCH",
]);

const CATALOG_SHAPE = {
  detail: looseEnum(["brief", "full"], { compact: "brief", short: "brief", summary: "brief", verbose: "full", detailed: "full" }, "brief"),
  search: optStr(),
  task_type: optStr(),
  preset: optStr().describe("Retired: accepted and ignored (the reply reports deprecations: LEGACY_PRESET_ARGUMENT_IGNORED). The catalog lists models, not presets."),
  include_preset_roles: optBool().describe("Retired: accepted and ignored, like preset."),
  harness: optStr(),
  tier: looseEnum(["deep", "standard", "light", "specialist"]),
  include_unavailable: optBool(),
  refresh_health: optBool(false),
  roles: optStrList().describe(`Role ids or aliases (at most ${MAX_CATALOG_ROLES}): keep only models eligible for at least one, best first.`),
  top: optInt({ min: 1, max: MAX_CATALOG_TOP }).describe(`With roles: keep only the best ${MAX_CATALOG_TOP} or fewer models per role.`),
  models: optStrList().describe(`Model ids or aliases (at most ${MAX_CATALOG_MODELS}): return their full cards.`),
  limit: optInt({ min: 1, max: 100, clampMax: 100 })
    .describe("Most models per page. Omitted: 20 for detail full, every matching model for brief (until its byte budget)."),
  offset: optInt({ min: 0, default: 0 }).describe("Skip this many matching models (use next_offset to paginate)."),
};

/** JSON schema of one explicit route, shared by `routes` (per role) and `candidate_routes` (per tournament candidate). */
const ROUTE_JSON_SCHEMA = {
  type: "object",
  properties: { model: { type: "string" }, harness: { type: "string" }, effort: { type: "string" } },
  required: ["model"],
} as const;

const OVERRIDE_SHAPE = { harness: optStr(), model: optStr(), effort: optStr() };
const OVERRIDE_KEYS = Object.keys(OVERRIDE_SHAPE);

const ARTIFACT_INPUT_SHAPE = { from: optStr({ blank: "keep" }), part: looseEnum(ARTIFACT_INPUT_PARTS) };
const ARTIFACT_INPUT_KEYS = Object.keys(ARTIFACT_INPUT_SHAPE);
const TOURNAMENT_SHAPE = {
  candidates: optInt().describe(`Number of competing write attempts, ${MIN_CANDIDATES}..${MAX_CANDIDATES}.`),
  diversity: looseEnum(TOURNAMENT_DIVERSITIES),
  judge_permutations: optInt().describe("One or two blind judges."),
  // Strict, never coerced: `optStrList` would drop a null element and split a string on commas, silently shifting every later angle
  // onto the wrong candidate. The raw value reaches `tournamentOptions`, which refuses anything but an array of non-blank strings.
  angles: z.unknown().optional().meta({ type: "array", items: { type: "string" } })
    .describe("Distinct starting approach angle per tournament candidate (JSON array of non-blank strings, length must equal candidates, each <= 300 chars); never shown to the blind judge."),
  // Strict, never coerced, for the same reason as `angles`: the list is positional (`candidate_routes[i]` runs candidate i + 1).
  candidate_routes: z.unknown().optional().meta({ type: "array", items: ROUTE_JSON_SCHEMA })
    .describe("Tournament only: one explicit route { model, harness?, effort? } per candidate (JSON array, length must equal candidates); " +
      "the routes must honour diversity, and the subtask must not also name a harness or model."),
};

const READ_SCOPE_ALIASES = { workspace: "cwd_only", host: "host_readable", external: "host_readable" } as const;
const SHELL_ALIASES = {
  required: "readonly", sandboxed: "readonly", readonly_sandboxed: "readonly", true: "readonly", false: "none",
} as const;
/** `shell: true` / `false` arrive as real booleans from some hosts; they mean the same as "readonly" / "none". */
const booleanShell = (value: unknown): unknown => (value === true ? "readonly" : value === false ? "none" : value);
const REQUIRES_SHAPE = {
  read_scope: looseEnum(["cwd_only", "host_readable"], READ_SCOPE_ALIASES),
  external_read_paths: optStrList().describe("Absolute host paths outside cwd the readonly worker must read; routes to an OS-sandboxed harness such as codex or dsh."),
  shell: z.preprocess(booleanShell, looseEnum(["none", "readonly"], SHELL_ALIASES)).describe("\"readonly\" routes to a harness with an OS-sandboxed readonly shell (codex, dsh)."),
};
const REQUIRES_KEYS = Object.keys(REQUIRES_SHAPE);
const REQUIRES_FIELD = optObj(z.looseObject(REQUIRES_SHAPE)).describe(
  "Readonly access the worker needs, validated against each harness's execution envelope: { read_scope?, external_read_paths?, shell? }. Refused on write mode.");

/** The declared keys of a lenient `requires` object, or undefined when it asks for nothing. */
function toRequires(raw: z.infer<typeof REQUIRES_FIELD>): SubtaskRequirements | undefined {
  if (raw === undefined) return undefined;
  const { read_scope, external_read_paths, shell } = raw;
  const requires: SubtaskRequirements = {
    ...(read_scope === undefined ? {} : { read_scope }),
    ...(external_read_paths === undefined || external_read_paths.length === 0 ? {} : { external_read_paths }),
    ...(shell === undefined ? {} : { shell }),
  };
  return Object.keys(requires).length > 0 ? requires : undefined;
}

const NATIVE_SUBAGENT_OVERRIDES = ["off", "cli_limit"] as const;

const SUBTASK_SHAPE = {
  id: optStr({ blank: "keep" }).describe("Unique subtask ID."),
  title: optStr().describe("Subtask title in English for model-to-model orchestration. Defaults to id."),
  task_type: optStr({ blank: "keep" }).describe("Role, for example review, architecture, implementation."),
  mode: looseEnum(MODES, MODE_ALIASES),
  isolation: looseEnum(ISOLATIONS, ISOLATION_ALIASES),
  // The 1..8 range is enforced in toPlanSubtasks so an out-of-range count gets a precise INVALID_INPUT, not a generic schema error.
  shards: optInt().describe(`Split into N independent shards, 1..${MAX_SHARDS} (ids <id>#1..<id>#N). Write shards always run in worktrees.`),
  harness: optStr().describe("Run this subtask on this harness. An explicit choice routing never replaces; with model, the model must belong to it."),
  model: optStr().describe("Run this subtask on this model (ID or alias). An explicit choice routing never replaces."),
  effort: optStr().describe("Pin this subtask's effort; alone it keeps the routed model. A model that does not support it is refused with MODEL_UNSUPPORTED."),
  override: optObj(z.looseObject(OVERRIDE_SHAPE)).describe("Backwards-compatible spelling of harness / model / effort; a field given in both places must name the same value."),
  // Strict, never coerced ("true" or 1 would silently make a gating subtask non-gating): see `toPlanSubtasks`.
  optional: z.unknown().optional().meta({ type: "boolean" })
    .describe("JSON true or false only. True marks an independent readonly leaf nothing else needs: its failure never gates integration. " +
      "Refused on write subtasks, judges, verdict gates, tournaments, generated workflow stages and any subtask another one references."),
  depends_on: optStrList(),
  scope: optStrList(),
  acceptance: optStrList(),
  output: looseEnum(CONTRACT_KINDS),
  inputs: optObjList(z.looseObject(ARTIFACT_INPUT_SHAPE)),
  cwd_from: optStr(),
  prompt: optStr().describe("Stored English prompt for single runs, batch launch, or auto-advance."),
  requires: REQUIRES_FIELD,
  complexity: looseEnum(COMPLEXITY_LEVELS)
    .describe('How hard the subtask is (default "standard"). "fast"/"deep" step the routed effort down/up one level; review, security and judge roles ignore it.'),
  // F9: strict, never coerced ("true", 1 or null would silently switch effort right-sizing): the raw value reaches
  // `toPlanSubtasks`, which refuses anything but a JSON boolean with INVALID_INPUT; tools/list still advertises a boolean.
  delta_review: z.unknown().optional().meta({ type: "boolean" })
    .describe('Round >= 2 delta re-review (JSON true or false only): a readonly subtask without override.effort runs high/xhigh at "medium" on the same model.'),
  native_subagents: looseEnum(NATIVE_SUBAGENT_OVERRIDES)
    .describe('Per-subtask override of defaults.native_subagents. It can only tighten: "off" keeps the CLI from spawning native subagents for this subtask; "cli_limit" keeps the configured policy.'),
  ...TOURNAMENT_SHAPE,
};

/** Loose so a misplaced key (for example `read_dirs` instead of `requires.external_read_paths`) is reported in `ignored_arguments`, not dropped silently. */
const SUBTASK_INPUT = z.looseObject(SUBTASK_SHAPE);
const SUBTASK_KEYS = Object.keys(SUBTASK_SHAPE);
/** Misplaced or invented keys that name the `requires` object; reported as hints wherever `requires` is accepted. */
const REQUIRES_KEY_HINTS = { readonly_requirements: "requires", read_dirs: "requires.external_read_paths" } as const;
const SUBTASK_KEY_HINTS = REQUIRES_KEY_HINTS;

const DELIVERABLE_SHAPE = {
  id: optStr({ blank: "keep" }).describe("Safe ID (letters, digits, _ and -, at most 32); prefixes the deliverable's node IDs."),
  title: optStr({ blank: "keep" }),
  prompt: optStr().describe("Deliverable-specific English request, combined with author_prompt."),
  scope: optStrList(),
  acceptance: optStrList(),
};
const DELIVERABLE_KEYS = Object.keys(DELIVERABLE_SHAPE);
const LAYOUT_ALIASES = { separate: "per_deliverable", per_item: "per_deliverable", combined: "unified", single: "unified" } as const;

const WORKFLOW_SHAPE = {
  kind: looseEnum(WORKFLOW_KINDS),
  subject: optStr().describe("Short title for the generated subtasks."),
  scope: optStrList(),
  acceptance: optStrList(),
  ...TOURNAMENT_SHAPE,
  explorers: optInt(),
  author_task_type: optStr(),
  author_prompt: optStr().describe("Stored English prompt for entry subtasks."),
  requires: REQUIRES_FIELD.describe("Readonly access for the generated advisor/explorer/researcher nodes (design_consult, ultraplan, research_review); never applied to writers or judges."),
  deliverables: optObjList(z.looseObject(DELIVERABLE_SHAPE)).describe(
    `${MIN_DELIVERABLES}..${MAX_DELIVERABLES} peer items { id, title, prompt?, scope?, acceptance? } sharing one role routing (no per-item model); not for tournament.`),
  layout: looseEnum(WORKFLOW_LAYOUTS, LAYOUT_ALIASES).describe('With deliverables: "per_deliverable" (default, namespaced <id>.<stage> pipelines) or "unified" (one pipeline for all).'),
  coherence: optBool().describe("With deliverables: cross-vendor coherence review of all deliverables after the pipeline(s) (default true for per_deliverable, false for unified)."),
  visual_review: optBool().describe("two_stage_review / spec_driven: add a readonly ui_review stage (default on for ui, ui_design, frontend authors)."),
  explorer_roles: optStrList().describe("ultraplan: 2..3 readonly explorer roles replacing research/architecture/codebase_qa."),
  review_mode: looseEnum(REVIEW_MODES).describe('two_stage_review / spec_driven: "sequential" (default), "parallel" (spec and code review on the same artifact at once) or "unified" (one combined reviewer, fast tier only).'),
  tier: looseEnum(WORKFLOW_TIERS).describe("two_stage_review / spec_driven: review ceremony (fast | standard | high_stakes). The server refuses a tier below the floor it computes from scope, subject and author role."),
};
const WORKFLOW_KEYS = Object.keys(WORKFLOW_SHAPE);
const WORKFLOW_KEY_HINTS = REQUIRES_KEY_HINTS;

const PLAN_BUDGET_SHAPE = {
  max_jobs: optInt(),
  max_wall_clock_sec: optInt(),
  max_output_tokens: optInt(),
  max_cost_usd: optNum(),
  wind_down_ratio: optNum(),
};

const PLAN_PREVIEW_SHAPE = {
  exclude_harnesses: optStrList().describe("Skip these harnesses when selecting models (e.g. after quota/auth failure)."),
  exclude_models: optStrList().describe("Skip these models when selecting models."),
  locale: looseEnum(["en", "ru"], { english: "en", russian: "ru" }).describe("Output language for plan table and warnings (default: en)."),
  host_vendor: optStr().describe('Vendor family of the host agent (e.g. "anthropic", "openai", "google", "deepseek", "zai"); used to warn when advisors share it. Suggested replacements always meet the role\'s quality floor.'),
  intent: looseEnum(["general", "design_consult"], { design: "design_consult", consult: "design_consult", consultation: "design_consult" })
    .describe('"design_consult" warns when any advisor matches host_vendor or advisors collapse to one vendor; a partial overlap with no ' +
      'ready floor-meeting third vendor is only noted (the stronger route is kept). Omitted: a readonly architecture + second_opinion pair counts as a consultation; "general" never does.'),
  subtasks: optObjList(SUBTASK_INPUT).describe("At least one { id, task_type, title? } unless workflow is supplied; extra subtasks can depend on workflow nodes."),
  workflow: optObj(z.looseObject(WORKFLOW_SHAPE)),
  budget: optObj(z.looseObject(PLAN_BUDGET_SHAPE)).describe(
    "Optional per-plan caps { max_jobs, max_wall_clock_sec, max_output_tokens, max_cost_usd, wind_down_ratio }; tighten-only against the operator's " +
    "defaults.*_per_plan caps. At wind_down_ratio (default 0.9) launch: ready and auto_advance stop starting NEW unstarted nodes; at 100% the plan " +
    "refuses further work with BUDGET_EXHAUSTED. max_cost_usd is best-effort CLI-reported cost, always reported with cost_coverage."),
  kill_after_consecutive_failures: optInt().describe(
    "Optional circuit breaker: halt the plan (PLAN_HALTED) after this many consecutive non-throttle job failures; tighten-only against defaults.max_consecutive_plan_failures."),
  auto_advance: optBool(),
  // Strict like `candidate_routes`: the planner refuses anything but an object of routes, naming the offending key.
  routes: z.unknown().optional().meta({ type: "object", additionalProperties: ROUTE_JSON_SCHEMA })
    .describe("Plan-level routes by role: { <role>: { model, harness?, effort? } }. Every subtask of the role that names no harness or model " +
      "itself runs on this route instead of a pool pick. An unknown role or two keys for one role is INVALID_INPUT; an unknown model, or a " +
      "harness the model does not belong to, is MODEL_UNSUPPORTED."),
  preset: optStr().describe(
    "Retired: accepted and ignored. Routing reads routes, per-subtask harness/model/effort and the model pool only; the reply reports " +
    "deprecations: LEGACY_PRESET_ARGUMENT_IGNORED."),
  include_preset_roles: optBool().describe("Retired: accepted and ignored, like preset (reported under deprecations)."),
  cwd: optStr(),
  refresh_health: optBool(false),
  context_id: optStr({ blank: "keep" })
    .describe("Optional task-scoped context ID shared across plans within one user prompt to allow explicit continue_from_job_id handoffs."),
};

const RUN_KEY_HINTS = REQUIRES_KEY_HINTS;
/**
 * Plan-level planner diagnostics (peer routing, rows below their role's quality floor) that must survive every compact
 * preview step.
 */
const PEER_WARNING = /^peer_(?:route_skew|single_pass) — |^role_floor — /;

const RUN_SHAPE = {
  harness: optStr(),
  model: optStr().describe("Optional with plan_id and subtask_id; filled from the saved plan."),
  effort: optStr(),
  prompt: optStr({ blank: "keep" }).describe("Write in English. Omit for a stored prompt, a blind judge, a batch launch, or a continuation."),
  system_context: optStr().describe("Write in English for model-to-model orchestration; at most 32 KiB (UTF-8). Ignored for a blind judge."),
  cwd: optStr({ blank: "keep" }).describe("Working directory; filled from plan_id or continue_from_job_id when omitted."),
  mode: looseEnum(MODES, MODE_ALIASES).describe("Optional with plan_id and subtask_id; filled from the saved plan."),
  isolation: looseEnum(ISOLATIONS, ISOLATION_ALIASES),
  role: optStr(),
  base_ref: optStr(),
  plan_id: optStr(),
  subtask_id: optStr(),
  launch: looseEnum(["single", "ready"], { batch: "ready", wave: "ready", all_ready: "ready" }),
  output: looseEnum(CONTRACT_KINDS),
  scope: optStrList(),
  acceptance: optStrList(),
  cwd_from: optStr(),
  requires: REQUIRES_FIELD.describe("Readonly runs only. With plan_id and subtask_id the saved plan's requires apply and cannot be changed here."),
  continue_from_job_id: optStr()
    .describe("Opt-in: continue from a completed/failed/timed-out job in the same plan_id or context_id via a portable compact handoff."),
  fresh: optBool().describe("Discard saved progress of an earlier timed-out attempt of the same plan_id and subtask_id and start over."),
  reroute: optBool().describe("Move a failed saved subtask to another route. Needs plan_id, subtask_id and client_request_id; model, harness " +
    "and effort are optional (omit model to take the next eligible route). Allowed only after a failure that is safe_to_reroute, never " +
    "after a TIMEOUT; each subtask has defaults.max_node_reroutes reroutes, shared with auto_advance."),
  context_id: optStr({ blank: "keep" })
    .describe("Task-scoped context ID linking multi-plan continuations within a single user prompt."),
  client_request_id: optStr({ blank: "keep" }),
  inherit_mcp: optBool().describe("Can only tighten the configured policy: false switches MCP off; true needs inherit_mcp enabled in config."),
  mcp_allowlist: optStrList()
    .describe("Write runs only: load just these configured MCP servers (a subset of the configured mcp_allowlist); [] loads none."),
  async: optBool().describe("Return immediately with { job_id, status: \"running\" } without blocking the MCP call (recommended for real " +
    "subtasks; pair with agrmcp wait or orch_status). Omitting async caps the synchronous MCP wait below the host timeout so long jobs " +
    "keep running instead of being cancelled."),
  wait: optBool().describe("Inverted alias of async: wait: false is equivalent to async: true (returns immediately without blocking)."),
  wait_ms: optInt({ min: 0, clampMax: MAX_WAIT_MS }),
  timeout_sec: optNum({ positive: true })
    .describe("Soft time budget in seconds. Omit it: the server picks one by effort and automatically extends a streaming job that keeps " +
      "making progress (up to the configured maximum), while a stalled job is stopped early as idle. " +
      "After a TIMEOUT with timeout_kind \"soft\" you may retry the SAME harness/model with a larger value."),
  strict_timeout: optBool()
    .describe("Only when an exact wall-clock limit is truly required: disables automatic extension and idle detection so timeout_sec is a hard stop."),
  label: optStr().describe("Write in English for model-to-model orchestration."),
};

const STATUS_SHAPE = {
  job_ids: optStrList(),
  job_id: optStrList().describe("Alias of job_ids: one job ID or a list."),
  plan_id: optStr(),
  since_version: optInt({ min: 0 }),
  wait_ms: optInt({ min: 0 }).describe(`Hold up to this many ms (values above ${MAX_WAIT_MS} are lowered to ${MAX_WAIT_MS}).`),
  until: looseEnum(UNTIL_VALUES, UNTIL_ALIASES, "any_change")
    .describe('"quorum" (readonly jobs only; write jobs are refused): wake once min_completed jobs completed AND they cover the required ' +
      "independent vendor families (or two distinct known ones), then give still-running jobs straggler_grace_sec to finish. " +
      "Stragglers are flagged straggler:true and are never cancelled; failures alone never satisfy a quorum."),
  min_completed: optInt({ min: 1 }).describe("until=quorum: completed jobs needed (default 2)."),
  straggler_grace_sec: optInt({ min: 0 }).describe("until=quorum: seconds to keep holding after the quorum is met (default 180)."),
  required_vendors: optStrList().describe("until=quorum: vendor families the completed jobs must cover (the host's own family is ignored)."),
  host_vendor: optStr().describe("until=quorum: vendor family of the host agent; it never counts as independent coverage."),
  cursor: optStr({ blank: "keep" }).describe("Opaque cursor returned by the previous orch_status call."),
};

const LOGS_SHAPE = {
  job_id: optStr(),
  part: looseEnum(LOG_PARTS, LOG_PART_ALIASES, "summary"),
  offset_bytes: optInt({ min: 0 }),
  limit_bytes: optInt({ min: 0 }),
};

const CANCEL_SHAPE = {
  job_id: optStr(),
  plan_id: optStr(),
  subtask_id: optStr().describe("skip: true only: the saved subtask to skip."),
  skip: optBool().describe("With plan_id, subtask_id and reason: durably skip an idle optional readonly leaf subtask. It becomes terminal " +
    "(status skipped), is never launched again and never counts as completed or approved. Nothing is cancelled."),
  reason: optStr({ blank: "keep" }).describe("skip: true only: why the subtask is skipped (1 to 512 UTF-8 bytes; secrets are redacted)."),
  cleanup_worktree: optBool(false),
  force_cleanup: optBool(false),
};
const INTEGRATE_SHAPE = {
  action: looseEnum(["check", "stage", "apply", "discard", "record_verification"], {
    verify: "check", preview: "check", merge: "stage", clean: "discard", cleanup: "discard",
  }).describe("Required integration action."),
  plan_id: optStr(),
  job_ids: optStrList(),
  job_id: optStrList().describe("Alias of job_ids: one job ID or a list."),
  integration_id: optStr(),
  target_cwd: optStr(),
  cleanup: optBool(false),
  status: looseEnum(["passed", "failed", "blocked", "unverified"]).describe("record_verification: outcome of the check you ran."),
  check_id: optStr().describe("record_verification: short name of the check (at most 128 chars), for example npm-test."),
  exit_code: optInt({ min: 0 }).describe("record_verification: exit code of the check command."),
  summary: optStr().describe("record_verification: short summary of the result (redacted, at most 1024 bytes)."),
  candidate_sha: optStr().describe("record_verification: the commit the check ran against; refused when it is not the current staged or captured commit."),
  source_job_id: optStr().describe("record_verification: finished testing/readonly job that ran the check in this exact checkout; the server verifies it and records source delegated_sandbox. Omit when you ran the check yourself (source host)."),
};

const CATALOG_INPUT = z.looseObject(CATALOG_SHAPE);
const PLAN_PREVIEW_INPUT = z.looseObject(PLAN_PREVIEW_SHAPE);
const RUN_INPUT = z.looseObject(RUN_SHAPE);
const STATUS_INPUT = z.looseObject(STATUS_SHAPE);
const LOGS_INPUT = z.looseObject(LOGS_SHAPE);
const CANCEL_INPUT = z.looseObject(CANCEL_SHAPE);
const INTEGRATE_INPUT = z.looseObject(INTEGRATE_SHAPE);
const CATALOG_KEYS = Object.keys(CATALOG_SHAPE);
const PLAN_PREVIEW_KEYS = Object.keys(PLAN_PREVIEW_SHAPE);
const RUN_KEYS = Object.keys(RUN_SHAPE);
const STATUS_KEYS = Object.keys(STATUS_SHAPE);
const LOGS_KEYS = Object.keys(LOGS_SHAPE);
const CANCEL_KEYS = Object.keys(CANCEL_SHAPE);
const INTEGRATE_KEYS = Object.keys(INTEGRATE_SHAPE);

function json(value: unknown): string {
  const redact = createSecretRedactor();
  return JSON.stringify(value, (key, field: unknown) => {
    if (/^authorization$/i.test(key) && field != null) return "[REDACTED]";
    if (typeof field === "string") return redact(field);
    if (!field || typeof field !== "object" || Array.isArray(field)) return field;
    return Object.fromEntries(Object.entries(field).map(([name, entry]) => [redact(name), entry]));
  });
}

function textResult(text: string, isError: boolean): CallToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

function asStructuredError(cause: unknown): StructuredError {
  if (cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" &&
      "message" in cause && typeof cause.message === "string" &&
      "retryable" in cause && typeof cause.retryable === "boolean") {
    return cause as StructuredError;
  }
  return {
    code: "INTERNAL_ERROR",
    message: cause instanceof Error ? cause.message : String(cause),
    retryable: false,
  };
}

/** The decisive hard-stop fields of an unlaunchable plan; the last payload that must survive any byte budget. */
function exhaustedPlanCore(retryable: boolean, message: string) {
  return {
    plan_id: null,
    launchable: false,
    delegation_status: "exhausted" as const,
    blocked_reason: "DELEGATION_UNAVAILABLE" as const,
    error: {
      code: "DELEGATION_UNAVAILABLE" as const, message, retryable, failure_scope: "harness" as const,
      safe_to_reroute: false, delegation_state: "exhausted" as const,
    } satisfies StructuredError,
  };
}

/** Smallest payload that still tells the host to stop: delegation is exhausted, plus the error code and retry flag. */
function exhaustionStub(code: ErrorCode, retryable: boolean) {
  return { delegation: { state: "exhausted" as const }, error: { code, delegation_state: "exhausted" as const, retryable } };
}

/** The decisive error of a job or run only when its reply carries an exhausted `delegation`; undefined otherwise. */
function exhaustionStubFor(extra: object, error: Pick<StructuredError, "code" | "retryable"> | undefined) {
  const delegation = "delegation" in extra ? extra.delegation : undefined;
  const exhausted = Boolean(delegation && typeof delegation === "object" && "state" in delegation && delegation.state === "exhausted");
  return exhausted && error ? exhaustionStub(error.code, error.retryable) : undefined;
}

class ResponseBudget {
  private readonly maxBytes: number;

  constructor(configuredBytes = DEFAULT_OUTPUT_BYTES) {
    // Reserve room for a valid error, or for the delegation hard stop, even when a config sets an unusably small limit.
    this.maxBytes = Math.max(
      Buffer.byteLength(json({ error: OVERSIZED_ERROR })),
      // The non-retryable form is the longer one ("false" vs "true") and is the last step of every exhausted payload.
      Buffer.byteLength(json(exhaustedPlanCore(false, EXHAUSTED_SHORT_MESSAGE))),
      // Longest error code, non-retryable: the last step of an exhausted job or run reply.
      Buffer.byteLength(json(exhaustionStub("SANDBOX_POLICY_VIOLATION", false))),
      // The minimal typed REVIEW_EXHAUSTED always fits, so an exhausted review never becomes a generic error.
      Buffer.byteLength(json(LONGEST_REVIEW_EXHAUSTED_STUB)),
      Math.min(Math.floor(configuredBytes), MAX_OUTPUT_BYTES),
    );
  }

  /** Returns the first payload that fits, so a decisive payload can degrade stepwise instead of becoming a generic error. */
  firstFitting(payloads: unknown[], isError = false): CallToolResult {
    for (const payload of payloads) {
      const text = json(payload);
      if (this.fits(text)) return textResult(text, isError);
    }
    return textResult(json({ error: OVERSIZED_ERROR }), true);
  }

  /**
   * M32: the first REVIEW_EXHAUSTED payload that fits the caller's budget; when none does, `floor` (the canonical pointer with its
   * whole `full_packet_path`) within the reserved `REVIEW_EXHAUSTED_FLOOR_BYTES`, so a tiny budget never drops the pointer.
   */
  firstFittingOrFloor(payloads: unknown[], floor: unknown, isError = false): CallToolResult {
    for (const payload of payloads) {
      const text = json(payload);
      if (this.fits(text)) return textResult(text, isError);
    }
    const text = json(floor);
    if (Buffer.byteLength(text) <= Math.max(this.maxBytes, REVIEW_EXHAUSTED_FLOOR_BYTES)) return textResult(text, isError);
    return textResult(json({ error: OVERSIZED_ERROR }), true);
  }

  fits(text: string): boolean {
    return Buffer.byteLength(text) <= this.maxBytes;
  }

  result(value: unknown, isError = false): CallToolResult {
    const text = json(value);
    if (this.fits(text)) return textResult(text, isError);
    return textResult(json({ error: OVERSIZED_ERROR }), true);
  }

  /** How many leading items fit in one response built by `payload` (binary search). */
  pageSize<T>(items: T[], payload: (page: T[]) => unknown): number {
    if (this.fits(json(payload(items)))) return items.length;
    let low = 0;
    let high = Math.max(0, items.length - 1);
    while (low < high) {
      const count = Math.ceil((low + high) / 2);
      if (this.fits(json(payload(items.slice(0, count))))) low = count;
      else high = count - 1;
    }
    return low;
  }

  list<T>(items: T[], payload: (page: T[]) => unknown): CallToolResult {
    const full = json(payload(items));
    if (this.fits(full)) return textResult(full, false);
    return this.result(payload(items.slice(0, this.pageSize(items, payload))));
  }

  /** `extra` carries small top-level fields (such as `delegation`) that must survive every compaction step. */
  job(record: JobRecord, isError = false, extra: object = {}): CallToolResult {
    // The session key is derived from a filesystem path; only its short `session_id` label is for callers.
    const { session_key: _internalSessionKey, ...job } = record;
    const full = json({ ...job, ...extra });
    if (this.fits(full)) return textResult(full, isError);

    const exhaustedPacket = job.result?.review_exhausted;
    // A compacted packet or pointer stands in for the full packet in this reply only (never stored), hence the cast.
    const compactResult = (review_exhausted?: object): JobRecord["result"] => job.result && {
      ...job.result, summary: "", truncated: true, ...(review_exhausted !== undefined ? { review_exhausted: review_exhausted as ReviewExhaustedDetails } : {}),
    };
    let compact: JobRecord & object = {
      ...job,
      worktree: worktreeSummary(job.worktree),
      warnings: [],
      error: errorSummary(job.error),
      result: compactResult(),
    };
    // M32: a result that exhausted its lineage keeps its packet, then its compact form, then the canonical pointer.
    if (exhaustedPacket !== undefined && !this.fits(json({ ...compact, ...extra }))) {
      for (const packet of [compactResultPacket(exhaustedPacket), reviewExhaustedPointer(exhaustedPacket)]) {
        compact = { ...compact, result: compactResult(packet) };
        if (this.fits(json({ ...compact, ...extra }))) break;
      }
    }
    if (!this.fits(json({ ...compact, ...extra }))) {
      // Keep the identifiers needed to retrieve the full result even with a very small budget.
      const base = { job_id: job.job_id, version: job.version, status: job.status, log_path: job.log_path, truncated: true };
      const error = compact.error;
      const core = errorCore(job.error);
      const stub = exhaustionStubFor(extra, job.error);
      const exhaustedReview = job.error?.code === "REVIEW_EXHAUSTED" ? job.error : undefined;
      // M32: the pointer always carries its whole full_packet_path; it is never traded for a smaller budget.
      const pointer = exhaustedPacket === undefined ? {} : { result: { review_exhausted: reviewExhaustedPointer(exhaustedPacket) } };
      const payloads = [
        { ...extra, ...base, worktree: compact.worktree, error, ...pointer },
        { ...extra, ...base, worktree: compact.worktree, error: core, ...pointer },
        { ...slimExtra(extra), ...base, error: core, ...pointer },
        { ...base, error: core, ...pointer },
        // A result's REVIEW_EXHAUSTED pointer always survives: with the job's identifiers, then alone (within the floor).
        ...(exhaustedPacket !== undefined ? [
          { ...(stub ?? {}), job_id: job.job_id, status: job.status, truncated: true, ...pointer },
          { ...(stub ?? {}), ...pointer },
        ] : []),
        ...(stub && exhaustedPacket === undefined ? [stub] : []),
        // A typed REVIEW_EXHAUSTED always survives: the job's identifiers with the stub, then the stub alone (within the floor).
        ...(exhaustedReview && exhaustedPacket === undefined ? [
          { job_id: job.job_id, status: job.status, truncated: true, ...reviewExhaustedStub(exhaustedReview, true) },
        ] : []),
      ];
      if (exhaustedPacket !== undefined) return this.firstFittingOrFloor(payloads, { ...(stub ?? {}), ...pointer }, isError);
      if (exhaustedReview) return this.firstFittingOrFloor(payloads, reviewExhaustedStub(exhaustedReview, true), isError);
      return this.firstFitting(payloads, isError);
    }
    if (compact.result && job.result) {
      const points = [...redactSecrets(job.result.summary)];
      let low = 0;
      let high = points.length;
      while (low < high) {
        const count = Math.ceil((low + high) / 2);
        compact.result.summary = points.slice(0, count).join("");
        if (this.fits(json({ ...compact, ...extra }))) low = count;
        else high = count - 1;
      }
      compact.result.summary = points.slice(0, low).join("");
    }
    return this.result({ ...compact, ...extra }, isError);
  }
}

async function probeHarnesses(
  config: ConfigSnapshot, registry: AdapterRegistryLike, refresh?: boolean, onlyHarness?: string,
): Promise<Record<string, HarnessHealth>> {
  const entries = Object.entries(config.harnesses).filter(([id]) => onlyHarness === undefined || id === onlyHarness);
  return Object.fromEntries(await Promise.all(entries.map(async ([id, harness]) => {
    const health: HarnessHealth = harness.enabled
      ? await registry.probeHarness(id, harness, { refresh })
      : {
        harness: id,
        driver: harness.driver,
        enabled: false,
        installed: false,
        auth_status: "unknown",
        security_guarantees: registry.get(harness.driver).securityGuarantees,
        execution_envelopes: resolveHarnessEnvelopes(registry.get(harness.driver).executionEnvelopes, harness.driver, harness),
        ecosystem_envelopes: harnessEcosystemEnvelopes(registry.get(harness.driver), harness),
        contract: DRIVER_METADATA[harness.driver].contract,
        checked_at: new Date().toISOString(),
        note: "Harness is disabled.",
      };
    return [id, health];
  })));
}

/**
 * The ecosystem envelopes of a catalog row, resolved from the adapter's own declaration for the configured harness (a
 * custom wrapper is reported unknown), never taken from a probe result as is; the probe's copy is a last resort.
 */
function rowEcosystemEnvelopes(
  entry: HarnessHealth, config: ConfigSnapshot, registry: AdapterRegistryLike,
): Record<RunMode, EcosystemEnvelope> | undefined {
  const harness = Object.hasOwn(config.harnesses, entry.harness) ? config.harnesses[entry.harness] : undefined;
  try {
    return harness ? harnessEcosystemEnvelopes(registry.get(entry.driver), harness) : entry.ecosystem_envelopes;
  } catch {
    return entry.ecosystem_envelopes;
  }
}

function isReady(health: HarnessHealth | undefined): boolean {
  return Boolean(health?.enabled && health.installed && health.auth_status !== "unauthenticated");
}

/** Full health for usable harnesses; a short stub for disabled or missing ones keeps the catalog within budget. */
type CompactHarnessHealth = Pick<HarnessHealth, "harness" | "driver" | "enabled" | "installed" | "auth_status" | "contract" | "runtime_warning">;

/** How much a brief catalog row carries; each tier is tried in order until a page with one model card fits. */
type BriefTier = "standard" | "minimal" | "lean" | "slim" | "bare";
const BRIEF_TIERS: readonly BriefTier[] = ["standard", "minimal", "lean", "slim", "bare"];

/**
 * Brief catalog row. The brief view is capped at BRIEF_CATALOG_BYTES for all 17 built-in harnesses at once, so a row keeps
 * only what routing needs: identity, readiness, the compact ecosystem code (`eco`, see `ECO_LEGEND`) and, for a harness
 * that can serve a job, what a readonly worker of it can read and run (`readonly_envelope`, resolved for the configured
 * binary so a custom wrapper never advertises the stock one). Probe diagnostics (`binary_path`, `version`, `checked_at`,
 * `note`) and the per-mode envelope tables stay in `detail: "full"` and `agrmcp doctor`. The `minimal` tier drops the
 * static guarantee and isolation facts, clips the cooldown note, and states only what is not the default: a harness that is
 * ready (enabled, installed, not unauthenticated) leaves out `enabled` and `installed`, and one whose driver is its own id leaves
 * out `driver`. The `lean` tier cuts the note to a stub, the `slim`
 * tier keeps lean rows but sheds the page's optional metadata (config paths, hint, long config warnings), and only the
 * `bare` tier drops the `eco` code too; they are used only when the richer rows of a very large catalog leave no room for
 * even one model card.
 */
function briefHarness(
  entry: HarnessHealth, harness: HarnessConfig | undefined, tier: BriefTier = "standard",
  ecosystem?: Record<RunMode, EcosystemEnvelope>,
) {
  const { harness: id, driver, enabled, installed, auth_status, security_guarantees, contract, mcp_isolation, version_supported, runtime_warning } = entry;
  // Disabled or missing harnesses cannot serve a job, and extra rows for them would not fit the brief byte budget.
  const envelope = entry.execution_envelopes && enabled && installed
    ? resolveExecutionEnvelope(driver, "readonly", { health: entry, ...(harness ? { harness } : {}) }) : undefined;
  const impliedDefaults = tier !== "standard";
  const ready = isReady(entry);
  return {
    harness: id,
    ...(impliedDefaults && driver === id ? {} : { driver }),
    ...(impliedDefaults && ready ? {} : { enabled, installed }),
    auth_status,
    ...(tier === "standard" ? { security_guarantees } : {}),
    contract,
    ...(tier === "standard" ? { mcp_isolation } : {}),
    ...(version_supported === false ? { version_supported } : {}),
    ...(runtime_warning ? clipRowText({ runtime_warning }, tier === "standard" ? Number.POSITIVE_INFINITY
      : tier === "minimal" ? TRIMMED_RUNTIME_WARNING_BYTES : LEAN_RUNTIME_WARNING_BYTES) : {}),
    ...(envelope ? { readonly_envelope: { read_scope: envelope.read_scope, shell: envelope.shell } } : {}),
    ...(ecosystem && tier !== "bare" ? { eco: compactEcosystemCode(ecosystem) } : {}),
  };
}

/** Effective parallel limits per harness, from the CLIs' own configs (read-only) plus the catalog defaults. */
async function resolveConcurrencyByHarness(
  config: ConfigSnapshot, harnessIds: readonly string[], options: { refresh?: boolean; cwd?: string },
): Promise<Record<string, HarnessConcurrencyInfo>> {
  const harnesses = Object.fromEntries(harnessIds.flatMap((id) => Object.hasOwn(config.harnesses, id) ? [[id, config.harnesses[id]]] : []));
  const limits = await discoverAllCliLimits({ harnesses }, options);
  return Object.fromEntries(Object.entries(limits).map(([id, cliLimits]) => [id,
    resolveHarnessConcurrency({ harnessId: id, harness: harnesses[id], defaults: config.defaults, cliLimits })]));
}

/**
 * Full catalog rows. A usable harness carries its probed health with the per-mode envelope tables (execution and
 * ecosystem) resolved for its configured binary (a custom wrapper is reported unknown, never as the stock envelope). A
 * disabled or missing one is a short stub that still carries its ecosystem table (static per driver); the single harness
 * the caller asked for by name also keeps its execution table.
 */
function catalogHarnesses(
  health: Record<string, HarnessHealth>, includeUnavailable: boolean, config: ConfigSnapshot, registry: AdapterRegistryLike,
  requestedHarness?: string, includeEcosystem = true,
): Array<HarnessHealth | CompactHarnessHealth> {
  return catalogHarnessRows(health, includeUnavailable, config, registry, requestedHarness, includeEcosystem);
}

function catalogHarnessRows(
  health: Record<string, HarnessHealth>, includeUnavailable: boolean, config: ConfigSnapshot, registry: AdapterRegistryLike,
  requestedHarness?: string, includeEcosystem = true,
): Array<HarnessHealth | CompactHarnessHealth> {
  type EnvelopeFields = Pick<HarnessHealth, "execution_envelopes" | "ecosystem_envelopes">;
  const withResolvedEnvelopes = <T extends HarnessHealth | CompactHarnessHealth>(entry: HarnessHealth, fullRow: T): T | (T & EnvelopeFields) => {
    const harness = Object.hasOwn(config.harnesses, entry.harness) ? config.harnesses[entry.harness] : undefined;
    const { ecosystem_envelopes: _probed, ...withoutEcosystem } = fullRow as T & EnvelopeFields;
    const row = withoutEcosystem as T;
    const ecosystem = rowEcosystemEnvelopes(entry, config, registry);
    const withEcosystem = ecosystem && includeEcosystem ? { ...row, ecosystem_envelopes: ecosystem } : row;
    if (!entry.execution_envelopes) return withEcosystem;
    const resolve = (mode: RunMode) => resolveExecutionEnvelope(entry.driver, mode, { health: entry, ...(harness ? { harness } : {}) });
    const readonly = resolve("readonly");
    const write = resolve("write");
    return readonly && write ? { ...withEcosystem, execution_envelopes: { readonly, write } } : withEcosystem;
  };
  return Object.values(health).flatMap((entry): Array<HarnessHealth | CompactHarnessHealth> => {
    if (!includeUnavailable && !isReady(entry)) return [];
    if (entry.enabled && entry.installed) return [withResolvedEnvelopes(entry, entry)];
    const { harness, driver, enabled, installed, auth_status, contract, runtime_warning } = entry;
    const stub: CompactHarnessHealth = { harness, driver, enabled, installed, auth_status, contract, runtime_warning };
    if (requestedHarness === entry.harness) return [withResolvedEnvelopes(entry, stub)];
    const ecosystem = includeEcosystem ? rowEcosystemEnvelopes(entry, config, registry) : undefined;
    return [ecosystem ? { ...stub, ecosystem_envelopes: ecosystem } : stub];
  });
}

/** The vendor the planner infers for a model, or undefined when its harness left the catalog (the driver is then unknown). */
function inferredModelVendor(model: ResolvedModel, config: ConfigSnapshot): string | undefined {
  const harness = Object.hasOwn(config.harnesses, model.harness) ? config.harnesses[model.harness] : undefined;
  return harness ? inferVendorFamily(model, harness.driver, harness.default_upstream_provider) : undefined;
}

/**
 * One catalog model card. Both views show the vendor the planner would infer (the full view keeps an explicit `vendor_family`),
 * and the brief view adds `avoid_roles` only when the model lists some, so cards without one keep their size.
 */
function catalogModelCard(id: string, model: ResolvedModel, config: ConfigSnapshot, harnessReady: boolean, brief: boolean) {
  const vendor = inferredModelVendor(model, config);
  if (brief) {
    const { harness, tier, cost_tier, default_effort, is_stale, avoid_roles } = model;
    return {
      id, harness, tier, cost_tier, default_effort, ...(vendor ? { vendor_family: vendor } : {}),
      ...(avoid_roles?.length ? { avoid_roles } : {}), ...(is_stale ? { is_stale } : {}), harness_ready: harnessReady,
    };
  }
  const { field_provenance, _base_hash, ...card } = model;
  return { id, ...card, ...(model.vendor_family === undefined && vendor ? { vendor_family: vendor } : {}), harness_ready: harnessReady };
}

/** One model of a catalog page: its id, resolved card and whether its harness can serve a job right now. */
interface CatalogEntry {
  id: string;
  model: ResolvedModel;
  harnessReady: boolean;
}

/** Column order of the brief pool table; the values of `h v t c d e s r f` are positions in the matching `dict` list. */
const POOL_COLUMNS = ["id", "h", "v", "t", "c", "d", "e", "fit", "avoid", "s", "ctx", "f"] as const;
const POOL_VERSION = 2;
/** The brief pool lists only the roles a model is a good (2) or strong (3) fit for. */
const MIN_BRIEF_FIT_SCORE = 2;
/** The brief pool states a context window in thousands of tokens (1M is 1000). */
const TOKENS_PER_CONTEXT_UNIT = 1_000;
const POOL_DICT_KEYS = ["h", "v", "t", "c", "e", "s", "r", "f"] as const;
type PoolDictKey = (typeof POOL_DICT_KEYS)[number];

/** Interns strings to their position in a list that grows in first-seen order. */
class StringInterner {
  readonly values: string[] = [];
  private readonly positions = new Map<string, number>();

  add(value: string): number {
    const known = this.positions.get(value);
    if (known !== undefined) return known;
    this.positions.set(value, this.values.length);
    this.values.push(value);
    return this.values.length - 1;
  }
}

/**
 * The brief catalog's model table: one array row per model with every repeated string (harness, vendor, tier, cost tier,
 * efforts, speed tier, roles, freshness) replaced by its position in `dict`, which lists only the values this page uses. `e` holds
 * the efforts a pick may use (never one the card marks `avoid`), `fit` the `[role, score]` pairs with score 2 or 3, `avoid` the
 * roles the card lists in `avoid_roles`, and `ctx` the context window in thousands of tokens.
 */
function briefPool(entries: readonly CatalogEntry[], config: ConfigSnapshot) {
  const dict = Object.fromEntries(POOL_DICT_KEYS.map((key) => [key, new StringInterner()])) as Record<PoolDictKey, StringInterner>;
  const roleOrder = new Map(Object.keys(ROLES).map((id, position) => [id, position]));
  const rows = entries.map(({ id, model }) => {
    const vendor = inferredModelVendor(model, config);
    const efforts = model.efforts.filter((effort) => model.effort_profile?.[effort]?.avoid !== true);
    const fit = Object.entries(model.role_fit ?? {})
      .filter(([role, score]) => score >= MIN_BRIEF_FIT_SCORE && roleOrder.has(role))
      .sort(([roleA, scoreA], [roleB, scoreB]) => scoreB - scoreA || (roleOrder.get(roleA) ?? 0) - (roleOrder.get(roleB) ?? 0))
      .map(([role, score]) => [dict.r.add(role), score]);
    const avoid = [...new Set((model.avoid_roles ?? []).map(resolveRoleId))].filter((role) => roleOrder.has(role)).map((role) => dict.r.add(role));
    return [
      id, dict.h.add(model.harness), vendor === undefined ? null : dict.v.add(vendor), dict.t.add(model.tier), dict.c.add(model.cost_tier),
      dict.e.add(model.default_effort), efforts.map((effort) => dict.e.add(effort)), fit, avoid,
      model.speed_tier === undefined ? null : dict.s.add(model.speed_tier),
      model.context_window === undefined ? null : Math.round(model.context_window / TOKENS_PER_CONTEXT_UNIT),
      dict.f.add(model.freshness),
    ];
  });
  const usedDict = Object.fromEntries(POOL_DICT_KEYS.flatMap((key) => dict[key].values.length > 0 ? [[key, dict[key].values]] : []));
  return { pool_version: POOL_VERSION, dict: usedDict, pool: { cols: POOL_COLUMNS, rows } };
}

/**
 * The canonical role ids named by the `roles` filter (aliases resolved, repeats dropped), or undefined without one. An unknown
 * role, too many roles, or `top` without `roles` is INVALID_INPUT, so a typo never silently widens the answer.
 */
function catalogRoles(roles: readonly string[] | undefined, top: number | undefined): string[] | undefined {
  if (roles === undefined || roles.length === 0) {
    if (top === undefined) return undefined;
    throw invalidInputError("top ranks models per role, so it needs roles.", ["roles"], { roles: ["review"], top: 3 });
  }
  if (roles.length > MAX_CATALOG_ROLES) throw invalidInputError(`Pass at most ${MAX_CATALOG_ROLES} roles.`);
  const unknown = roles.filter((role) => !Object.hasOwn(ROLES, resolveRoleId(role)));
  if (unknown.length > 0) {
    const shown = unknown.slice(0, MAX_INVALID_INPUT_ITEMS).map((role) => truncateUtf8(role, MAX_INVALID_INPUT_ITEM_CHARS).text);
    throw invalidInputError(`Unknown role(s): ${shown.join(", ")}. Valid roles: ${Object.keys(ROLES).join(", ")}.`, ["roles"]);
  }
  return [...new Set(roles.map(resolveRoleId))];
}

/** The canonical ids of the `models` filter in the order given (aliases resolved); an unknown model is INVALID_INPUT. */
function catalogModels(config: ConfigSnapshot, requested: readonly string[] | undefined): string[] | undefined {
  if (requested === undefined || requested.length === 0) return undefined;
  if (requested.length > MAX_CATALOG_MODELS) throw invalidInputError(`Pass at most ${MAX_CATALOG_MODELS} models.`);
  const ids = new Set<string>();
  const unknown: string[] = [];
  for (const name of requested) {
    try {
      const id = resolveModelAlias(name.trim(), config.aliases, config.models);
      if (Object.hasOwn(config.models, id)) ids.add(id);
      else unknown.push(name);
    } catch {
      unknown.push(name);
    }
  }
  if (unknown.length > 0) {
    const shown = unknown.slice(0, MAX_INVALID_INPUT_ITEMS).map((name) => truncateUtf8(name, MAX_INVALID_INPUT_ITEM_CHARS).text);
    throw invalidInputError(`Unknown model(s): ${shown.join(", ")}. Use ids or aliases from orch_catalog.`, ["models"]);
  }
  return [...ids];
}

/**
 * The order of a catalog page's models. By default the catalog's own order; named `models` keep the order they were asked in;
 * with `roles`, the union of each role's best models (at most `top` per role, all eligible ones without it) in ranked order, a
 * model listed once at its first appearance. `rankedIds` returns a role's eligible model ids, best first.
 */
function catalogEntryOrder(
  matched: readonly CatalogEntry[], roles: readonly string[] | undefined, modelIds: readonly string[] | undefined,
  top: number | undefined, rankedIds: (roleId: string) => string[],
): CatalogEntry[] {
  const byId = new Map(matched.map((entry) => [entry.id, entry]));
  if (roles === undefined) {
    return modelIds === undefined ? [...matched] : modelIds.flatMap((id) => byId.has(id) ? [byId.get(id) as CatalogEntry] : []);
  }
  const ordered = new Map<string, CatalogEntry>();
  for (const role of roles) {
    const candidates = rankedIds(role).flatMap((id) => byId.has(id) ? [byId.get(id) as CatalogEntry] : []);
    for (const entry of candidates.slice(0, top)) if (!ordered.has(entry.id)) ordered.set(entry.id, entry);
  }
  return [...ordered.values()];
}

function worktreeSummary(worktree?: JobRecord["worktree"]): JobRecord["worktree"] {
  if (!worktree) return undefined;
  const { path, branch, base_commit, dirty, relative_cwd, result_commit, artifact_digest, artifact_status,
    has_binary_files, untracked_files, integrated } = worktree;
  return { path, branch, base_commit, dirty, relative_cwd, result_commit, artifact_digest, artifact_status,
    has_binary_files, untracked_files, integrated };
}

/** Keeps what a caller needs to fix a malformed call (missing fields, a working example), bounded so it cannot flood a reply. */
function invalidInputDetails(error: StructuredError, maxExampleChars: number): { details: Record<string, unknown> } | undefined {
  if (error.code !== "INVALID_INPUT" || !error.details) return undefined;
  const { missing, example } = error.details;
  const missingNames = Array.isArray(missing)
    ? missing.filter((name): name is string => typeof name === "string").slice(0, MAX_INVALID_INPUT_ITEMS)
      .map((name) => truncateUtf8(name, MAX_INVALID_INPUT_ITEM_CHARS).text)
    : undefined;
  // The final reply serializer redacts secrets in every string, so only the size is bounded here.
  const keepExample = example !== undefined && (JSON.stringify(example)?.length ?? Infinity) <= maxExampleChars;
  const details = {
    ...(missingNames?.length ? { missing: missingNames } : {}),
    ...(keepExample ? { example } : {}),
  };
  return Object.keys(details).length > 0 ? { details } : undefined;
}

/** The ready-to-send resume call of a failed job with partial progress, dropped when it would be unreasonably large. */
function resumeHint(error: StructuredError): Pick<StructuredError, "resume"> {
  const { resume } = error;
  return resume && JSON.stringify(resume).length <= MAX_RESUME_CHARS ? { resume } : {};
}

function checkpointDetails(error: StructuredError) {
  const jobId = error.details?.partial_checkpoint_job_id;
  return typeof jobId === "string" ? { partial_checkpoint_job_id: jobId } : undefined;
}

function errorSummary(error?: StructuredError): StructuredError | undefined {
  if (!error) return undefined;
  const { code, message, retryable, failure_scope, safe_to_reroute, suggested_alternatives, delegation_state, retry_same_model,
    suggested_timeout_sec, has_partial_progress, timeout_kind, remediation } = error;
  const raw = error.raw_error && redactSecrets(error.raw_error);
  const stderr = error.stderr_tail && redactSecrets(error.stderr_tail);
  return {
    code, message: truncateUtf8(redactSecrets(message), 1500).text, retryable, failure_scope, safe_to_reroute,
    raw_error: raw && truncateUtf8(raw, 1500).text,
    stderr_tail: stderr?.trim() && stderr !== raw ? truncateUtf8(stderr, 1000).text : undefined,
    suggested_alternatives, delegation_state, retry_same_model, suggested_timeout_sec,
    ...(timeout_kind === undefined ? {} : { timeout_kind }),
    ...(remediation === undefined ? {} : { remediation }),
    ...(has_partial_progress === undefined ? {} : { has_partial_progress }),
    ...resumeHint(error),
    details: (error.code === "TIMEOUT" || error.code === "DEPENDENCY_PENDING" || error.code === "TARGET_DIRTY" || error.code === "INTEGRATION_CONFLICT" ||
      error.code === "CAPABILITY_MISMATCH" || error.code === "CONTENT_REFUSAL" || error.code === "REVIEW_EXHAUSTED")
      ? error.details
      : invalidInputDetails(error, MAX_INVALID_INPUT_EXAMPLE_CHARS)?.details ?? checkpointDetails(error),
  };
}

/** The decisive error fields only: what the host needs to choose between retry, reroute, and hard stop. */
function errorCore(error?: StructuredError): StructuredError | undefined {
  if (!error) return undefined;
  const { code, retryable, failure_scope, safe_to_reroute, delegation_state, retry_same_model, suggested_timeout_sec,
    has_partial_progress, timeout_kind, remediation } = error;
  return {
    code, message: truncateUtf8(redactSecrets(error.message), 200).text, retryable, failure_scope, safe_to_reroute,
    delegation_state, retry_same_model, suggested_timeout_sec,
    ...(timeout_kind === undefined ? {} : { timeout_kind }),
    ...(remediation === undefined ? {} : { remediation }),
    ...(has_partial_progress === undefined ? {} : { has_partial_progress }),
    ...resumeHint(error),
    details: reviewExhaustedCore(error) ?? invalidInputDetails(error, TIGHT_INVALID_INPUT_EXAMPLE_CHARS)?.details ?? checkpointDetails(error),
  };
}

/** The decisive part of a REVIEW_EXHAUSTED escalation packet, kept even under the tightest budget. */
function reviewExhaustedCore(error: StructuredError): Record<string, unknown> | undefined {
  if (error.code !== "REVIEW_EXHAUSTED" || !error.details) return undefined;
  const {
    lineage_id, reason, rounds_used, base_rounds, ceiling, artifact, open_blockers, open_blockers_total, ledger_path, full_packet_path,
  } = error.details as Record<string, unknown>;
  return {
    ...(typeof lineage_id === "string" ? { lineage_id: clipText(lineage_id, MAX_TIGHT_LINEAGE_ID_CHARS) } : {}),
    ...(typeof reason === "string" ? { reason: clipText(reason, MAX_TIGHT_REASON_CHARS) } : {}),
    ...(typeof rounds_used === "number" ? { rounds_used } : {}),
    ...(typeof base_rounds === "number" ? { base_rounds } : {}),
    ...(typeof ceiling === "number" ? { ceiling } : {}),
    ...(typeof artifact === "string" ? { artifact: clipText(artifact, MAX_TIGHT_TEXT_CHARS) } : {}),
    // A packet cut to its byte bound counts every open blocker it had, not only the ones it kept.
    ...(typeof open_blockers_total === "number" ? { open_blocker_count: open_blockers_total }
      : Array.isArray(open_blockers) ? { open_blocker_count: open_blockers.length } : {}),
    // A path is a pointer only when whole: a long one is dropped, never clipped, and the exact store file name stays.
    ...(typeof ledger_path === "string" && ledger_path.length <= MAX_TIGHT_PATH_CHARS ? { ledger_path } : {}),
    ...ledgerReference(error.details),
    ...fullPacketReference(full_packet_path),
    next_step: "ask_user",
    details_truncated: true,
  };
}

/** A pointer field is whole or absent, never clipped: a clipped ID or path points nowhere. */
function wholeText(value: unknown, maxChars: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxChars ? value : undefined;
}

/**
 * The job-directory copy of a complete packet (`review-exhausted.json`), only when its path is whole and within the tight bound
 * (`MAX_TIGHT_PATH_CHARS` characters, `MAX_TIGHT_PATH_JSON_BYTES` serialized): the REVIEW_EXHAUSTED floor reserves room for it.
 */
function fullPacketReference(path: unknown): { full_packet_path: string } | Record<string, never> {
  const whole = wholeText(path, MAX_TIGHT_PATH_CHARS);
  return whole === undefined || Buffer.byteLength(JSON.stringify(whole)) > MAX_TIGHT_PATH_JSON_BYTES ? {} : { full_packet_path: whole };
}

/**
 * M32: the canonical REVIEW_EXHAUSTED pointer every compaction keeps, for a thrown error's `details` and for a job result's
 * `review_exhausted` alike: `code`, `lineage_id`, `reason`, the exact store file name (`ledger_file`) with its fixed location
 * (`retrieval`), `full_packet_path` when the complete packet was offloaded to the job directory, and `next_step`. Every pointer
 * path is whole or absent, never clipped; a real lineage ID (28 chars) and reason (at most 19) are always whole too, and only a
 * malformed over-long one is shortened so it still identifies the lineage. Without `full_packet_path` it is bounded by
 * `LONGEST_REVIEW_EXHAUSTED_STUB`, the budget floor.
 */
function reviewExhaustedPointer(packet: unknown, withFullPacketPath = true) {
  const details = (packet !== null && typeof packet === "object" ? packet : {}) as Record<string, unknown>;
  return {
    code: "REVIEW_EXHAUSTED" as const,
    ...(typeof details.lineage_id === "string" ? { lineage_id: clipText(details.lineage_id, MAX_TIGHT_LINEAGE_ID_CHARS) } : {}),
    ...(typeof details.reason === "string" ? { reason: clipText(details.reason, MAX_TIGHT_REASON_CHARS) } : {}),
    ...ledgerReference(details),
    ...(withFullPacketPath ? fullPacketReference(details.full_packet_path) : {}),
    next_step: "ask_user" as const, truncated: true,
  };
}

/** A job result's packet viewed as the error it escalates, so the error tiers' helpers apply to it unchanged. */
function packetAsError(packet: object): StructuredError {
  return { code: "REVIEW_EXHAUSTED", message: REVIEW_EXHAUSTED_TIGHT_MESSAGE, retryable: false, details: packet as Record<string, unknown> };
}

/** The compact form of a job result's packet: budget, earned-round status, up to three open blockers and the whole pointer. */
function compactResultPacket(packet: object) {
  return { code: "REVIEW_EXHAUSTED" as const, ...reviewExhaustedCompact(packetAsError(packet), 3, false).details };
}

/**
 * The exact, always-short pointer to the persisted packet: the store file name `<repo_key>.json` under `<plans dir>/lineage/`.
 * Derived from `ledger_path` only when its basename is a whole, valid store name (never a clipped fragment); otherwise nothing.
 */
function retrievalReference(ledgerPath: unknown): { ledger_file: string; retrieval: string } | Record<string, never> {
  if (typeof ledgerPath !== "string") return {};
  const name = ledgerPath.slice(Math.max(ledgerPath.lastIndexOf("/"), ledgerPath.lastIndexOf("\\")) + 1);
  return LEDGER_FILE_NAME.test(name) && name !== JOB_PACKET_FILE_NAME ? { ledger_file: name, retrieval: REVIEW_EXHAUSTED_LEDGER_POINTER } : {};
}

/**
 * M32: the store reference of a packet in any shape it reaches a tool in: a lineage packet's `ledger_path`, or a pointer that
 * already carries `ledger_file` (with `retrieval`): one this module compacted (the bare store name) or one `JobStore` persisted in
 * `meta.json` (the whole store path). Compacting a pointer again therefore yields the same `ledger_file` and `retrieval`.
 */
function ledgerReference(details: unknown): { ledger_file: string; retrieval: string } | Record<string, never> {
  if (details === null || typeof details !== "object") return {};
  const { ledger_path: ledgerPath, ledger_file: ledgerFile } = details as Record<string, unknown>;
  const fromPath = retrievalReference(ledgerPath);
  return "ledger_file" in fromPath ? fromPath : retrievalReference(ledgerFile);
}

const REVIEW_EXHAUSTED_TIGHT_MESSAGE = "Review budget exhausted; ask the user.";
const MAX_TIGHT_LINEAGE_ID_CHARS = 64;
const MAX_TIGHT_REASON_CHARS = 32;
const MAX_TIGHT_TEXT_CHARS = 160;
const MAX_TIGHT_PATH_CHARS = 512;
/** Mathematical JSON serialization bound of any 512-code-unit string (quotes included: up to 6 bytes per code unit, e.g. `\u0001`). */
const MAX_TIGHT_PATH_JSON_BYTES = MAX_TIGHT_PATH_CHARS * 6 + 2;
/** `JobStore`'s job-directory copy of a packet: never a lineage store name, so never a `ledger_file`. */
const JOB_PACKET_FILE_NAME = "review-exhausted.json";
const MAX_TIGHT_INELIGIBLE_REASONS = 16;
/** Open blockers kept by the compact REVIEW_EXHAUSTED tiers, richest first; the full list stays in the durable lineage store. */
const REVIEW_EXHAUSTED_BLOCKER_TIERS = [3, 1, 0] as const;
const REVIEW_EXHAUSTED_RETRIEVAL_HINT = "Full packet: the lineage store lineage/<repo_key>.json in the plans directory (ledger_path when given).";
/** Where `ledger_file` lives; short and constant, so even the smallest payload carries a complete, unclipped pointer. */
const REVIEW_EXHAUSTED_LEDGER_POINTER = "<plans_dir>/lineage/<ledger_file>";
/** A lineage store file name: a repository key (`git_`/`dir_` + 24 hex chars, 28 chars) plus `.json`; at most 34 chars in all. */
const LEDGER_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,28}\.json$/;
/** The longest `ledger_file` `LEDGER_FILE_NAME` accepts, for the budget floor. */
const LONGEST_LEDGER_FILE = `${"k".repeat(29)}.json`;

function clipText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/**
 * Tier 3: the smallest typed REVIEW_EXHAUSTED. Every field is bounded, and `ResponseBudget` reserves room for its longest form,
 * so this payload ALWAYS fits: an exhausted review can never degrade into a generic OVERSIZED error. It always keeps an exact
 * retrieval reference: the lineage ID plus the whole store file name (`ledger_file`, at most 34 chars), never a clipped path.
 * Its details are the canonical pointer (`reviewExhaustedPointer`); `full_packet_path` is added only by the richer variant.
 */
function reviewExhaustedStub(error: Pick<StructuredError, "details">, withFullPacketPath = false) {
  const { code, ...details } = reviewExhaustedPointer(error.details, withFullPacketPath);
  return { error: { code, message: REVIEW_EXHAUSTED_TIGHT_MESSAGE, retryable: false, details } };
}

/** The longest `reviewExhaustedStub` without `full_packet_path` any packet can produce: the budget floor of every reply. */
const LONGEST_REVIEW_EXHAUSTED_STUB = reviewExhaustedStub({
  details: {
    // Over-long values are shortened to the bound plus an ellipsis: the longest form the stub can carry.
    lineage_id: "l".repeat(MAX_TIGHT_LINEAGE_ID_CHARS + 1), reason: "r".repeat(MAX_TIGHT_REASON_CHARS + 1),
    ledger_path: `/${LONGEST_LEDGER_FILE}`,
  },
});

/** The widest `compactStopMarkers` any plan can produce: a wind-down budget naming its longest metric, and a halt with its longest reason. */
const LONGEST_STOP_MARKERS = {
  budget: { state: "wind_down", triggering_metric: "wall_clock_sec" },
  halted: { reason: "consecutive_failures", next_step: "ask_user" },
};

/**
 * M32: the floor of a REVIEW_EXHAUSTED reply: room for the canonical pointer WITH a whole `full_packet_path` of up to
 * `MAX_TIGHT_PATH_JSON_BYTES`, in each of its last-resort shapes (a thrown error's stub, a job result with the delegation hard stop,
 * an `orch_status` row). A reply that fits nothing in the caller's budget falls back to that pointer within this floor, so the path
 * to the complete packet is never dropped for a tiny budget.
 */
const REVIEW_EXHAUSTED_FLOOR_BYTES = (() => {
  const details = {
    lineage_id: "l".repeat(MAX_TIGHT_LINEAGE_ID_CHARS + 1), reason: "r".repeat(MAX_TIGHT_REASON_CHARS + 1),
    ledger_path: `/${LONGEST_LEDGER_FILE}`, full_packet_path: `/${"p".repeat(MAX_TIGHT_PATH_CHARS - 1)}`,
  };
  const pointer = reviewExhaustedPointer(details);
  const shapes = [
    reviewExhaustedStub({ details }, true),
    { ...exhaustionStub("SANDBOX_POLICY_VIOLATION", false), result: { review_exhausted: pointer } },
    { jobs: [{ result: { review_exhausted: pointer } }] },
    // A plan that is halted or out of budget AND holds an exhausted review: the stop markers ride on the same pointer.
    { plan_progress: { ...LONGEST_STOP_MARKERS, truncated: true }, jobs: [{ result: { review_exhausted: pointer } }] },
  ];
  // The sample path is ASCII; a real one may serialize to up to `MAX_TIGHT_PATH_JSON_BYTES`.
  return Math.max(...shapes.map((shape) => Buffer.byteLength(json(shape)))) + MAX_TIGHT_PATH_JSON_BYTES - (MAX_TIGHT_PATH_CHARS + 2);
})();

/** Tier 2: the compact packet: counts, budget, earned-round verdict and up to `blockerLimit` open blockers, plus a durable pointer. */
function reviewExhaustedCompact(error: StructuredError, blockerLimit: number, withEarnedReasons: boolean): StructuredError {
  const details = (error.details ?? {}) as Record<string, unknown>;
  const core = reviewExhaustedCore(error) ?? { next_step: "ask_user", details_truncated: true };
  const earned = details.earned_round as { status?: unknown; ineligible_because?: unknown } | undefined;
  const blockers = Array.isArray(details.open_blockers) ? details.open_blockers as Array<Record<string, unknown>> : [];
  const fingerprint = details.last_fingerprint;
  return {
    code: "REVIEW_EXHAUSTED", message: truncateUtf8(redactSecrets(error.message), 200).text, retryable: false,
    failure_scope: error.failure_scope, safe_to_reroute: false,
    details: {
      ...core,
      ...(earned && typeof earned.status === "string" ? {
        earned_round: {
          status: earned.status,
          ...(withEarnedReasons && Array.isArray(earned.ineligible_because)
            ? { ineligible_because: earned.ineligible_because.slice(0, MAX_TIGHT_INELIGIBLE_REASONS) } : {}),
        },
      } : {}),
      ...(blockerLimit > 0 && blockers.length > 0 ? {
        open_blockers: blockers.slice(0, blockerLimit).map((blocker) => ({
          ...(typeof blocker.finding_id === "string" ? { finding_id: clipText(blocker.finding_id, MAX_TIGHT_LINEAGE_ID_CHARS) } : {}),
          ...(typeof blocker.severity === "string" ? { severity: blocker.severity } : {}),
          ...(typeof blocker.file === "string" ? { file: clipText(blocker.file, MAX_TIGHT_TEXT_CHARS) } : {}),
          ...(typeof blocker.line === "number" ? { line: blocker.line } : {}),
          ...(typeof blocker.description === "string" ? { description: clipText(blocker.description, MAX_TIGHT_TEXT_CHARS) } : {}),
        })),
      } : {}),
      ...(typeof fingerprint === "string" ? { last_fingerprint: clipText(fingerprint, 80) } : {}),
      // Without a whole path or an exact store file name, at least say where the packet lives.
      ...(core.ledger_path !== undefined || core.ledger_file !== undefined ? {} : { retrieval: REVIEW_EXHAUSTED_RETRIEVAL_HINT }),
    },
  };
}

/**
 * Stepwise REVIEW_EXHAUSTED payloads, richest first: the full escalation packet (tier 1), the compact packet with fewer and
 * fewer open blockers (tier 2), then the minimal typed stub (tier 3) with its whole `full_packet_path`.
 */
function reviewExhaustedPayloads(error: StructuredError, extra: object): object[] {
  return [
    { ...extra, error: { ...error, ...errorSummary(error) } },
    ...REVIEW_EXHAUSTED_BLOCKER_TIERS.map((limit) => ({ ...(limit > 0 ? extra : {}), error: reviewExhaustedCompact(error, limit, limit > 0) })),
    reviewExhaustedStub(error, true),
  ];
}

/** A thrown REVIEW_EXHAUSTED at any budget: the stepwise payloads, then the stub with `full_packet_path` within the floor (M32). */
function reviewExhaustedReply(budget: ResponseBudget, error: StructuredError, extra: object): CallToolResult {
  return budget.firstFittingOrFloor(reviewExhaustedPayloads(error, extra), reviewExhaustedStub(error, true), true);
}

const TIGHT_CAPABILITY_ALTERNATIVES = 3;

/**
 * Stepwise payloads for a capability refusal, richest first. The typed `CAPABILITY_MISMATCH` must survive any budget: a
 * large `requires` echo or a long alternatives list is trimmed before the refusal itself is ever replaced by a generic error.
 */
function capabilityMismatchPayloads(error: StructuredError, extra: object): object[] {
  const summary = { ...error, ...errorSummary(error) };
  const missing = (error.details as { missing?: unknown } | undefined)?.missing;
  const tightDetails = {
    ...(Array.isArray(missing) ? { missing: missing.slice(0, 8) } : {}),
    ...(typeof error.details?.harness === "string" ? { harness: error.details.harness } : {}),
    ...(typeof error.details?.driver === "string" ? { driver: error.details.driver } : {}),
  };
  const { suggested_alternatives: alternatives, details: _details, ...rest } = summary;
  const tight = {
    ...rest, details: tightDetails,
    ...(alternatives?.length ? { suggested_alternatives: alternatives.slice(0, TIGHT_CAPABILITY_ALTERNATIVES) } : {}),
  };
  const core = {
    code: error.code, message: truncateUtf8(redactSecrets(error.message), 200).text, retryable: false,
    failure_scope: error.failure_scope, safe_to_reroute: error.safe_to_reroute, details: tightDetails,
  };
  return [
    { ...extra, error: summary },
    { ...extra, error: tight },
    { error: tight },
    { error: { ...tight, suggested_alternatives: undefined, message: core.message } },
    { error: core },
    { error: { code: error.code, message: "Harness cannot serve the requested access; no worker was started.", retryable: false } },
  ];
}

/** Drops the potentially huge per-harness map from a top-level `delegation`, keeping its decisive fields. */
function slimExtra(extra: object): object {
  if (!("delegation" in extra) || !extra.delegation || typeof extra.delegation !== "object") return extra;
  const { blocked_by_harness: _dropped, ...rest } = extra.delegation as Record<string, unknown>;
  return { ...extra, delegation: rest };
}

/** Identifiers and decisive fields used when a full job summary does not fit. */
function tightJobSummary(job: JobRecord, rendered: object, core: object = { error: errorCore(job.error) }): object {
  const { job_id, version, status, harness, model, plan_id, subtask_id, log_path } = job;
  const live = "activity" in rendered && rendered.activity && typeof rendered.activity === "object" ? rendered.activity : undefined;
  const phase = live && "phase" in live && typeof live.phase === "string" ? live.phase : undefined;
  const extras = {
    ...("last_output_ms_ago" in rendered ? { last_output_ms_ago: rendered.last_output_ms_ago } : {}),
    ...(phase === undefined ? {} : { activity: { phase } }),
  };
  return { job_id, version, status, harness, model, plan_id, subtask_id, log_path, ...extras, ...core };
}

/** Preserve the decision of a large contract without returning invalid, sliced JSON. */
function structuredResultCore(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = value as Record<string, unknown>;
  const core: Record<string, string> = {};
  for (const key of ["decision", "verdict", "winner"]) {
    const field = result[key];
    if (typeof field === "string") core[key] = field;
  }
  return Object.keys(core).length > 0 ? core : undefined;
}

/** The fields a caller needs to act on a status row even when optional details do not fit. */
function statusJobCore(job: JobRecord) {
  const { job_id, status, contract_kind } = job;
  const { contract, structured, review_exhausted: exhausted } = job.result ?? {};
  const core = structuredResultCore(structured);
  const structuredTruncated = structured !== undefined && (core === undefined || Object.keys(core).length !== Object.keys(structured as object).length);
  return {
    job_id, status, contract_kind, error: errorCore(job.error),
    // M32: the review that exhausted its lineage keeps the canonical pointer in every compacted row.
    result: contract === undefined && structured === undefined && exhausted === undefined ? undefined : {
      contract, structured: core, ...(structuredTruncated ? { structured_truncated: true } : {}),
      ...(exhausted !== undefined ? { review_exhausted: reviewExhaustedPointer(exhausted) } : {}),
    },
  };
}

/**
 * A status row's result. With `exhaustedBytes`, a REVIEW_EXHAUSTED packet larger than that is replaced by its compact form, which
 * keeps the canonical pointer (M32); without it the packet is kept whole.
 */
function statusResult(result: JobRecord["result"], summaryBytes: number, structuredBytes: number, exhaustedBytes?: number) {
  if (!result) return undefined;
  const { contract, structured, contract_errors, contract_repair, scope_violations, ...prose } = result;
  const summary = truncateUtf8(redactSecrets(prose.summary), summaryBytes);
  const structuredTruncated = structured !== undefined && Buffer.byteLength(json(structured)) > structuredBytes;
  const exhausted = prose.review_exhausted;
  const exhaustedCompacted = exhausted !== undefined && exhaustedBytes !== undefined && Buffer.byteLength(json(exhausted)) > exhaustedBytes;
  return {
    contract, structured: structuredTruncated ? structuredResultCore(structured) : structured,
    ...(structuredTruncated ? { structured_truncated: true } : {}),
    contract_errors, contract_repair, scope_violations,
    ...prose, summary: summary.text, truncated: prose.truncated || summary.truncated,
    ...(exhaustedCompacted ? { review_exhausted: compactResultPacket(exhausted) } : {}),
  };
}

/** Most exhausted artifact IDs a compacted progress keeps; the rest are counted. */
const MAX_COMPACT_EXHAUSTED = 8;

/** The exhaustion signal that survives every compaction: an out-of-rounds artifact is an escalation, never dropped for bytes. */
function exhaustionSignal(progress: PlanProgressSummary, keep = MAX_COMPACT_EXHAUSTED) {
  const exhausted = progress.review_exhausted ?? [];
  if (exhausted.length === 0) return {};
  return {
    ...(keep > 0 ? { review_exhausted: exhausted.slice(0, keep) } : {}),
    ...(exhausted.length > keep ? { review_exhausted_count: exhausted.length } : {}),
  };
}

/** The decisive budget and halt markers of a plan, compacted; they survive every degraded progress shape. */
function budgetSignal(progress: PlanProgressSummary) {
  const { budget, halted } = progress;
  return {
    ...(budget ? { budget: {
      state: budget.state, triggering_metric: budget.triggering_metric, max_ratio: budget.max_ratio,
      cost_coverage: budget.cost_coverage, token_coverage: budget.token_coverage,
    } } : {}),
    ...(halted ? { halted: { reason: halted.reason, next_step: halted.next_step } } : {}),
  };
}

/** The smallest form of the decisive stop markers: the budget state and its metric, the halt reason and the next step. */
function compactStopMarkers(progress: PlanProgressSummary) {
  const { budget, halted } = progress;
  return {
    ...(budget ? { budget: { state: budget.state, ...(budget.triggering_metric !== undefined ? { triggering_metric: budget.triggering_metric } : {}) } } : {}),
    ...(halted ? { halted: { reason: halted.reason, next_step: halted.next_step } } : {}),
  };
}

function compactPlanProgress(progress: PlanProgressSummary, actionCount: number, includeStaleReviews = true) {
  const { plan_id, total_nodes, completed_nodes, running_nodes, queued_nodes, failed_nodes, pending_nodes, skipped_nodes, next_actions,
    stale_reviews } = progress;
  return { plan_id, total_nodes, completed_nodes, running_nodes, queued_nodes, failed_nodes, pending_nodes,
    // Skipped nodes are terminal but never completed: without their count the compact counters would not add up to the total.
    ...(skipped_nodes ? { skipped_nodes } : {}),
    ...(includeStaleReviews ? { stale_reviews } : { stale_review_count: stale_reviews?.length }),
    ...exhaustionSignal(progress),
    ...budgetSignal(progress),
    next_actions: next_actions.slice(0, actionCount), truncated: true };
}

/** The last-resort progress: only the plan ID, its exhaustion signal and its budget/halt markers, for a page too small for any counts. */
function minimalPlanProgress(progress: PlanProgressSummary, keep = MAX_COMPACT_EXHAUSTED, withPlanId = true) {
  return { ...(withPlanId ? { plan_id: progress.plan_id } : {}), ...exhaustionSignal(progress, keep), ...budgetSignal(progress), truncated: true };
}

/** Errors that stop a whole plan until the user decides; they are never rerouted or retried. */
const PLAN_STOP_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["BUDGET_EXHAUSTED", "PLAN_HALTED"]);

function planStopReply(budget: ResponseBudget, original: StructuredError, ignored: object): CallToolResult {
  const error: StructuredError = { ...original, retryable: false, safe_to_reroute: false };
  const planId = original.details?.plan_id;
  const compact: StructuredError = {
    code: original.code, message: truncateUtf8(redactSecrets(original.message), 200).text, retryable: false, safe_to_reroute: false,
    details: { ...(planId === undefined ? {} : { plan_id: planId }), next_step: "ask_user" },
  };
  return budget.firstFitting([{ ...ignored, error }, { error }, { error: compact }], true);
}

function compactIntegration(result: IntegrateResponse) {
  const { action, plan_id, integration_id, check, stage, apply, discard, already_integrated, verification, verified_job_ids } = result;
  return {
    action, plan_id, integration_id, already_integrated, truncated: true,
    verification: verification && { status: verification.status, source: verification.source, check_id: verification.check_id },
    verified_job_count: verified_job_ids?.length,
    check: check && { ok: check.ok, target_head: check.target_head, conflict_count: check.conflicts.length,
      dirty_path_count: check.dirty_target_paths.length, ready_count: check.candidates.filter(({ ready }) => ready).length },
    stage: stage?.ok === true ? { ok: true, path: stage.path, candidate_sha: stage.candidate_sha }
      : stage && { ok: false, error_code: stage.error_code, conflicting_job_id: stage.conflicting_job_id },
    apply: apply && { applied: apply.applied, candidate_sha: apply.candidate_sha },
    discard: discard && { removed_count: discard.results.filter(({ removed }) => removed).length, total_count: discard.results.length },
  };
}

function isTerminalJob(job: JobRecord): boolean {
  return job.status !== "queued" && job.status !== "running";
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

const PROGRESS_SEGMENT_MAX_BYTES = 180;
const PROGRESS_LINE_MAX_BYTES = 512;
const PROGRESS_SUBTASK_MAX_BYTES = 32;
const PROGRESS_MIN_TARGET_BYTES = 4;
/** ASCII controls, C1 controls (including U+009B) and every whitespace character, matched as one mixed run. */
const CONTROL_AND_SPACE_RUNS = /[\x00-\x1f\x7f-\x9f\s]+/g;

/** One line of plain text: runs of whitespace and ASCII/C1 control characters become single spaces. */
function collapseLine(text: string): string {
  return text.replace(CONTROL_AND_SPACE_RUNS, " ").trim();
}

/** An already-masked header (`X-API-Key: [REDACTED]`): the shape `redactSecrets` would match again to the end of the line. */
const MASKED_HEADER_VALUE = /\b((?:Authorization|X-API-Key)(?:\\?["'])?)\s*:\s*\[REDACTED\]/gi;

/**
 * Redacts first (a registered secret may contain repeated spaces), then normalizes whitespace and controls. A masked
 * header loses its colon, so the final `redactSecrets` over the assembled progress line cannot match `X-API-Key: ` again
 * and swallow the fields that follow it (`[error]`, `stall:`, output age, other jobs, overflow and queued suffixes).
 */
function redactedLine(text: string): string {
  return collapseLine(redactSecrets(text)).replace(MASKED_HEADER_VALUE, "$1 [REDACTED]");
}

/** The compact live fields of a non-terminal job (never terminal ones, never assistant text); undefined when nothing is known. */
function liveActivitySummary(job: JobRecord, activity: Record<string, JobActivity>) {
  if (isTerminalJob(job)) return undefined;
  const act = activity[job.job_id];
  if (!act) return undefined;
  const { phase, turns, tool_calls, last_tool, last_output_ms_ago, straggler, budget_pressure } = act;
  const summary = {
    ...(phase === undefined ? {} : { phase }),
    ...(straggler ? { straggler: true } : {}),
    ...(budget_pressure === undefined ? {} : { budget_pressure }),
    ...(turns === undefined ? {} : { turns }),
    ...(tool_calls === undefined ? {} : { tool_calls }),
    ...(last_tool === undefined ? {} : { last_tool }),
    ...(last_output_ms_ago === undefined ? {} : { last_output_ms_ago }),
  };
  return Object.keys(summary).length > 0 ? summary : undefined;
}

const PROGRESS_MIN_TOOL_BYTES = 8;
const PROGRESS_SEPARATOR = " · ";

/** Clips to a UTF-8 byte budget (never splitting a character) and drops trailing whitespace; a non-positive budget yields "". */
function clipBytes(text: string, maxBytes: number): string {
  return maxBytes > 0 ? truncateUtf8(text, maxBytes).text.trimEnd() : "";
}

/**
 * The `<harness>/<model> running ...` segment of one running job, at most `maxBytes` bytes. Raw text is redacted before
 * whitespace is collapsed. The required fields (running time, non-executing phase, counters, tool status, stall signal,
 * output age) are reserved first; the variable-length fields then get what is left, in priority order: the model label
 * (clipped only when the required fields would not fit), `subtask_id` (always a balanced `[...]` or omitted), the tool
 * name, and finally `last_tool.target`. Nothing required is ever pushed out of the cap.
 */
function describeRunningJob(job: JobRecord, act: JobActivity | undefined, nowMs: number, maxBytes: number = PROGRESS_SEGMENT_MAX_BYTES): string {
  const elapsed = formatDuration(nowMs - Date.parse(job.started_at ?? job.created_at));
  const label = `${redactedLine(job.harness)}/${redactedLine(job.model)}`;
  const fullSubtask = job.subtask_id ? clipBytes(redactedLine(job.subtask_id), PROGRESS_SUBTASK_MAX_BYTES) : "";
  const fullTool = act?.last_tool ? redactedLine(act.last_tool.tool) : "";
  let fullTarget = act?.last_tool?.target ? redactedLine(act.last_tool.target) : "";
  // Combining a tool like `Authorization` with a target starting with `:` can form a header during assembly; redact and
  // neutralize that boundary before budgeting so the final `redactSecrets` pass cannot swallow later fields or suffixes.
  if (fullTool && fullTarget) {
    const combined = redactedLine(`${fullTool} ${fullTarget}`);
    if (combined !== `${fullTool} ${fullTarget}`) {
      fullTarget = combined.startsWith(`${fullTool} `) ? combined.slice(fullTool.length + 1) : combined;
    }
  }
  const statusSuffix = act?.last_tool && act.last_tool.status !== "ok" ? ` [${act.last_tool.status}]` : "";
  const details: string[] = [];
  if (act?.phase && act.phase !== "executing") details.push(act.phase);
  const turns = act?.turns ?? 0;
  const calls = act?.tool_calls ?? 0;
  if (turns > 0 && calls > 0) details.push(`${turns}t/${calls} calls`);
  else if (calls > 0) details.push(`${calls} calls`);
  else if (turns > 0) details.push(`${turns} turns`);
  const lastToolSlot = act?.last_tool ? details.length : -1;
  if (act?.last_tool) details.push("");
  if (job.stall_signal) details.push(`stall:${redactedLine(job.stall_signal.pattern)}`);
  details.push(act?.last_output_ms_ago === undefined ? "no output yet" : `output ${formatDuration(act.last_output_ms_ago)} ago`);
  const assemble = (text: { label: string; subtask: string; tool: string; target: string }) => {
    if (lastToolSlot >= 0) {
      const toolCall = redactedLine(`${text.tool}${text.target ? ` ${text.target}` : ""}`);
      details[lastToolSlot] = `last ${toolCall}${statusSuffix}`;
    }
    return collapseLine(`${text.label} running ${elapsed}${text.subtask ? ` [${text.subtask}]` : ""} (${details.join(", ")})`);
  };
  const size = (text: Parameters<typeof assemble>[0]) => Buffer.byteLength(assemble(text));
  const fields = { label: "", subtask: "", tool: clipBytes(fullTool, PROGRESS_MIN_TOOL_BYTES), target: "" };
  // 1. Label: whole unless the required fields would not fit beside it (the separating space costs one byte).
  fields.label = clipBytes(label, maxBytes - size(fields) - 1);
  // 2. Subtask: needs 3 bytes for " [" and "]"; omitted when nothing is left.
  fields.subtask = clipBytes(fullSubtask, maxBytes - size(fields) - 3);
  // 3. Tool name: may grow beyond its reserved minimum, but the status suffix and the later fields stay reserved.
  fields.tool = clipBytes(fullTool, Buffer.byteLength(fields.tool) + maxBytes - size(fields));
  // 4. Target: only when a useful amount of room (plus its separating space) is left.
  const targetBudget = maxBytes - size(fields) - 1;
  if (fullTarget && targetBudget >= PROGRESS_MIN_TARGET_BYTES) {
    fields.target = clipBytes(fullTarget, targetBudget);
    if (size(fields) > maxBytes) fields.target = "";
  }
  return truncateUtf8(redactSecrets(assemble(fields)), maxBytes).text;
}

/**
 * One-line live status for progress heartbeats, e.g. "1/3 done · codex/gpt-6.2-sol running 1m42s [a] (executing...)".
 * Bounded to 512 bytes: the prefix, the overflow/queued suffixes and every separator are reserved first, and the shown
 * running jobs split the rest evenly (at most 180 bytes each), so no job segment or suffix is cut off by the line cap.
 */
export function describeProgress(jobs: JobRecord[], activity: Record<string, JobActivity>, nowMs: number): string {
  const done = jobs.filter(isTerminalJob).length;
  const running = jobs.filter((job) => job.status === "running");
  const queued = jobs.filter((job) => job.status === "queued").length;
  // A keepalive can fire while the reply is still being enriched after the wait: say so instead of naming dead jobs.
  if (running.length === 0 && queued === 0) {
    return truncateUtf8(redactSecrets(redactedLine(`${done}/${jobs.length} done · finalizing response`)), PROGRESS_LINE_MAX_BYTES).text;
  }
  const prefix = `${done}/${jobs.length} done`;
  const shownRunning = running.slice(0, MAX_PROGRESS_RUNNING_JOBS);
  const suffixes = [
    running.length > MAX_PROGRESS_RUNNING_JOBS ? `+${running.length - MAX_PROGRESS_RUNNING_JOBS} more running` : undefined,
    queued > 0 ? `${queued} queued` : undefined,
  ].filter((suffix): suffix is string => suffix !== undefined);
  const separatorCount = shownRunning.length + suffixes.length;
  const fixedBytes = [prefix, ...suffixes].reduce((total, part) => total + Buffer.byteLength(part), 0)
    + separatorCount * Buffer.byteLength(PROGRESS_SEPARATOR);
  const availableForJobs = Math.max(0, PROGRESS_LINE_MAX_BYTES - fixedBytes);
  const perJobBudget = shownRunning.length === 0
    ? 0 : Math.min(PROGRESS_SEGMENT_MAX_BYTES, Math.floor(availableForJobs / shownRunning.length));
  const segments = shownRunning.map((job) => describeRunningJob(job, activity[job.job_id], nowMs, perJobBudget));
  return truncateUtf8(redactSecrets(redactedLine([prefix, ...segments, ...suffixes].join(PROGRESS_SEPARATOR))), PROGRESS_LINE_MAX_BYTES).text;
}

/** Short stand-in for a running job that did not change since the caller's cursor. */
function runningStub(job: JobRecord, activity: Record<string, JobActivity>, queue?: QueueExplanation) {
  const { job_id, version, status, harness, model, subtask_id, plan_id, session_id, timeout,
    stall_signal, semantic_visibility, verification, contract_kind } = job;
  return {
    job_id, version, status, harness, model, subtask_id, plan_id, last_output_ms_ago: activity[job_id]?.last_output_ms_ago,
    activity: liveActivitySummary(job, activity),
    ...(session_id === undefined ? {} : { session_id }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(queue === undefined ? {} : { queue }),
    stall_signal, semantic_visibility, verification, contract_kind,
  };
}

export interface ProgressHeartbeat {
  /** Sends one `notifications/progress` now, or queues the latest frame while an earlier one is still being written (no-op after `stop`). */
  send(): void;
  /** Stops the interval, drops the queued frame, and gives an in-flight write at most the flush grace to finish before the reply. */
  stop(): Promise<void>;
}

/**
 * Single-flight progress notifications: at most one write is in flight, and while it is, further sends collapse into one
 * pending frame that is rendered when it is finally written (so it always carries the freshest status). A reader that stops
 * draining stdout therefore costs one stuck promise, never a growing queue, and `stop` never waits for it beyond the grace.
 */
export function startProgressHeartbeat(
  extra: Pick<ToolExtra, "sendNotification">, progressToken: string | number, intervalMs: number, describe: () => string,
  flushGraceMs = PROGRESS_FLUSH_GRACE_MS,
): ProgressHeartbeat {
  const startedAt = performance.now();
  let lastProgress = 0;
  let closed = false;
  let framePending = false;
  let inFlight: { done: Promise<void>; startedAt: number } | undefined;
  const close = () => {
    closed = true;
    framePending = false;
    clearInterval(timer);
    clearTimeout(initialTimer);
  };
  const dispatch = () => {
    const progress = Math.max(lastProgress + 1, Math.round(performance.now() - startedAt));
    lastProgress = progress;
    let written: Promise<void>;
    try {
      written = extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, message: describe() } });
    } catch {
      close();
      return;
    }
    const flight = {
      startedAt: performance.now(),
      done: written.catch(close).finally(() => {
        if (inFlight === flight) inFlight = undefined;
        if (!framePending || closed) return;
        framePending = false;
        dispatch();
      }),
    };
    inFlight = flight;
  };
  const send = () => {
    if (closed) return;
    if (inFlight) framePending = true;
    else dispatch();
  };
  const stop = async () => {
    close();
    const flight = inFlight;
    if (!flight) return;
    const remainingGraceMs = Math.max(0, flushGraceMs - (performance.now() - flight.startedAt));
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([flight.done, new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, remainingGraceMs); })]);
    } finally {
      clearTimeout(graceTimer);
    }
  };
  const timer = setInterval(send, Math.max(1, intervalMs));
  timer.unref();
  // A long interval would leave a fresh hold silent; one early frame shows live activity. `stop()` before it fires emits nothing.
  const initialTimer = intervalMs > PROGRESS_INITIAL_FRAME_MS
    ? setTimeout(() => { if (!closed && lastProgress === 0) send(); }, PROGRESS_INITIAL_FRAME_MS)
    : undefined;
  initialTimer?.unref();
  return { send, stop };
}

/** The session a plan for `cwd` would run in, with how many jobs of it and of the whole host are running right now. */
function liveConcurrencyFor(
  runner: ToolDependencies["runner"], config: ConfigSnapshot, cwd: ValidatedCwd, contextId: string | undefined, worktreesDir: string,
): PlanLiveConcurrency {
  const sessionKey = deriveSessionKey({ scope: config.defaults.concurrency_scope, contextId, cwd, worktreesDir });
  const snapshot = runner.getConcurrencySnapshot?.(sessionKey);
  return {
    session_id: sessionDisplayId(sessionKey),
    session_active: snapshot?.session_active ?? 0,
    host_active: snapshot?.host_active ?? 0,
    harness_active: snapshot?.by_harness ?? {},
  };
}

const MAX_STATUS_WARNINGS = 4;
const MAX_STATUS_WARNING_CHARS = 400;
/** Warnings that tell a status reader the answer may reflect denied access, not a substantive finding. */
const ACCESS_WARNING = /^verdict_may_reflect_access_block\b|denied \d+ tool call|confined file tools to the working directory/;

/** Access-block warnings of a job, bounded and redacted, so an async caller sees them without calling `orch_logs`. */
function accessWarnings(job: JobRecord): { warnings: string[] } | undefined {
  const found = job.warnings.filter((warning) => ACCESS_WARNING.test(warning)).slice(0, MAX_STATUS_WARNINGS)
    .map((warning) => truncateUtf8(redactSecrets(warning), MAX_STATUS_WARNING_CHARS).text);
  return found.length > 0 ? { warnings: found } : undefined;
}

const MAX_DIFF_SHORTSTAT_BYTES = 96;
const DIFF_SHORTSTAT = /^\d+ files? changed(?:, \d+ insertions?\(\+\))?(?:, \d+ deletions?\(-\))?$/;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;

/**
 * The strict Git shortstat found on the literal final line of a captured `diff_stat`, or undefined. At most one trailing
 * line break ends that line, so a trailing blank line leaves an empty final line and no summary. Only leading spaces are
 * skipped (trailing whitespace fails the strict grammar) and the rest of the line must be at most 96 bytes, so only the
 * final line is ever copied, never the whole `diff_stat`. The whole final line is redacted before its leading spaces are
 * stripped, so a registered secret that spans them still redacts the line: the grammar admits digits and fixed keywords
 * only, so a redacted or malformed line is omitted, not reported.
 */
function diffShortstat(diffStat: string): string | undefined {
  let end = diffStat.length;
  if (end > 0 && diffStat.charCodeAt(end - 1) === LINE_FEED) {
    end--;
    if (end > 0 && diffStat.charCodeAt(end - 1) === CARRIAGE_RETURN) end--;
  }
  if (end === 0) return undefined;
  const lineStart = diffStat.lastIndexOf("\n", end - 1) + 1;
  let trimmedStart = lineStart;
  while (trimmedStart < end && diffStat.charCodeAt(trimmedStart) === SPACE) trimmedStart++;
  const length = end - trimmedStart;
  if (length === 0 || length > MAX_DIFF_SHORTSTAT_BYTES) return undefined;
  const line = redactSecrets(diffStat.slice(lineStart, end)).replace(/^ +/, "");
  return DIFF_SHORTSTAT.test(line) && Buffer.byteLength(line, "utf8") <= MAX_DIFF_SHORTSTAT_BYTES ? line : undefined;
}

/**
 * Ground-truth size of the captured change of a completed worktree write, from data already on the record (no git call).
 * Only rows whose baseline already shows `worktree` qualify, and an empty capture reports a count of 0.
 */
function worktreeDiffSummary(job: JobRecord, row: object, withShortstat: boolean):
  { changed_files_count: number; diff_shortstat?: string } | undefined {
  const worktree = job.worktree;
  if (job.status !== "completed" || job.mode !== "write" || job.isolation !== "worktree" ||
    worktree?.artifact_status !== "complete" || !Array.isArray(worktree.changed_files)) return undefined;
  const shown = (row as { worktree?: unknown }).worktree;
  if (!shown || typeof shown !== "object") return undefined;
  const changed_files_count = worktree.changed_files.length;
  const shortstat = withShortstat && changed_files_count > 0 && typeof worktree.diff_stat === "string"
    ? diffShortstat(worktree.diff_stat) : undefined;
  return { changed_files_count, ...(shortstat === undefined ? {} : { diff_shortstat: shortstat }) };
}

function jobSummary(job: JobRecord, queue?: QueueExplanation) {
  const { job_id, version, status, harness, model, effort, mode, isolation, label, result, log_path, error,
    plan_id, subtask_id, started_at, finished_at, context_id, continued_from, session_id, timeout,
    stall_signal, semantic_visibility, verification, contract_kind, persona } = job;
  const duration_ms = result?.duration_ms ?? (started_at && finished_at
    ? Date.parse(finished_at) - Date.parse(started_at) : undefined);
  return {
    job_id, version, status, harness, model, effort, mode, isolation, label, plan_id, subtask_id, duration_ms,
    ...(context_id === undefined ? {} : { context_id }),
    ...(continued_from === undefined ? {} : { continued_from }),
    ...(session_id === undefined ? {} : { session_id }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(queue === undefined ? {} : { queue }),
    // Which role brief ran (source and fingerprint only, never its text).
    ...(persona === undefined ? {} : { persona }),
    stall_signal, semantic_visibility, verification, contract_kind,
    worktree: worktreeSummary(job.worktree),
    result: statusResult(result, STATUS_SUMMARY_BYTES, STATUS_STRUCTURED_BYTES),
    ...accessWarnings(job),
    log_path,
    error: errorSummary(error),
  };
}

function taskMatcher(config: ConfigSnapshot, taskType: string) {
  const canonicalRole = resolveRoleId(taskType);
  const keywords = keywordsForRole(taskType);
  return (_id: string, model: ResolvedModel) => {
    const fit = model.role_fit !== undefined && Object.hasOwn(model.role_fit, canonicalRole) ? model.role_fit[canonicalRole] : 0;
    return fit >= STRONG_ROLE_FIT || model.best_for.some((note) => keywords.some((keyword) => keyword.test(note)));
  };
}

type FailedSelection = Pick<RunJobRequest, "model" | "harness" | "mode" | "role" | "plan_id" | "subtask_id" | "requires"> &
  Partial<Pick<JobRecord, "exclude_harnesses" | "exclude_models" | "explicit_harnesses" | "explicit_models">>;

/** Compact top-level signal that every enabled delegation model is blocked; only present when exhausted. */
function exhaustedDelegation(delegation: DelegationAvailability) {
  if (delegation.state !== "exhausted") return undefined;
  return {
    state: "exhausted" as const, usable_count: 0, blocked_by_harness: delegation.blocked_by_harness,
    ...(delegation.earliest_retry_at ? { earliest_retry_at: delegation.earliest_retry_at } : {}),
  };
}

function delegationFor(selection: FailedSelection, config: ConfigSnapshot, runner: ToolDependencies["runner"],
  healthByHarness: Record<string, HarnessHealth>): DelegationAvailability {
  const plan = selection.plan_id ? runner.getPlan(selection.plan_id) : undefined;
  return delegationAvailability({
    config, healthByHarness, runtimeDegradations: runner.getRuntimeDegradations(),
    excludeHarnesses: plan?.exclude_harnesses ?? selection.exclude_harnesses,
    excludeModels: plan?.exclude_models ?? selection.exclude_models,
    // Explicitly overridden harnesses/models bypass the exclusions, so a timeout on one is not a delegation hard stop.
    explicitHarnesses: plan?.explicit_harnesses ?? selection.explicit_harnesses,
    explicitModels: plan?.explicit_models ?? selection.explicit_models,
    modes: requiredModes(selection, plan),
  });
}

/** The mode the failed job needed (its own, else its plan item's); unknown means no sandbox constraint, never a guess. */
function requiredModes(selection: FailedSelection, plan: PlanPreviewResult | undefined): RunMode[] | undefined {
  const item = plan?.items.find((entry) => entry.id === selection.subtask_id) ??
    (plan?.items.length === 1 && !selection.subtask_id ? plan.items[0] : undefined);
  const mode = selection.mode ?? item?.mode;
  return mode ? [mode] : undefined;
}

/** Vendor family of the model a stored plan item runs on, or undefined when the model left the catalog. */
function planItemVendor(entry: PlanPreviewResult["items"][number], config: ConfigSnapshot): string | undefined {
  const model = Object.hasOwn(config.models, entry.model) ? config.models[entry.model] : undefined;
  if (!model) return undefined;
  const harness = Object.hasOwn(config.harnesses, model.harness) ? config.harnesses[model.harness] : undefined;
  return inferVendorFamily(model, entry.driver, harness?.default_upstream_provider);
}

/** Vendors a replacement advisor of a design consultation should differ from: the host and the plan's other readonly advisors. */
function consultationVendors(plan: PlanPreviewResult, failedItemId: string | undefined, config: ConfigSnapshot): string[] {
  const advisors = plan.items.flatMap((entry) => {
    if (entry.id === failedItemId || entry.mode !== "readonly" || getRoleDefinition(entry.task_type)?.category === "support") return [];
    return [planItemVendor(entry, config) ?? UNKNOWN_VENDOR];
  });
  return [...advisors, ...(plan.host_vendor ? [plan.host_vendor] : [])];
}

type DelegationScope = { kind: "job" } | { kind: "plan"; planId: string } | { kind: "session" };

function topLevelDelegation(scope: DelegationScope, job: FailedSelection, config: ConfigSnapshot, runner: ToolDependencies["runner"],
  healthByHarness: Record<string, HarnessHealth>): DelegationAvailability {
  if (scope.kind === "session") {
    // No plan exclusions: an old plan that skipped one harness must not mark the whole session exhausted.
    return delegationAvailability({ config, healthByHarness, runtimeDegradations: runner.getRuntimeDegradations() });
  }
  return delegationFor(scope.kind === "plan" ? { ...job, plan_id: scope.planId } : job, config, runner, healthByHarness);
}

function withAlternatives(error: StructuredError, selection: FailedSelection, config: ConfigSnapshot,
  runner: ToolDependencies["runner"], healthByHarness: Record<string, HarnessHealth>): StructuredError {
  const delegation_state = error.delegation_state ?? delegationFor(selection, config, runner, healthByHarness).state;
  const scope = error.failure_scope ?? defaultFailureScope(error.code);
  // A timeout is recovered on the same model (resume, or shard smaller); never suggest another model.
  if (error.code === "TIMEOUT") {
    const { suggested_alternatives: _dropped, ...withoutAlternatives } = error;
    return { ...withoutAlternatives, failure_scope: scope, delegation_state };
  }
  // Option B: the runner already decided (reroute once to an independent vendor, or stop). A refusal that carries no decision
  // (an old record) stops: this layer never invents a same-vendor or unvetted alternative, and a refusal never cools a provider.
  if (error.code === "CONTENT_REFUSAL") {
    return {
      ...error, failure_scope: "job", delegation_state, retryable: false, retry_same_model: false,
      remediation: error.remediation ?? "stop", suggested_alternatives: error.remediation === undefined ? [] : error.suggested_alternatives ?? [],
    };
  }
  const plan = selection.plan_id ? runner.getPlan(selection.plan_id) : undefined;
  const item = plan?.items.find((entry) => entry.id === selection.subtask_id) ??
    (plan?.items.length === 1 && !selection.subtask_id ? plan.items[0] : undefined);
  const role = selection.role ?? item?.task_type;
  let model = selection.model ?? item?.model;
  try {
    if (model) model = resolveModelAlias(model, config.aliases, config.models);
  } catch {
    // A cyclic alias has no matching candidate.
  }
  const resolved = model && Object.hasOwn(config.models, model) ? config.models[model] : undefined;
  const avoidVendors = getRoleDefinition(role ?? "")?.category === "review" ? plan?.items.flatMap((entry) => {
    if (entry.id === item?.id || (getRoleDefinition(entry.task_type)?.category !== "author" && entry.mode !== "write")) return [];
    const vendor = planItemVendor(entry, config);
    return vendor === undefined ? [] : [vendor];
  }) : undefined;
  // A consultation keeps its independence on failover: a replacement advisor should differ from the host and the other advisors.
  const independentFrom = plan?.intent === "design_consult" ? consultationVendors(plan, item?.id, config) : undefined;
  if (error.suggested_alternatives?.length) return { ...error, failure_scope: scope, delegation_state };
  return { ...error, failure_scope: scope, delegation_state, suggested_alternatives: suggestRuntimeAlternatives({
    config, healthByHarness, failedHarness: selection.harness ?? item?.harness ?? resolved?.harness, failedModel: model,
    role, mode: selection.mode ?? item?.mode ?? "readonly", failureScope: scope, errorCode: error.code,
    avoidVendors, independentFrom, runtimeDegradations: runner.getRuntimeDegradations(),
    excludeHarnesses: plan?.exclude_harnesses ?? selection.exclude_harnesses,
    excludeModels: plan?.exclude_models ?? selection.exclude_models, errorDetails: error.details,
    requires: selection.requires ?? item?.requires,
  }) };
}

/**
 * Waits for `work` but never past an abort of `signal`: the moment it fires, `onAbort` runs (so the caller can learn the host's
 * limit at that very time, not whenever a slow lookup finishes) and the wait rejects with the abort reason. The abandoned work
 * runs to completion unobserved; its late failure is swallowed. The abort listener is removed on every exit path.
 */
async function raceAbort<T>(work: Promise<T>, signal: AbortSignal, onAbort: () => void): Promise<T> {
  work.catch(() => undefined);
  if (signal.aborted) {
    onAbort();
    signal.throwIfAborted();
  }
  let listener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => {
      onAbort();
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (listener) signal.removeEventListener("abort", listener);
  }
}

/**
 * The `requires` of the saved plan subtask a run targets; `found` is false when there is no such plan item to hydrate from.
 * Covers explicit `plan_id`, bare continuations (including parents that carry both `plan_id` and `context_id`), and
 * single-subtask `require_plan_id` plans — matching the runner's exact lookup rule.
 */
async function savedSubtaskRequires(
  runner: ToolDependencies["runner"],
  request: Pick<RunJobRequest, "plan_id" | "subtask_id" | "continue_from_job_id" | "context_id">,
  strictPlanId: boolean,
): Promise<{ found: boolean; requires?: SubtaskRequirements; cwd?: string; keepPathsInsideCwd?: boolean }> {
  let planId = request.plan_id;
  let subtaskId = request.subtask_id;
  let parentCwd: string | undefined;
  let fallbackRef: { requires?: SubtaskRequirements; cwd?: string; keepPathsInsideCwd?: boolean; subtaskId?: string } | undefined;
  if (planId === undefined && request.continue_from_job_id !== undefined) {
    const parent = runner.getJob(request.continue_from_job_id);
    const sameContext = request.context_id === undefined || request.context_id === parent?.context_id;
    if (parent && sameContext) {
      parentCwd = parent.cwd;
      const ref = runner.getJobSavedSubtaskRef?.(parent.job_id);
      if (ref) {
        if (request.subtask_id !== undefined && ref.subtaskId !== undefined && request.subtask_id !== ref.subtaskId) {
          throw invalidInputError(
            `subtask_id ${JSON.stringify(request.subtask_id)} does not match the continued job's subtask ${JSON.stringify(ref.subtaskId)}; ` +
            "omit subtask_id to continue this subtask, or pass plan_id to run a different one.",
            ["subtask_id"],
          );
        }
        planId = ref.planId;
        subtaskId = ref.subtaskId ?? subtaskId;
        fallbackRef = ref;
      } else {
        let cursor: JobRecord | undefined = parent;
        const seen = new Set<string>();
        for (let hop = 0; cursor && hop < 64; hop += 1) {
          if (seen.has(cursor.job_id)) break;
          seen.add(cursor.job_id);
          if (cursor.plan_id) {
            if (request.subtask_id !== undefined && cursor.subtask_id !== undefined && request.subtask_id !== cursor.subtask_id) {
              throw invalidInputError(
                `subtask_id ${JSON.stringify(request.subtask_id)} does not match the continued job's subtask ${JSON.stringify(cursor.subtask_id)}; ` +
                "omit subtask_id to continue this subtask, or pass plan_id to run a different one.",
                ["subtask_id"],
              );
            }
            planId = cursor.plan_id;
            subtaskId = cursor.subtask_id ?? subtaskId;
            break;
          }
          if (!cursor.continued_from) break;
          const next = runner.getJob(cursor.continued_from);
          if (!next || next.context_id !== cursor.context_id) break;
          cursor = next;
        }
      }
    }
  }
  if (planId === undefined) return { found: false };
  let plan = runner.getPlan(planId);
  if (plan === undefined && runner.getPersistedPlan) {
    await runner.getPersistedPlan(planId);
    plan = runner.getPlan(planId);
  }
  const item = subtaskId !== undefined ? plan?.items.find(({ id }) => id === subtaskId)
    : strictPlanId && plan?.items.length === 1 ? plan.items[0] : undefined;
  if (!item) {
    if (fallbackRef?.subtaskId !== undefined) {
      return {
        found: true,
        ...(fallbackRef.requires ? { requires: fallbackRef.requires } : {}),
        cwd: fallbackRef.cwd ?? parentCwd,
        keepPathsInsideCwd: fallbackRef.keepPathsInsideCwd,
      };
    }
    return { found: false };
  }
  const planCwd = (plan as { cwd?: string | null } | undefined)?.cwd;
  return {
    found: true,
    ...(item.requires ? { requires: item.requires } : {}),
    cwd: planCwd ?? parentCwd,
    keepPathsInsideCwd: item.isolation === "worktree" || item.cwd_from !== undefined,
  };
}

/** Report unknown keys at the same nesting level where the caller supplied them. */
function previewNestedArgs(args: z.infer<typeof PLAN_PREVIEW_INPUT>): NestedArgs[] {
  const subtasks = (args.subtasks ?? []).flatMap((subtask, index): NestedArgs[] => [
    { path: `subtasks[${index}].`, raw: subtask, knownKeys: SUBTASK_KEYS, hints: SUBTASK_KEY_HINTS },
    // The override schema is loose so a typo such as `harnes` is reported instead of vanishing.
    ...(subtask.override ? [{ path: `subtasks[${index}].override.`, raw: subtask.override, knownKeys: OVERRIDE_KEYS }] : []),
    ...(subtask.requires ? [{ path: `subtasks[${index}].requires.`, raw: subtask.requires, knownKeys: REQUIRES_KEYS }] : []),
    ...(subtask.inputs ?? []).map((input, inputIndex) => ({
      path: `subtasks[${index}].inputs[${inputIndex}].`, raw: input, knownKeys: ARTIFACT_INPUT_KEYS,
    })),
  ]);
  return args.workflow ? [
    ...subtasks, { path: "workflow.", raw: args.workflow, knownKeys: WORKFLOW_KEYS, hints: WORKFLOW_KEY_HINTS },
    ...(args.workflow.requires ? [{ path: "workflow.requires.", raw: args.workflow.requires, knownKeys: REQUIRES_KEYS }] : []),
    // Routing keys on a deliverable are refused by the planner, so they are known here and never reported as ignored.
    ...(args.workflow.deliverables ?? []).map((deliverable, index) => ({
      path: `workflow.deliverables[${index}].`, raw: deliverable, knownKeys: [...DELIVERABLE_KEYS, ...DELIVERABLE_ROUTING_KEYS],
    })),
  ] : subtasks;
}

function tournamentOptions(
  { candidates, diversity, judge_permutations, angles, candidate_routes }: z.infer<z.ZodObject<typeof TOURNAMENT_SHAPE>>, path: string,
): Pick<PlanSubtaskInput, "candidates" | "diversity" | "judge_permutations" | "angles" | "candidate_routes"> {
  if (candidates !== undefined && (candidates < MIN_CANDIDATES || candidates > MAX_CANDIDATES)) {
    throw invalidInputError(`${path}.candidates must be an integer from ${MIN_CANDIDATES} to ${MAX_CANDIDATES}.`);
  }
  if (judge_permutations !== undefined && judge_permutations !== 1 && judge_permutations !== 2) {
    throw invalidInputError(`${path}.judge_permutations must be 1 or 2.`);
  }
  // The planner checks the angles against the candidate count (length and size) and refuses them outside a tournament.
  const strictAngles = strictApproachAngles(angles, path);
  // Likewise the planner resolves each route (model, harness, effort) and checks the length against the candidate count.
  const strictRoutes = strictCandidateRoutes(candidate_routes, path);
  return {
    candidates, diversity, judge_permutations,
    ...(strictAngles === undefined ? {} : { angles: strictAngles }),
    ...(strictRoutes === undefined ? {} : { candidate_routes: strictRoutes }),
  };
}

/** Candidate routes are positional (one per candidate): anything but a JSON array is refused, never repaired. */
function strictCandidateRoutes(routes: unknown, path: string): PlanRouteInput[] | undefined {
  if (routes === undefined || routes === null) return undefined;
  if (!Array.isArray(routes)) {
    throw invalidInputError(`${path}.candidate_routes must be a JSON array of { model, harness?, effort? }, one route per candidate.`,
      [`${path}.candidate_routes`]);
  }
  return routes as PlanRouteInput[];
}

/** Approach angles are positional (one per candidate): anything but a JSON array of non-blank strings is refused, never repaired. */
function strictApproachAngles(angles: unknown, path: string): string[] | undefined {
  if (angles === undefined || angles === null) return undefined;
  if (!Array.isArray(angles) || angles.some((angle) => typeof angle !== "string" || angle.trim() === "")) {
    throw invalidInputError(`${path}.angles must be a JSON array of non-blank strings, one approach angle per candidate (no null or blank entries).`,
      [`${path}.angles`]);
  }
  return angles as string[];
}

/** Keeps the declared deliverable fields plus any routing key, so the planner can refuse a per-deliverable model choice by name. */
function toDeliverable(raw: Record<string, unknown> & z.infer<z.ZodObject<typeof DELIVERABLE_SHAPE>>): WorkflowDeliverable {
  const { id, title, prompt, scope, acceptance } = raw;
  const routing = Object.fromEntries(DELIVERABLE_ROUTING_KEYS.flatMap((key) => Object.hasOwn(raw, key) ? [[key, raw[key]]] : []));
  return {
    id: id ?? "", title: title ?? "",
    ...(prompt === undefined ? {} : { prompt }), ...(scope === undefined ? {} : { scope }), ...(acceptance === undefined ? {} : { acceptance }),
    ...routing,
  };
}

function toWorkflow(workflow: z.infer<z.ZodObject<typeof WORKFLOW_SHAPE>> | undefined): WorkflowSpec | undefined {
  if (workflow === undefined) return undefined;
  const { kind, subject, scope, acceptance, explorers, author_task_type, author_prompt, layout, coherence, visual_review, explorer_roles } = workflow;
  // Presence is kept even for `{}`: the planner rejects workflow.requires on a kind with no readonly recipient, whatever its content.
  const requires = workflow.requires === undefined ? undefined : toRequires(workflow.requires) ?? {};
  if (kind === undefined) {
    throw invalidInputError("workflow.kind is required.", ["workflow.kind"], { workflow: { kind: "ultraplan" } });
  }
  return {
    kind, title: subject, prompt: author_prompt, scope, acceptance, explorers, author_task_type,
    ...(requires ? { requires } : {}),
    ...(workflow.deliverables === undefined ? {} : { deliverables: workflow.deliverables.map(toDeliverable) }),
    ...(layout === undefined ? {} : { layout }),
    ...(coherence === undefined ? {} : { coherence }),
    ...(visual_review === undefined ? {} : { visual_review }),
    ...(explorer_roles === undefined ? {} : { explorer_roles }),
    ...(workflow.review_mode === undefined ? {} : { review_mode: workflow.review_mode }),
    ...(workflow.tier === undefined ? {} : { tier: workflow.tier }),
    ...tournamentOptions(workflow, "workflow"),
  };
}

/** Validates the lenient subtask list and fills defaults, so the planner always receives complete `PlanSubtaskInput` items. */
function toPlanSubtasks(subtasks: Array<z.infer<typeof SUBTASK_INPUT>> = [], workflow?: WorkflowSpec): PlanSubtaskInput[] {
  if (subtasks.length === 0 && workflow === undefined) {
    throw invalidInputError("Pass at least one subtask with id and task_type, or a workflow.", ["subtasks"], PREVIEW_EXAMPLE);
  }
  const missing = subtasks.flatMap((subtask, index) => [
    ...(subtask.id?.trim() ? [] : [`subtasks[${index}].id`]),
    ...(subtask.task_type?.trim() ? [] : [`subtasks[${index}].task_type`]),
  ]);
  if (missing.length > 0) {
    throw invalidInputError("Every subtask needs a non-empty id and task_type.", missing, PREVIEW_EXAMPLE);
  }
  return subtasks.map((subtask, index): PlanSubtaskInput => {
    const { id, title, task_type, mode, isolation, shards, override, depends_on, scope, acceptance, output, cwd_from, prompt } = subtask;
    if (shards !== undefined && (shards < 1 || shards > MAX_SHARDS)) {
      throw invalidInputError(`subtasks[${index}].shards must be an integer from 1 to ${MAX_SHARDS}.`, undefined, SHARDS_EXAMPLE);
    }
    // Only declared override keys reach the planner; the loose schema keeps typos solely so they can be reported.
    const overrideFields = { harness: override?.harness, model: override?.model, effort: override?.effort };
    const inputs = subtask.inputs?.map(({ from, part }, inputIndex) => {
      const path = `subtasks[${index}].inputs[${inputIndex}]`;
      if (!from?.trim() || part === undefined) {
        throw invalidInputError(`${path} needs a producer ID in from and an artifact part.`,
          [...(!from?.trim() ? [`${path}.from`] : []), ...(part === undefined ? [`${path}.part`] : [])]);
      }
      return { from, part };
    });
    if (subtask.delta_review !== undefined && typeof subtask.delta_review !== "boolean") {
      throw invalidInputError(`subtasks[${index}].delta_review must be the JSON boolean true or false.`, undefined, { delta_review: true });
    }
    if (subtask.optional !== undefined && typeof subtask.optional !== "boolean") {
      throw invalidInputError(`subtasks[${index}].optional must be the JSON boolean true or false.`, [`subtasks[${index}].optional`]);
    }
    const requires = toRequires(subtask.requires);
    return {
      id: id!, title: title?.trim() ? title : id!, task_type: task_type!,
      mode, isolation, shards, depends_on, scope, acceptance, output, inputs, cwd_from, prompt,
      ...(subtask.harness === undefined ? {} : { harness: subtask.harness }),
      ...(subtask.model === undefined ? {} : { model: subtask.model }),
      ...(subtask.effort === undefined ? {} : { effort: subtask.effort }),
      ...(subtask.optional === undefined ? {} : { optional: subtask.optional }),
      ...(subtask.complexity === undefined ? {} : { complexity: subtask.complexity }),
      ...(subtask.delta_review === undefined ? {} : { delta_review: subtask.delta_review }),
      ...(requires ? { requires } : {}),
      ...tournamentOptions(subtask, `subtasks[${index}]`),
      ...(Object.values(overrideFields).some((value) => value !== undefined) ? { override: overrideFields } : {}),
    };
  });
}

const LOG_FILE: Record<LogPart, string> = {
  summary: "result.md", stdout: "stdout.log", stderr: "stderr.log", diff: "diff.patch", files: "meta.json", checkpoint: "checkpoint.json",
};

const SHARDS_EXAMPLE = { subtasks: [{ id: "audit", task_type: "review", shards: 4 }] };
const LOGS_EXAMPLE = { job_id: "<job_id>", part: "summary" };
const CANCEL_EXAMPLE = { job_id: "<job_id>" };
const SKIP_EXAMPLE = { plan_id: "<plan_id>", subtask_id: "<subtask_id>", skip: true, reason: "<why it is skipped>" };
const REROUTE_EXAMPLE = { plan_id: "<plan_id>", subtask_id: "<subtask_id>", reroute: true, client_request_id: "<unique_id>" };
const STATUS_EXAMPLE = { job_ids: ["<job_id>"], until: "any_terminal" };
const LAUNCH_EXAMPLE = { plan_id: "<plan_id>", launch: "ready" };
const INTEGRATE_EXAMPLE = { action: "check", job_ids: ["<job_id>"] };

/** Merges `job_ids` and its `job_id` alias into one canonical list; blank IDs and two different lists are caller mistakes. */
function resolveJobIds(args: { job_ids?: string[]; job_id?: string[] }, example: Record<string, unknown>): string[] | undefined {
  const lists = [args.job_ids, args.job_id].filter((list): list is string[] => list !== undefined);
  if (lists.some((list) => list.some((id) => id.trim() === ""))) {
    throw invalidInputError("Job IDs must not be blank.", ["job_ids"], example);
  }
  if (lists.length === 2) {
    const [first, second] = lists.map((list) => new Set(list));
    if (first.size !== second.size || [...first].some((id) => !second.has(id))) {
      throw invalidInputError("job_ids and job_id list different jobs; pass only job_ids.", undefined, example);
    }
  }
  return lists[0];
}

function boundedIds(ids: readonly string[]): string[] {
  return ids.slice(0, MAX_INVALID_INPUT_ITEMS).map((id) => truncateUtf8(id, MAX_INVALID_INPUT_ITEM_CHARS).text);
}

/** Every requested job_id is unknown: an empty "terminal" reply would pass for success, so the call is rejected instead. */
function unknownJobIdsError(unknownJobIds: readonly string[]): StructuredError {
  return {
    code: "INVALID_INPUT",
    message: "None of the requested job_ids exist in this session. Check the IDs returned by orch_run.",
    retryable: false,
    failure_scope: "job",
    details: { unknown_job_ids: boundedIds(unknownJobIds), example: STATUS_EXAMPLE },
  };
}

function missingJob(jobId: string): StructuredError {
  return { code: "INTERNAL_ERROR", message: "Job not found.", retryable: false, details: { job_id: jobId } };
}

async function statIfPresent(path: string) {
  try {
    return await stat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return undefined;
  }
}

async function checkEmptyLog(runner: ToolDependencies["runner"], jobId: string, part: LogPart): Promise<void> {
  const job = runner.getJob(jobId);
  const directory = job?.log_path ?? join(getRunsDir(), jobId);
  const file = await statIfPresent(join(directory, LOG_FILE[part]));
  if (file?.isFile()) return;
  if (!job && !(await statIfPresent(directory))?.isDirectory()) throw missingJob(jobId);
  throw {
    code: "INTERNAL_ERROR",
    message: "Log part not found.",
    retryable: false,
    details: { job_id: jobId, part },
  } satisfies StructuredError;
}

export function registerOrchestratorTools(server: McpServer, deps: ToolDependencies): void {
  const { configManager, adapterRegistry, runner } = deps;

  const progressIntervalMs = deps.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const initialHoldCapMs = deps.initialHoldCapMs ?? DEFAULT_INITIAL_HOLD_CAP_MS;
  const maxHoldCapMs = Math.max(initialHoldCapMs, deps.maxHoldCapMs ?? DEFAULT_MAX_HOLD_CAP_MS);
  const settleMs = deps.settleMs ?? DEFAULT_SETTLE_MS;
  const worktreesDir = deps.worktreesDir ?? getWorktreesDir();
  // Outlives the runner's plan cache and its terminal-job pruning, so a retried client_request_id keeps meaning the same job.
  const runLedger = new RunIdempotencyLedger();
  // A staged ID can be applied without a plan ID. Keep the validated checkout available for that call.
  const stagedTargets = new Map<string, string>();
  const rampStepsMs = [
    initialHoldCapMs, ...INTERMEDIATE_HOLD_CAPS_MS.filter((step) => step > initialHoldCapMs && step < maxHoldCapMs), maxHoldCapMs,
  ];

  // Session-scoped self-calibration of how long one orch_status call may hold before the host gives up on it.
  interface ActiveHold { startedAt: number; controller: AbortController }
  const activeHolds = new Map<string, ActiveHold>();
  let learnedCapMs: number | undefined;
  let rampIndex = 0;
  let cleanLearnedCapStreak = 0;

  function explicitHoldCapMs(config: ConfigSnapshot): number {
    const fromEnv = Number.parseInt(process.env.ORCH_MCP_MAX_WAIT_MS ?? "", 10);
    const explicit = Number.isSafeInteger(fromEnv) && fromEnv > 0 ? fromEnv : config.defaults.mcp_max_wait_sec * 1_000;
    return explicit > 0 ? Math.min(maxHoldCapMs, Math.max(MIN_EXPLICIT_HOLD_CAP_MS, explicit)) : 0;
  }

  function holdCapMs(config: ConfigSnapshot, hasProgressToken: boolean): number {
    const explicit = explicitHoldCapMs(config);
    if (explicit > 0) return explicit;
    // Without a progress token the host's request timeout cannot be extended, so never exceed the safe default.
    if (!hasProgressToken) return Math.min(learnedCapMs ?? initialHoldCapMs, initialHoldCapMs);
    return Math.min(rampStepsMs[Math.min(rampIndex, rampStepsMs.length - 1)], learnedCapMs ?? maxHoldCapMs);
  }

  /** A hold that the host dropped after `elapsedMs` shows the host limit lies below it. */
  function learnHoldCap(elapsedMs: number): void {
    if (elapsedMs < HOLD_SAFETY_MARGIN_MS) return;
    learnedCapMs = Math.max(MIN_LEARNED_HOLD_CAP_MS,
      Math.min(learnedCapMs ?? maxHoldCapMs, elapsedMs - HOLD_SAFETY_MARGIN_MS));
    cleanLearnedCapStreak = 0;
  }

  /** Repeated clean holds at the learned cap show the host tolerates it, so a single stray cancel cannot pin the cap forever. */
  function noteCleanLearnedCapHold(): void {
    if (learnedCapMs === undefined) return;
    cleanLearnedCapStreak++;
    if (cleanLearnedCapStreak < CLEAN_STREAK_TO_RAISE_CAP) return;
    cleanLearnedCapStreak = 0;
    const raised = Math.floor(learnedCapMs * LEARNED_CAP_RECOVERY_FACTOR);
    learnedCapMs = raised >= maxHoldCapMs ? undefined : raised;
  }

  function beginHold(scopeKey: string): ActiveHold {
    const previous = activeHolds.get(scopeKey);
    if (previous) {
      // A new wait for the same scope means the host dropped the earlier request without cancelling it.
      learnHoldCap(performance.now() - previous.startedAt);
      previous.controller.abort(new Error("The orch_status wait was superseded by a newer request for the same scope."));
    }
    const hold: ActiveHold = { startedAt: performance.now(), controller: new AbortController() };
    activeHolds.set(scopeKey, hold);
    return hold;
  }

  function endHold(scopeKey: string, hold: ActiveHold): void {
    if (activeHolds.get(scopeKey) === hold) activeHolds.delete(scopeKey);
  }

  async function waitDetailed(options: WaitForStatusOptions): Promise<WaitForStatusResult> {
    if (runner.waitForStatusDetailed) return runner.waitForStatusDetailed(options);
    const startedAt = performance.now();
    const jobs = await runner.waitForStatus(options);
    const ids = jobs.map((job) => job.job_id);
    const terminal = jobs.filter(isTerminalJob);
    return {
      jobs, cursor: "", changedJobIds: terminal.map((job) => job.job_id),
      wakeReason: jobs.length > 0 && terminal.length === jobs.length ? "all_terminal" : terminal.length > 0 ? "terminal" : "deadline",
      heldMs: Math.round(performance.now() - startedAt), activity: runner.getJobActivity?.(ids) ?? {},
    };
  }

  /** Serves cached health instantly and probes only uncached harnesses, never waiting longer than the ceiling. */
  async function fallbackHealth(config: ConfigSnapshot): Promise<Record<string, HarnessHealth>> {
    const health: Record<string, HarnessHealth> = {};
    const uncached: Array<[string, HarnessConfig]> = [];
    for (const [id, harness] of Object.entries(config.harnesses)) {
      if (!harness.enabled) continue;
      const cached = adapterRegistry.getCachedHealth?.(id, harness);
      if (cached) health[id] = cached;
      else uncached.push([id, harness]);
    }
    if (uncached.length === 0) return health;
    let expired = false;
    let ceilingTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ceiling = new Promise<void>((resolve) => { ceilingTimer = setTimeout(resolve, HEALTH_PROBE_CEILING_MS); });
      // Starting each probe inside a promise turns a synchronous adapter throw into an ordinary rejection.
      const probes = uncached.map(([id, harness]) => Promise.resolve().then(() => adapterRegistry.probeHarness(id, harness)).then((probed) => {
        if (!expired) health[id] = probed;
      }, (cause: unknown) => {
        logger.warn("Could not probe harness for alternatives.", { harness: id, error: asStructuredError(cause) });
      }));
      await Promise.race([Promise.all(probes), ceiling]);
    } finally {
      expired = true;
      clearTimeout(ceilingTimer);
    }
    return health;
  }

  /**
   * Adds reroute suggestions and the live delegation state to failed jobs; also reports when delegation is exhausted.
   * `scope` decides which exclusions the top-level `delegation` honours: the first failed job's own plan ("job"),
   * one explicitly requested plan ("plan"), or none at all for a session-wide view ("session"). Each job's own
   * `error.delegation_state` always stays scoped to that job's plan.
   */
  async function enrichJobs(jobs: JobRecord[], config: ConfigSnapshot, scope: DelegationScope = { kind: "job" }): Promise<{
    jobs: JobRecord[]; delegation?: ReturnType<typeof exhaustedDelegation>;
  }> {
    const needsEnrichment = (job: JobRecord) => job.error?.delegation_state === undefined ||
      (job.error.code !== "TIMEOUT" && !job.error.suggested_alternatives?.length);
    const isFailed = (job: JobRecord) => (job.status === "failed" || job.status === "timed_out") && job.error;
    if (!jobs.some(isFailed)) return { jobs };
    const health = await fallbackHealth(config);
    let delegation: ReturnType<typeof exhaustedDelegation>;
    const enriched = jobs.map((job) => {
      if (!isFailed(job)) return job;
      delegation ??= exhaustedDelegation(topLevelDelegation(scope, job, config, runner, health));
      return needsEnrichment(job) ? { ...job, error: withAlternatives(job.error!, job, config, runner, health) } : job;
    });
    return { jobs: enriched, ...(delegation ? { delegation } : {}) };
  }

  /** The live job of a replayed request, held until it finishes unless the caller asked for async or its wait_ms ran out. */
  async function settleReplay(
    jobId: string, request: Pick<RunJobRequest, "async" | "wait_ms">, signal: AbortSignal,
  ): Promise<JobRecord | undefined> {
    const deadline = request.wait_ms === undefined ? undefined : performance.now() + request.wait_ms;
    for (;;) {
      const job = runner.getJob(jobId);
      if (!job || request.async === true || isTerminalJob(job)) return job;
      const remainingMs = deadline === undefined ? MAX_WAIT_MS : deadline - performance.now();
      if (remainingMs <= 0) return job;
      await waitDetailed({ jobIds: [jobId], waitMs: Math.min(remainingMs, MAX_WAIT_MS), until: "all_terminal", signal });
    }
  }

  /** Answers a repeated client_request_id with the original job, never a second run; a pruned job is described by its last snapshot. */
  async function replayRun(
    earlier: IdempotentRun, request: Pick<RunJobRequest, "async" | "wait_ms">, signal: AbortSignal, config: ConfigSnapshot,
    budget: ResponseBudget, ignored: object,
  ): Promise<CallToolResult> {
    const job = await settleReplay(earlier.jobId, request, signal);
    if (!job) {
      const hasError = "error" in earlier.snapshot;
      return budget.result({
        ...ignored, ...earlier.snapshot, job_pruned: true,
        warnings: ["The job record is no longer held in memory; this is its last known state. Read the final output with orch_logs."],
      }, hasError && request.async !== true);
    }
    const { jobs: [enriched], delegation } = await enrichJobs([job], config);
    const stillRunning = request.async !== true && !isTerminalJob(enriched);
    return budget.job(enriched, Boolean(job.error && (request.async !== true || job.started_at === undefined)), {
      ...ignored, ...(delegation ? { delegation } : {}),
      ...(stillRunning ? { next: { tool: "orch_status", args: { job_ids: [job.job_id], until: "any_terminal" } } } : {}),
    });
  }

  /**
   * Runs one tool call. Arguments the tool does not declare are reported back as `ignored_arguments`: the action puts them on
   * its success reply, and a failed reply carries them too because a mistyped argument name is the likely cause of the failure.
   */
  async function respond(
    rawArgs: Record<string, unknown>, knownKeys: readonly string[],
    action: (config: ConfigSnapshot, budget: ResponseBudget, ignored: object) => CallToolResult | Promise<CallToolResult>,
    byteCap = MAX_OUTPUT_BYTES, nestedArgs: readonly NestedArgs[] = [], keyHints?: Readonly<Record<string, string>>,
  ): Promise<CallToolResult> {
    const ignored = unknownArgsWarning(rawArgs, knownKeys, nestedArgs, keyHints) ?? {};
    let budget = new ResponseBudget(Math.min(DEFAULT_OUTPUT_BYTES, byteCap));
    try {
      const config = configManager.reloadIfChanged();
      budget = new ResponseBudget(Math.min(config.defaults.max_mcp_output_bytes, byteCap));
      return await action(config, budget, ignored);
    } catch (cause) {
      const error = asStructuredError(cause);
      if (error.code === "REVIEW_EXHAUSTED") return reviewExhaustedReply(budget, error, ignored);
      return budget.result({ ...ignored, error }, true);
    }
  }

  server.registerTool("orch_catalog", {
    description: "Inspect the live routing surface: ready harnesses and their execution/ecosystem envelopes, model cards (the pool plans route from), " +
      "available_roles, and role_floors (the minimum model tier each verdict role needs).",
    inputSchema: CATALOG_INPUT,
  }, (args) => respond(args, CATALOG_KEYS, async (config, budget, ignored) => {
    const brief = args.detail === "brief";
    const includeUnavailable = args.include_unavailable ?? !brief;
    const requestedRoles = catalogRoles(args.roles, args.top);
    const requestedModelIds = catalogModels(config, args.models);
    const limit = args.limit ?? (brief ? Number.POSITIVE_INFINITY : DEFAULT_FULL_CATALOG_LIMIT);
    // A harness filter only needs that harness probed; an unknown id falls back to probing everything.
    const onlyHarness = args.harness !== undefined && Object.hasOwn(config.harnesses, args.harness) ? args.harness : undefined;
    if (args.refresh_health) runner.clearRuntimeDegradations(onlyHarness);
    const health = await probeHarnesses(config, adapterRegistry, args.refresh_health, onlyHarness);
    // The brief view is capped at BRIEF_CATALOG_BYTES (one more field per harness overflows it), so only the full view carries limits.
    if (!brief) {
      const concurrency = await resolveConcurrencyByHarness(config, Object.keys(health), { refresh: args.refresh_health });
      for (const [id, info] of Object.entries(concurrency)) health[id] = { ...health[id], concurrency: info };
    }
    for (const entry of runner.getRuntimeDegradations()) {
      const probe = health[entry.harness];
      if (!probe) continue;
      const warning = `${entry.model ?? entry.harness}: ${entry.code} (${entry.raw_error.slice(0, 120)}), until ${entry.expires_at}.`;
      health[entry.harness] = { ...probe, runtime_warning: [probe.runtime_warning, warning].filter(Boolean).join(" ") };
    }
    const search = args.search?.trim().toLowerCase();
    const matchesTask = args.task_type?.trim() ? taskMatcher(config, args.task_type) : undefined;
    const matched: CatalogEntry[] = Object.entries(config.models).flatMap(([id, model]) => {
      const harnessReady = isReady(health[model.harness]);
      if ((args.harness && model.harness !== args.harness) || (args.tier && model.tier !== args.tier) ||
          (!includeUnavailable && (!model.enabled || !harnessReady)) ||
          (requestedModelIds && !requestedModelIds.includes(id)) ||
          (matchesTask && !matchesTask(id, model)) ||
          (search && ![id, model.display_name, model.harness, config.harnesses[model.harness]?.display_name ?? "",
            ...model.strengths, ...model.best_for].some((field) => field.toLowerCase().includes(search)))) return [];
      return [{ id, model, harnessReady }];
    });
    const entries = catalogEntryOrder(matched, requestedRoles, requestedModelIds, args.top, (roleId) => rankPoolCandidates({
      config, roleId, mode: defaultModeForRole(roleId), health, filters: { runtimeDegradations: runner.getRuntimeDegradations() },
      requireReady: !includeUnavailable,
    }).map((candidate) => candidate.modelId));
    // A caller who names models gets their full cards even from the brief view; the table would only repeat what the cards say.
    const briefCards = brief && requestedModelIds !== undefined;
    const richCard = (entry: CatalogEntry) => catalogModelCard(entry.id, entry.model, config, entry.harnessReady, false);
    const fullCards = (trim: boolean) => (page: CatalogEntry[]) => ({
      models: page.map((entry) => trim ? withoutKeys(richCard(entry), TRIMMABLE_MODEL_PROSE) : richCard(entry)),
    });
    const briefFields = (page: CatalogEntry[]) => briefCards ? { cards: page.map(richCard) } : briefPool(page, config);
    // A retired preset argument is accepted and reported, never answered with a preset map.
    const deprecation = legacyPresetDeprecation(args, ["preset", "include_preset_roles"]);
    // A lookup of named models only needs the harnesses those models run on.
    const briefHarnessIds = briefCards ? new Set(entries.map((entry) => entry.model.harness)) : undefined;
    const briefRows = (tier: BriefTier) => Object.values(health)
      .filter((entry) => (includeUnavailable || isReady(entry)) && (briefHarnessIds === undefined || briefHarnessIds.has(entry.harness)))
      .map((entry) => briefHarness(entry, Object.hasOwn(config.harnesses, entry.harness) ? config.harnesses[entry.harness] : undefined, tier,
        rowEcosystemEnvelopes(entry, config, adapterRegistry)));
    const harnessRows = (includeEcosystem = true): object[] => catalogHarnesses(health, includeUnavailable, config, adapterRegistry, onlyHarness, includeEcosystem);
    const unavailable = brief && !includeUnavailable
      ? Object.values(health).filter((entry) => !isReady(entry) && (briefHarnessIds === undefined || briefHarnessIds.has(entry.harness)))
        .map((entry) => entry.harness) : [];
    const oversizedPages = new WeakSet<object>();
    /** How many models the last page built by `respondWith` carried and left out (set by its final payload build). */
    let lastPage = { returned: 0, omitted: 0 };
    const respondWith = (
      harnesses: object[], note: object = {},
      pageFields: (page: CatalogEntry[]) => object = brief ? briefFields : fullCards(false), slimMetadata = false, withAvailableRoles = true,
    ): CallToolResult => budget.list(entries.slice(args.offset, args.offset + limit), (page) => {
      const omitted = Math.max(0, entries.length - args.offset - page.length);
      lastPage = { returned: page.length, omitted };
      if (omitted > 0 && page.length === 0) {
        // An unchanged next_offset would make clients fetch the same empty page forever.
        const oversized = { ...OVERSIZED_ERROR, message: brief
          ? 'Filter by harness or model, or use detail: "full" to fit a model card.'
          : "Filter by harness or model, or raise max_mcp_output_bytes, to fit a model card." };
        oversizedPages.add(oversized);
        throw oversized;
      }
      return {
        ...ignored,
        ...(deprecation ? { deprecations: [deprecation] } : {}),
        ...(slimMetadata ? {} : { catalog_path: configManager.defaultPath, user_config_path: configManager.userPath }),
        revision: config.revision,
        ...(slimMetadata ? slimConfigWarnings(config.config_warnings) : { config_warnings: config.config_warnings }),
        // Present only for an old user config that still carries retired preset keys: a notice, never a warning.
        ...configDeprecationNote(config.config_deprecations, slimMetadata),
        stale_after_days: config.defaults.stale_after_days,
        harnesses,
        ...note,
        ...(slimMetadata ? { metadata_trimmed: METADATA_TRIMMED_HINT } : {}),
        ...(brief ? {
          unavailable_harnesses: unavailable,
          total: entries.length, returned: page.length, offset: args.offset, truncated: omitted > 0,
          ...(slimMetadata ? {} : { hint: BRIEF_CATALOG_HINT }),
        } : {}),
        ...pageFields(page),
        omitted_models: omitted,
        ...(omitted > 0 ? { next_offset: args.offset + page.length } : {}),
        ...(!brief || withAvailableRoles ? { available_roles: Object.keys(ROLES) } : {}),
        role_floors: ROLE_FLOORS,
      };
    });
    /**
     * Pages from the richest to the leanest. Brief: the brief tiers (`eco` and its legend survive every tier but `bare`, and
     * the page's optional metadata goes from `slim` on, before `eco` ever does).
     * Full: every row keeps `ecosystem_envelopes`, stubs included; the optional probe diagnostics (`binary_path`, `note`, `config_files`, `warnings`, `reason`) and the model card prose
     * go while `version` and the cooldown note are clipped, then `version` goes and the note is cut to a stub, then the config
     * paths go and the config warnings are clipped, and only when even that leaves no room for one model card are the
     * ecosystem tables dropped (the page says so).
     */
    if (brief) {
      /**
       * The brief page is the richest one that still carries every model the caller asked for (the page's `limit`, else all of
       * them): `available_roles` goes first, then the heavier harness facts, then the page metadata. When even the leanest
       * eco-preserving page cannot hold them all, the richest page that holds the most models wins, so the table pages
       * onward through `next_offset`; only a page with no room for one model drops the `eco` codes too.
       */
      const plans = [
        { tier: "standard" as BriefTier, availableRoles: true },
        ...BRIEF_TIERS.filter((tier) => tier !== "bare").map((tier) => ({ tier, availableRoles: false })),
      ];
      const buildBriefPage = ({ tier, availableRoles }: { tier: BriefTier; availableRoles: boolean }): CallToolResult => {
        const trimmed = tier === "slim" || tier === "bare";
        const note = tier === "bare" ? {} : { eco_legend: ECO_LEGEND };
        return respondWith(briefRows(tier), note, briefFields, trimmed, availableRoles);
      };
      const wanted = Math.max(0, Math.min(limit, entries.length - args.offset));
      let best: { result: CallToolResult; returned: number } | undefined;
      for (const plan of plans) {
        let result: CallToolResult;
        try {
          result = buildBriefPage(plan);
        } catch (cause) {
          // No room for even one model on this page: try the next, leaner one.
          if (typeof cause !== "object" || cause === null || !oversizedPages.has(cause)) throw cause;
          continue;
        }
        if (result.isError) continue;
        if (lastPage.returned >= wanted) return result;
        if (best === undefined || lastPage.returned > best.returned) best = { result, returned: lastPage.returned };
      }
      return best?.result ?? buildBriefPage({ tier: "bare", availableRoles: false });
    }
    const trimmedModels = fullCards(true);
    const attempts: Array<() => CallToolResult> = [
        () => respondWith(harnessRows()),
        ...[false, true].map((lean) => () => respondWith(harnessRows().map((row) => trimRowDiagnostics(row, lean)), {
          diagnostics_trimmed: DIAGNOSTICS_TRIMMED_HINT,
        }, trimmedModels)),
        // Long config paths and warnings go before dropping the ecosystem tables.
        () => respondWith(harnessRows().map((row) => trimRowDiagnostics(row, true)), {
          diagnostics_trimmed: DIAGNOSTICS_TRIMMED_HINT,
        }, trimmedModels, true),
        () => respondWith(harnessRows(false).map((row) => trimRowDiagnostics(row, true)), {
          ecosystem_envelopes_omitted: ECOSYSTEM_OMITTED_HINT, diagnostics_trimmed: DIAGNOSTICS_TRIMMED_HINT,
        }, trimmedModels, true),
      ];
    // A lookup of named models wants every card on the page: it keeps leaning while cards were cut, and the page with the most wins.
    const wantedCards = requestedModelIds === undefined ? 0 : Math.max(0, Math.min(limit, entries.length - args.offset));
    let last: CallToolResult | undefined;
    let best: { result: CallToolResult; returned: number } | undefined;
    for (const [index, attempt] of attempts.entries()) {
      const final = index === attempts.length - 1;
      try {
        last = attempt();
        if (!last.isError && lastPage.returned < wantedCards) {
          if (best === undefined || lastPage.returned > best.returned) best = { result: last, returned: lastPage.returned };
          if (final) return best.result;
          continue;
        }
        // Empty pages (no search hits or offset past the end) return an oversized error result instead of throwing; compact too.
        if (!last.isError || final) return last.isError && best ? best.result : last;
      } catch (cause) {
        // With every harness ready the richer rows can leave no room for one model card; try the next, leaner page.
        if (typeof cause !== "object" || cause === null || !oversizedPages.has(cause)) throw cause;
        if (final && best === undefined) throw cause;
      }
    }
    return best?.result ?? last!;
  }, args.detail === "brief" ? BRIEF_CATALOG_BYTES : DEFAULT_OUTPUT_BYTES));

  server.registerTool("orch_plan_preview", {
    description: "Validate a concrete task plan: probe harness readiness and execution envelopes, route each subtask (its own harness/model/effort, " +
      "then routes[role], then the model pool), check role quality floors and vendor independence, and save a plan_id for orch_run.",
    inputSchema: PLAN_PREVIEW_INPUT,
  }, (args) => respond(args, PLAN_PREVIEW_KEYS, async (config, budget, ignored) => {
    const contextId = normalizeContextId(args.context_id);
    const workflow = toWorkflow(args.workflow);
    const subtasks = toPlanSubtasks(args.subtasks, workflow);
    try {
      if (args.refresh_health) runner.clearRuntimeDegradations();
      const [healthByHarness, cwd] = await Promise.all([
        probeHarnesses(config, adapterRegistry, args.refresh_health),
        args.cwd === undefined ? undefined : validateCwd(args.cwd),
      ]);
      const concurrencyByHarness = await resolveConcurrencyByHarness(config, Object.keys(config.harnesses),
        { refresh: args.refresh_health, ...(cwd ? { cwd: cwd.realCwd } : {}) });
      const locale = args.locale ?? config.defaults.locale ?? "en";
      const liveConcurrency = cwd ? liveConcurrencyFor(runner, config, cwd, contextId, worktreesDir) : undefined;
      const runtimeDegradations = runner.getRuntimeDegradations();
      const preview = buildPlanPreview({ config, healthByHarness, subtasks, workflow, auto_advance: args.auto_advance,
        preset: args.preset, include_preset_roles: args.include_preset_roles, locale, cwdDirty: cwd?.isDirty, ...(cwd ? { cwd: cwd.realCwd } : {}),
        // Forwarded whole: the planner refuses an unknown role, two keys for one role, an unknown model and a harness mismatch.
        ...(args.routes === undefined || args.routes === null ? {} : { routes: args.routes as Record<string, PlanRouteInput> }),
        excludeHarnesses: args.exclude_harnesses, excludeModels: args.exclude_models, runtimeDegradations,
        host_vendor: args.host_vendor, intent: args.intent, concurrencyByHarness,
        // Forwarded whole: the planner refuses an unknown or out-of-range limit and anything wider than the operator's caps.
        ...(args.budget === undefined ? {} : { budget: args.budget }),
        ...(args.kill_after_consecutive_failures === undefined ? {} : { kill_after_consecutive_failures: args.kill_after_consecutive_failures }),
        ...(liveConcurrency ? { liveConcurrency } : {}) });
      // `native_subagents` is a runtime control the planner does not know: it is attached to the saved items by subtask ID
      // (a sharded subtask's `<id>#n` shards inherit it) and read back by the runner when each job is admitted.
      const nativeOverrides = new Map((args.subtasks ?? []).flatMap((subtask) =>
        subtask.id !== undefined && subtask.native_subagents !== undefined ? [[subtask.id, subtask.native_subagents] as const] : []));
      // A Best-of-N tournament expands one requested subtask into candidates and judges that carry its ID as `tournament_group`:
      // they inherit the requested subtask's override too, so a bare continuation of a saved candidate keeps it.
      const withNativeSubagents = <T extends { id: string; tournament_group?: string }>(item: T): T & { native_subagents?: (typeof NATIVE_SUBAGENT_OVERRIDES)[number] } => {
        const override = nativeOverrides.get(item.id) ?? nativeOverrides.get(item.id.replace(/#\d+$/, "")) ??
          (item.tournament_group === undefined ? undefined : nativeOverrides.get(item.tournament_group));
        return override === undefined ? item : { ...item, native_subagents: override };
      };
      const plan = { ...preview, locale, cwd: cwd?.realCwd ?? null, git_dirty: cwd?.isDirty ?? null,
        ...(nativeOverrides.size > 0 ? { items: preview.items.map(withNativeSubagents) } : {}),
        ...(contextId === undefined ? {} : { context_id: contextId }),
        expires_at: new Date(Date.parse(preview.created_at) + PLAN_TTL_MS).toISOString() };
      // Effective readiness: use the planner's model-adjusted health (e.g. Pi provider overrides), plus exclusions and active cooldowns.
      const rowReady = (item: PlanPreviewResult["items"][number]): boolean => {
        const probeReady = item.harness_installed !== undefined
          ? Boolean(config.harnesses[item.harness]?.enabled && item.harness_installed && item.harness_auth_status !== "unauthenticated")
          : isReady(healthByHarness[item.harness]);
        return probeReady
          && !plan.exclude_harnesses?.includes(item.harness) && !plan.exclude_models?.includes(item.model)
          && !runtimeDegradations.some((entry) => Date.parse(entry.expires_at) > Date.now() && entry.harness === item.harness
            && (entry.scope === "harness" || entry.model === item.model));
      };
      const items = plan.items.map((item) => {
        const { id, title, task_type: role, mode, isolation, harness, harness_installed, model, effort, native_effort, tier,
          cost_tier, selection_source, warnings, alternatives, wave, depends_on, scope, acceptance, output, inputs, evidence_only_inputs,
          cwd_from, prompt, tournament_group, candidate_index, is_judge, judge_candidates, judge_permutation,
          execution_envelope, requires, launchable, blocked_reason, missing_capabilities, suggested_slicing, approach_angle, role_floor,
          optional, peer_group } = item;
        const { native_subagents } = item as { native_subagents?: string };
        return { id, title, role, wave, depends_on, scope, acceptance, output, inputs, cwd_from, prompt,
          ...(evidence_only_inputs === undefined ? {} : { evidence_only_inputs }),
          tournament_group, candidate_index, is_judge, judge_candidates, judge_permutation,
          ...(approach_angle === undefined ? {} : { approach_angle }),
          ...(optional === undefined ? {} : { optional }),
          ...(peer_group === undefined ? {} : { peer_group }),
          mode, isolation, harness, harness_installed, harness_ready: rowReady(item),
          model, effort, tier, cost_tier, selection_source, execution_envelope, requires, launchable, blocked_reason, missing_capabilities,
          // Kept by every compact step (only alternatives, prompt and slicing are shed): a breach must stay visible.
          ...(role_floor === undefined ? {} : { role_floor }),
          ...(native_effort === undefined ? {} : { native_effort }),
          ...(suggested_slicing === undefined ? {} : { suggested_slicing }),
          ...(native_subagents === undefined ? {} : { native_subagents }),
          reason: item.pros, warnings, ...(warnings.length ? { alternatives } : {}) };
      });
      const peerWarnings = plan.warnings.filter((warning) => PEER_WARNING.test(warning));
      // A retired `preset` argument is reported at every compaction step: it is tiny and tells the caller the argument did nothing.
      const deprecationNote = plan.deprecations === undefined ? {} : { deprecations: plan.deprecations };
      // Retired preset keys still in the user config: reported in the reply only (never saved with the plan), and in a
      // shorter form by the steps that shed detail.
      const configNote = configDeprecationNote(config.config_deprecations);
      const slimConfigNote = configDeprecationNote(config.config_deprecations, true);
      if (!preview.launchable && preview.blocked_reason === "CAPABILITY_MISMATCH") {
        // Plan-local: delegation itself is fine, so no hard stop. The plan is not saved; fix the rows and preview again.
        const blockedRows = items.filter((item) => item.blocked_reason === "CAPABILITY_MISMATCH");
        const floorBlocked = blockedRows.some((row) => row.missing_capabilities?.some((missing) => missing.startsWith("role_floor: ")));
        const policyBlocked = blockedRows.some((row) => row.missing_capabilities?.some((missing) => missing.startsWith("policy:")));
        const error: StructuredError = {
          code: "CAPABILITY_MISMATCH",
          message: `${blockedRows.length} subtask(s) need access their harness cannot give` +
            (floorBlocked ? " or route below their role's quality floor (defaults.enforce_role_floors)" : "") +
            (policyBlocked
              ? " or fall outside the operator routing policy (defaults.allowed_models, allowed_vendors, max_cost_tier, max_effort)"
              : "") +
            ` (${blockedRows.map((row) => row.id).join(", ")}). ` +
            "Drop the incompatible override, pick a harness whose execution envelope fits" +
            (floorBlocked ? " or a model that meets the role floor" : "") +
            (policyBlocked ? " or a model the operator policy allows" : "") + " (see each row's warnings and alternatives), " +
            "or stage copies inside cwd / pass excerpts via inputs. This is not a delegation outage.",
          retryable: false, failure_scope: "harness", safe_to_reroute: false,
          details: { subtasks: blockedRows.map(({ id, harness, model, missing_capabilities }) => ({ id, harness, model, missing: missing_capabilities })) },
        };
        const stub = { plan_id: null, launchable: false, delegation_status: preview.delegation_status, blocked_reason: "CAPABILITY_MISMATCH" as const };
        const peerNote = peerWarnings.length > 0 ? { warnings: peerWarnings } : {};
        const { markdown_table: _table, ...withoutTable } = plan;
        return budget.firstFitting([
          { ...withoutTable, ...ignored, ...configNote, ...stub, error, items },
          { ...stub, ...ignored, ...deprecationNote, ...configNote, warnings: preview.warnings, error, items: items.map(({ alternatives: _alternatives, prompt: _prompt, ...row }) => row) },
          { ...stub, ...peerNote, ...deprecationNote, ...slimConfigNote, error },
          { ...stub, ...deprecationNote, ...slimConfigNote, error },
          { ...stub, error: { code: error.code, message: error.message, retryable: false } },
          { ...stub, error: { code: error.code, message: "Subtask requires unsupported access.", retryable: false } },
          { ...stub, error: { code: error.code, retryable: false } },
        ], true);
      }
      if (!preview.launchable) {
        // Never save an unlaunchable plan: a stale plan_id must not tempt the host into running subtasks anyway.
        const retryable = Boolean(preview.earliest_retry_at);
        const retryAt = preview.earliest_retry_at ? { earliest_retry_at: preview.earliest_retry_at } : {};
        const core = exhaustedPlanCore(retryable, EXHAUSTED_MESSAGE);
        const withDetails = (blocked: boolean) => ({
          ...core, error: { ...core.error, details: { ...(blocked ? { blocked_by_harness: preview.blocked_by_harness } : {}), ...retryAt } },
        });
        // Degrade stepwise; the hard-stop fields survive every step so a tight budget never hides the stop signal.
        return budget.firstFitting([
          { ...plan, ...configNote, ...withDetails(true), items },
          { ...core, ...withDetails(true), ...deprecationNote, ...slimConfigNote, blocked_by_harness: preview.blocked_by_harness, ...retryAt },
          { ...withDetails(false), ...retryAt },
          exhaustedPlanCore(retryable, EXHAUSTED_SHORT_MESSAGE),
        ], true);
      }
      // A large plan sheds optional detail stepwise instead of failing, so a launchable plan is never lost to its byte budget.
      const { markdown_table: _table, ...withoutTable } = plan;
      // Peer diagnostics are plan-level only, so the leaner steps keep them while shedding the per-row warning list.
      const { warnings: _warnings, ...rest } = withoutTable;
      const withoutWarnings = peerWarnings.length > 0 ? { ...rest, warnings: peerWarnings } : rest;
      const bareItems = items.map(({ alternatives: _alternatives, ...item }) => item);
      const shortItems = bareItems.map(({ prompt, suggested_slicing: _slicing, ...item }) => ({ ...item, ...(prompt === undefined ? {} : { prompt_stored: true }) }));
      // The built-in latency estimate (`wave_floor_p50`) is advisory: the last compact step sheds it so it can never be what makes a
      // launchable preview not fit (full responses keep it).
      // `deprecations` lives on `plan`, so every step below keeps it.
      const { wave_floor_p50: _waveFloors, ...withoutLatency } = withoutWarnings;
      const result = budget.firstFitting([
        { ...plan, ...ignored, ...configNote, items },
        { ...withoutTable, ...ignored, ...configNote, items },
        { ...withoutWarnings, ...ignored, ...configNote, items },
        { ...withoutWarnings, ...ignored, ...slimConfigNote, items: bareItems },
        { ...withoutWarnings, ...ignored, ...slimConfigNote, items: shortItems },
        { ...withoutLatency, ...ignored, ...slimConfigNote, items: shortItems },
      ]);
      if (!result.isError) {
        if (runner.savePlanDurable) await runner.savePlanDurable(plan);
        else runner.savePlan(plan);
      }
      return result;
    } catch (cause) {
      if (cause instanceof PlanPreviewError && cause.structured.code === "DELEGATION_UNAVAILABLE") {
        // A thrown hard stop must survive any byte budget, so it degrades to the compact core instead of an oversized error.
        return budget.firstFitting([
          { ...ignored, ...exhaustedPlanCore(false, EXHAUSTED_SHORT_MESSAGE), error: cause.structured },
          { ...exhaustedPlanCore(false, EXHAUSTED_SHORT_MESSAGE), error: cause.structured },
          exhaustedPlanCore(false, EXHAUSTED_SHORT_MESSAGE),
        ], true);
      }
      if (cause instanceof PlanPreviewError) return budget.result({ ...ignored, error: cause.structured }, true);
      throw cause;
    }
  }, MAX_OUTPUT_BYTES, previewNestedArgs(args)));

  server.registerTool("orch_run", {
    description: "Run one subtask via a CLI harness or launch ready plan nodes in a batch. Omit timeout_sec: active streaming jobs are extended automatically and stalled ones " +
      "are stopped as idle. " +
      "On TIMEOUT branch on error.timeout_kind (soft | idle | hard | loop) and prefer error.resume.",
    inputSchema: RUN_INPUT,
  }, (args, extra) => respond(args, RUN_KEYS, async (config, budget, ignored) => {
    // One clock for the whole call: plan reads, admission, the wait for the job and a replayed job's wait all share it.
    const callStartedAt = performance.now();
    // `wait` is the inverse of `async`. A conflict is refused before anything is launched, a batch launch included.
    if (args.async !== undefined && args.wait !== undefined && args.async === args.wait) {
      throw invalidInputError("async and wait conflict: use async: true (or wait: false) to return immediately, or omit one.", ["async", "wait"]);
    }
    const requestedAsync = args.async ?? (args.wait === undefined ? undefined : !args.wait);
    if (args.launch === "ready") {
      if (requestedAsync === false) {
        throw invalidInputError("launch: \"ready\" starts the ready nodes and returns at once: it cannot wait for them. " +
          "Remove wait: true / async: false, then follow the launched jobs with orch_status.", ["async", "wait"], LAUNCH_EXAMPLE);
      }
      if (args.plan_id === undefined) throw invalidInputError("plan_id is required for a ready launch.", ["plan_id"], LAUNCH_EXAMPLE);
      if (args.reroute === true) {
        throw invalidInputError("reroute: true reroutes one failed subtask and cannot be combined with launch: \"ready\". " +
          "Pass plan_id, subtask_id and client_request_id without launch.", ["reroute"], REROUTE_EXAMPLE);
      }
      if (args.requires !== undefined) {
        throw invalidInputError("requires cannot be passed with launch: \"ready\": a batch launch runs saved subtasks, whose own requires apply. " +
          "Set requires on the subtask in orch_plan_preview.", ["requires"], LAUNCH_EXAMPLE);
      }
      if (!runner.launchReady) throw new Error("This runner does not support ready launches.");
      // The caller's MCP tightening applies to every launched node, checked against all of them before any starts.
      let batch: Awaited<ReturnType<NonNullable<typeof runner.launchReady>>>;
      try {
        batch = await runner.launchReady(args.plan_id, {
          cwd: args.cwd, client_request_id_prefix: args.client_request_id,
          ...(args.inherit_mcp !== undefined ? { inherit_mcp: args.inherit_mcp } : {}),
          ...(args.mcp_allowlist !== undefined ? { mcp_allowlist: args.mcp_allowlist } : {}),
        });
      } catch (cause) {
        // A halted plan or an exhausted budget is typed at every response budget, exactly like a single run's refusal.
        const original = asStructuredError(cause);
        if (PLAN_STOP_CODES.has(original.code)) return planStopReply(budget, original, ignored);
        throw cause;
      }
      const { plan_id, launched, skipped } = batch;
      const header = { plan_id, launch: "ready" as const };
      return budget.firstFitting([
        { ...ignored, ...header, launched: launched.map((job) => jobSummary(job)), skipped },
        { ...ignored, ...header, launched: launched.map((job) => tightJobSummary(job, {})), skipped },
        { ...header, launched_count: launched.length, skipped_count: skipped.length, truncated: true },
      ]);
    }
    // The loose input schema keeps unknown keys; only declared arguments may reach the runner.
    const { launch: _launch, requires: rawRequires, wait: waitAlias, ...picked } = pickKnown(args, RUN_KEYS);
    // `wait` is the inverse of `async`: it is folded into `async` here and never reaches the runner or the fingerprint.
    if (picked.async === undefined && waitAlias !== undefined) picked.async = !waitAlias;
    // Refused before any plan lookup or reroute work; the runner checks again for every other admission path.
    assertSystemContextFits(picked.system_context);
    const callerRequires = toRequires(rawRequires);
    const request = { ...picked, ...(callerRequires ? { requires: callerRequires } : {}) };
    const rawFingerprint = runFingerprint(request);
    // A synchronous wait never outlives the host's request timeout: the job keeps running and the reply reports it as running.
    // orch_run sends no progress heartbeat, so a progress token never extends the host's timeout: the cap is never the ramped one.
    const capMs = holdCapMs(config, false);
    const effectiveWaitMs = request.wait_ms === undefined ? capMs : Math.min(request.wait_ms, capMs);
    // ONE deadline for the synchronous call, started before the first lookup: the saved plan lookup, the pre-queue admission, the
    // runner's admission, its wait for the job and a replayed job's wait all draw from it, so the time they take is never given back.
    const runStartedAt = performance.now();
    const runDeadline = runStartedAt + effectiveWaitMs;
    /** A synchronous call gets what is left of the deadline; an async call returns at once, so its wait_ms stays the caller's own. */
    const waitBudget = (): { wait_ms?: number } =>
      request.async === true ? {} : { wait_ms: Math.max(0, Math.ceil(runDeadline - performance.now())) };
    /** The host dropped the call before the cap: its limit lies below the time held, so later calls cap lower. */
    const learnFromAbort = (): void => {
      if (extra.signal.aborted) learnHoldCap(performance.now() - callStartedAt);
    };
    // The saved subtask's requires are part of the call, so they are hydrated before the fingerprint: an explicit copy
    // (including non-canonical forms like duplicate paths) and an omitted one deduplicate alike. A host that drops the call
    // during this lookup taught us its limit just like one that drops it later: the lookup is raced against the drop, so the
    // limit is learned and the call ends at the moment the host gives up, not whenever a slow lookup finally returns.
    let savedRequires: Awaited<ReturnType<typeof savedSubtaskRequires>>;
    try {
      savedRequires = await raceAbort(savedSubtaskRequires(runner, request, config.defaults.require_plan_id), extra.signal, learnFromAbort);
    } catch (cause) {
      learnFromAbort();
      throw cause;
    }
    if (request.requires !== undefined && savedRequires.found) {
      if (request.mode === "write") {
        throw invalidInputError("requires applies to readonly runs only: a write run is confined to its worktree by its sandbox. " +
          'Use mode "readonly", or remove requires.', ["requires"]);
      }
      const effectiveCwd = request.cwd?.trim() || savedRequires.cwd;
      if (!requirementsMatchSaved(request.requires, savedRequires.requires, effectiveCwd, { keepPathsInsideCwd: savedRequires.keepPathsInsideCwd })) {
        throw invalidInputError("requires cannot be changed or added on a run of a saved plan subtask. Run a new orch_plan_preview with the " +
          "requires you need, then run that plan's subtask.", ["requires"]);
      }
    }
    if (savedRequires.found && request.mode !== "write") {
      if (savedRequires.requires) request.requires = savedRequires.requires;
      else delete request.requires;
    }
    // A blank ID is left for the runner to reject; any other one is answered from the ledger before the plan is even looked up.
    const clientRequestId = request.client_request_id?.trim() ? request.client_request_id : undefined;
    // When the parent or plan has already been pruned from memory, still normalize equivalent non-canonical `requires`
    // against the remembered ledger context so an equivalent retry hits the ledger instead of failing with a mismatch.
    if (!savedRequires.found && clientRequestId !== undefined && request.requires !== undefined) {
      const priorContext = runLedger.peek(clientRequestId)?.requiresContext;
      if (priorContext) {
        const effectiveCwd = request.cwd?.trim() || priorContext.cwd;
        try {
          if (requirementsMatchSaved(request.requires, priorContext.requires, effectiveCwd,
            { keepPathsInsideCwd: priorContext.keepPathsInsideCwd })) {
            if (priorContext.requires) request.requires = priorContext.requires;
            else delete request.requires;
          }
        } catch {
          // Malformed requires falls through so normal input validation reports INVALID_INPUT.
        }
      }
    }
    const fingerprint = runFingerprint(request);
    const earlier = clientRequestId === undefined ? undefined : runLedger.find(clientRequestId, fingerprint);
    if (earlier) {
      try {
        return await replayRun(earlier, { ...request, ...waitBudget() }, extra.signal, config, budget, ignored);
      } catch (cause) {
        learnFromAbort();
        throw cause;
      }
    }
    const mcpRequest = canonicalMcpRequest(request);
    let job: JobRecord;
    try {
      // The runner may have pruned the job (and its own record of the ID) while this ledger still remembers it: a changed
      // payload is then refused here, before the runner could start a fresh job under the reused ID.
      if (clientRequestId !== undefined &&
          runLedger.conflicts(clientRequestId, fingerprint, mcpRequest, (jobId) => runner.getJob(jobId) !== undefined)) {
        const mcpChanged = runLedger.peek(clientRequestId)?.mcpRequest !== mcpRequest;
        throw { code: "IDEMPOTENCY_CONFLICT", retryable: false, message: "The client request ID already exists with a different payload" +
          `${mcpChanged ? " (inherit_mcp or mcp_allowlist changed)" : ""}. Use a new client_request_id for a different call.` };
      }
      let plan = request.plan_id === undefined ? undefined : runner.getPlan(request.plan_id);
      if (request.plan_id !== undefined && plan === undefined) {
        const persisted = await raceAbort(Promise.resolve(runner.getPersistedPlan?.(request.plan_id)), extra.signal, learnFromAbort);
        if (persisted && request.cwd_from !== undefined) plan = runner.getPlan(request.plan_id);
      }
      if (request.cwd_from !== undefined) {
        const plannedItem = plan?.items.find(({ id }) => id === request.subtask_id);
        if (plannedItem?.cwd_from !== request.cwd_from) {
          throw invalidInputError("cwd_from must match the saved subtask's cwd_from. Set it on the subtask in orch_plan_preview.");
        }
      }
      // The runner hydrates stored prompts and blind judge prompts before checking for a missing prompt.
      // The host may drop the call while the job runs: the live job is then kept (found again by client_request_id), not cancelled.
      job = await runner.run({ ...request, ...waitBudget(), signal: extra.signal, detachOnAbort: true });
    } catch (cause) {
      learnFromAbort();
      const original = asStructuredError(cause);
      const scope = original.failure_scope ?? defaultFailureScope(original.code);
      const error = { ...original, failure_scope: scope, safe_to_reroute: !extra.signal.aborted && REROUTABLE_ADMISSION_ERRORS.has(original.code),
        raw_error: original.raw_error || original.stderr_tail?.trim() || original.message };
      // A capability refusal is already typed and plan-local: its alternatives were filtered by the runner, so nothing is probed or
      // re-derived here, and no delegation-wide state is attached to it.
      if (error.code === "CAPABILITY_MISMATCH") return budget.firstFitting(capabilityMismatchPayloads(error, ignored), true);
      // An exhausted review lineage is typed at every budget: full packet, compact packet, then the minimal stub.
      if (error.code === "REVIEW_EXHAUSTED") return reviewExhaustedReply(budget, error, ignored);
      // A plan that ran out of budget or was halted by its circuit breaker is the user's decision, not a harness problem: no
      // alternatives, no reroute, and `details.next_step` ("ask_user") survives every budget step.
      if (PLAN_STOP_CODES.has(original.code)) return planStopReply(budget, original, ignored);
      if (scope === "job" || error.suggested_alternatives?.length) {
        return budget.result({ ...ignored, error: { ...error, ...errorSummary(error) } }, true);
      }
      const health = await fallbackHealth(config);
      const enriched = withAlternatives(error, request, config, runner, health);
      const delegation = exhaustedDelegation(delegationFor(request, config, runner, health));
      const summary = { ...enriched, ...errorSummary(enriched) };
      const hardStop = delegation ? { delegation } : {};
      return budget.firstFitting([
        { ...ignored, ...hardStop, error: summary },
        { ...slimExtra(hardStop), error: summary },
        { ...slimExtra(hardStop), error: errorCore(summary) },
        ...(delegation ? [exhaustionStub(summary.code, summary.retryable)] : []),
      ], true);
    }
    if (clientRequestId !== undefined) {
      const alternates = savedRequires.found
        ? [...new Set([rawFingerprint, runFingerprint({ ...request, requires: undefined })])].filter((fp) => fp !== fingerprint)
        : [];
      const requiresContext = savedRequires.found
        ? {
          ...(savedRequires.requires ? { requires: savedRequires.requires } : {}),
          cwd: request.cwd?.trim() || savedRequires.cwd || job.cwd,
          keepPathsInsideCwd: savedRequires.keepPathsInsideCwd,
        }
        : undefined;
      runLedger.remember(clientRequestId, {
        jobId: job.job_id,
        fingerprint,
        ...(alternates.length > 0 ? { alternateFingerprints: alternates } : {}),
        ...(requiresContext ? { requiresContext } : {}),
        snapshot: tightJobSummary(job, {}),
        mcpRequest,
      });
    }
    const isError = Boolean(job.error && (request.async !== true || job.started_at === undefined));
    const { jobs: [enriched], delegation } = await enrichJobs([job], config);
    // The wait cap expired with the job still live: it is NOT cancelled, so point the caller at the event-driven wait.
    const stillRunning = request.async !== true && !isTerminalJob(enriched);
    return budget.job(enriched, isError, {
      ...ignored, ...(delegation ? { delegation } : {}),
      ...(stillRunning ? { next: { tool: "orch_status", args: { job_ids: [job.job_id], until: "any_terminal" } } } : {}),
    });
  }, MAX_OUTPUT_BYTES, args.requires ? [{ path: "requires.", raw: args.requires, knownKeys: REQUIRES_KEYS }] : [], RUN_KEY_HINTS));

  server.registerTool("orch_status", {
    description: "List compact job summaries, or hold until selected jobs change or finish (until: any_terminal | all_terminal | quorum). " +
      "When pending_count > 0 or unseen_count > 0, call again with the returned next.args.",
    inputSchema: STATUS_INPUT,
  }, (args, extra) => respond(args, STATUS_KEYS, async (config, budget, ignored) => {
    const jobIds = resolveJobIds(args, STATUS_EXAMPLE);
    const readQueueInfo = () => runner.explainQueue?.() ?? new Map<string, QueueExplanation>();
    // Refreshed when a reply is built, so a reply that followed a long hold never reports the queue as it was before.
    let queueInfo = readQueueInfo();
    const unknownJobIds = jobIds?.length ? jobIds.filter((id) => !runner.getJob(id)) : [];
    if (jobIds?.length && unknownJobIds.length === jobIds.length) throw unknownJobIdsError(unknownJobIds);
    const planId = args.plan_id;
    const requestedWaitMs = args.wait_ms === undefined ? undefined : Math.min(args.wait_ms, MAX_WAIT_MS);
    // `until: "quorum"` knobs, forwarded to every wait of this call (and echoed in `next.args` so a continuation keeps them).
    const quorumArgs = args.until !== "quorum" ? {} : {
      ...(args.min_completed === undefined ? {} : { min_completed: args.min_completed }),
      ...(args.straggler_grace_sec === undefined ? {} : { straggler_grace_sec: args.straggler_grace_sec }),
      ...(args.required_vendors === undefined ? {} : { required_vendors: args.required_vendors }),
      ...(args.host_vendor === undefined ? {} : { host_vendor: args.host_vendor }),
    };
    const quorumOptions = {
      ...(quorumArgs.min_completed === undefined ? {} : { minCompleted: quorumArgs.min_completed }),
      ...(quorumArgs.straggler_grace_sec === undefined ? {} : { stragglerGraceSec: quorumArgs.straggler_grace_sec }),
      ...(quorumArgs.required_vendors === undefined ? {} : { requiredVendors: quorumArgs.required_vendors }),
      ...(quorumArgs.host_vendor === undefined ? {} : { hostVendor: quorumArgs.host_vendor }),
    };
    const notice = {
      ...ignored,
      ...(unknownJobIds.length > 0 ? { unknown_job_ids: boundedIds(unknownJobIds) } : {}),
      ...(args.wait_ms !== undefined && args.wait_ms > MAX_WAIT_MS ? { warnings: [`wait_ms was lowered to the maximum of ${MAX_WAIT_MS}.`] } : {}),
    };
    /** Full summary plus the compact live fields for a non-terminal job; terminal rows stay as they are. */
    const liveRender = (activity: Record<string, JobActivity>) => (job: JobRecord): object => isTerminalJob(job)
      ? jobSummary(job, queueInfo.get(job.job_id))
      : { ...jobSummary(job, queueInfo.get(job.job_id)), last_output_ms_ago: activity[job.job_id]?.last_output_ms_ago,
        activity: liveActivitySummary(job, activity) };
    const readActivity = (jobs: JobRecord[]) => runner.getJobActivity?.(jobs.map((job) => job.job_id)) ?? {};
    function snapshot(jobs: JobRecord[]): JobRecord[] {
      const ids = jobIds && new Set(jobIds);
      return jobs.filter((job) => (!ids || ids.has(job.job_id)) && (planId === undefined || job.plan_id === planId));
    }
    async function summarize(
      jobs: JobRecord[], metadata: object | ((omitted: JobRecord[], shedOptional?: boolean) => object),
      render: (job: JobRecord) => object = (job) => jobSummary(job, queueInfo.get(job.job_id)),
      liveActivity?: Record<string, JobActivity>,
    ): Promise<CallToolResult> {
      const scope: DelegationScope = planId !== undefined ? { kind: "plan", planId }
        : jobIds === undefined ? { kind: "session" } : { kind: "job" };
      const [{ jobs: enriched, delegation }, progress] = await Promise.all([
        enrichJobs(jobs, config, scope),
        planId === undefined ? undefined : runner.getPlanProgress?.(planId),
      ]);
      // Last resort of a tiny budget: optional metadata (verbose quorum details, notes) is shed so the exhaustion signal still fits.
      let shedOptional = false;
      const describeMetadata = (omitted: JobRecord[]) => typeof metadata === "function" ? metadata(omitted, shedOptional) : metadata;
      // A huge `blocked_by_harness` must never push the hard-stop signal out of the response.
      const fullDelegation = delegation && budget.fits(json({ ...describeMetadata(jobs), delegation, jobs: [] }))
        ? delegation : delegation && { ...delegation, blocked_by_harness: undefined };
      let planProgress: PlanProgressSummary | ReturnType<typeof compactPlanProgress> | ReturnType<typeof minimalPlanProgress> | undefined;
      const payload = (items: object[]) => ({
        ...notice,
        ...describeMetadata(jobs.slice(items.length)),
        ...(fullDelegation ? { delegation: fullDelegation } : {}),
        ...(planProgress ? { plan_progress: planProgress } : {}),
        jobs: items,
        ...(items.length < jobs.length ? { omitted_jobs: jobs.length - items.length } : {}),
      });
      queueInfo = readQueueInfo();
      const rendered = enriched.map(render);
      const coreItems = enriched.map((job) => ({ ...statusJobCore(job), judge_label_map: undefined as Record<string, string> | undefined }));
      // Only the leading rows that could fit even without label maps need a disk read.
      const pageLimit = Math.max(1, budget.pageSize(coreItems, payload));
      const candidates = enriched.slice(0, pageLimit);
      const readLabels = runner.getJudgeLabelMap?.bind(runner);
      if (readLabels) {
        const judgeIndexes = candidates.flatMap((job, index) => job.status === "completed" &&
          (job.contract_kind === "judge" || job.role === "judge") ? [index] : []);
        for (let offset = 0; offset < judgeIndexes.length; offset += STATUS_LABEL_READ_CONCURRENCY) {
          await Promise.all(judgeIndexes.slice(offset, offset + STATUS_LABEL_READ_CONCURRENCY).map(async (index) => {
            const labels = await readLabels(candidates[index].job_id);
            if (labels === undefined) return;
            coreItems[index].judge_label_map = labels;
            rendered[index] = { ...rendered[index], judge_label_map: labels };
          }));
        }
      }
      // Drop prose before structured results, then fall back to identifiers and decisive fields if needed.
      let compact: object[] | undefined;
      const compactItems = () => compact ??= candidates.map((job, index) => ({
        ...rendered[index], result: statusResult(job.result, 0, STATUS_STRUCTURED_BYTES, STATUS_STRUCTURED_BYTES),
      }));
      let tight: object[] | undefined;
      const tightItems = () => tight ??= candidates.map((job, index) => tightJobSummary(job, rendered[index], {
        ...coreItems[index], stall_signal: job.stall_signal,
      }));
      const itemFormats = [() => rendered.slice(0, pageLimit), compactItems, tightItems, () => coreItems.slice(0, pageLimit)];
      // A complete page can fit even when one item with its continuation arguments would not.
      const fitsStatusPage = (items: object[]) => budget.fits(json(payload(items.slice(0, 1)))) ||
        (items.length > 1 && budget.fits(json(payload(items))));
      // Optional extra: added only to a page that already shows every job and still fits, so it never displaces a row or moves the cursor.
      const progressSummary = liveActivity && jobs.some((job) => !isTerminalJob(job)) ? describeProgress(jobs, liveActivity, Date.now()) : undefined;
      /** The page that would be returned without any worktree diff summary: rows, cursor, next and progress_summary are final here. */
      const baselinePage = (items: object[]): { body: { jobs: object[] }; kept: object[] } => {
        if (progressSummary !== undefined && items.length === jobs.length) {
          const withSummary = { ...payload(items), progress_summary: progressSummary };
          if (budget.fits(json(withSummary))) return { body: withSummary, kept: items };
        }
        const full = payload(items);
        if (budget.fits(json(full))) return { body: full, kept: items };
        const kept = items.slice(0, budget.pageSize(items, payload));
        return { body: payload(kept), kept };
      };
      // BASELINE_FIRST: the optional worktree diff summary is tried only on the fixed baseline page and never changes it.
      const deliver = (items: object[]): CallToolResult => {
        const { body, kept } = baselinePage(items);
        const attempts = [true, false].map((withShortstat) => {
          let decorated = false;
          let shortstatAdded = false;
          const rows = kept.map((row, index) => {
            const extra = worktreeDiffSummary(enriched[index], row, withShortstat);
            if (!extra) return row;
            decorated = true;
            shortstatAdded ||= extra.diff_shortstat !== undefined;
            return { ...row, worktree: { ...(row as { worktree: object }).worktree, ...extra } };
          });
          return { rows, decorated, shortstatAdded };
        });
        // The count-only attempt differs from the full one only when some row carries a valid shortstat.
        const [full, countOnly] = attempts;
        for (const attempt of full.shortstatAdded ? [full, countOnly] : [countOnly]) {
          if (!attempt.decorated) break;
          const candidate = { ...body, jobs: attempt.rows };
          if (budget.fits(json(candidate))) return budget.result(candidate);
        }
        return budget.result(body);
      };
      if (progress) {
        // Let job paging drive the cursor. Even a huge plan must leave room for the first visible job.
        const progressOptions: Array<NonNullable<typeof planProgress>> = [progress, compactPlanProgress(progress, 1), compactPlanProgress(progress, 0)];
        if (progress.stale_reviews?.length) progressOptions.push(compactPlanProgress(progress, 0, false));
        // Even 12 long artifact IDs under a tiny budget keep the signal: a shorter list, then the bare count, never nothing. A halted
        // plan or one with a budget keeps its (compact) budget/halt markers through the same minimal shapes.
        if (progress.review_exhausted?.length || progress.halted || progress.budget) {
          progressOptions.push(minimalPlanProgress(progress), minimalPlanProgress(progress, 2), minimalPlanProgress(progress, 0),
            minimalPlanProgress(progress, 0, false));
        }
        for (const getItems of itemFormats) {
          const items = getItems();
          for (const candidate of progressOptions) {
            planProgress = candidate;
            if (fitsStatusPage(items)) return deliver(items);
          }
        }
        // Nothing fit with the full metadata: an out-of-rounds artifact, a halted plan or a plan budget is an escalation, so the
        // optional quorum metadata goes first.
        if (progress.review_exhausted?.length || progress.halted || progress.budget) {
          shedOptional = true;
          const exhaustionOptions = [minimalPlanProgress(progress), minimalPlanProgress(progress, 2), minimalPlanProgress(progress, 0),
            minimalPlanProgress(progress, 0, false)];
          for (const getItems of itemFormats) {
            const items = getItems();
            for (const candidate of exhaustionOptions) {
              planProgress = candidate;
              if (fitsStatusPage(items)) return deliver(items);
            }
          }
          // Not even one row fits beside the markers: the stop markers still win over the rows (and the quorum metadata), which are
          // reported only as an omitted count. This precedes every candidate that would leave `plan_progress` out.
          if (progress.halted || progress.budget) {
            const markers = compactStopMarkers(progress);
            // A job that exhausted its lineage keeps its canonical pointer (whole full_packet_path) BESIDE the stop markers.
            const withPointer = exhaustedPointerReply(markers);
            if (withPointer) return withPointer;
            const stopOnly =[{ plan_id: progress.plan_id, ...markers, truncated: true }, { ...markers, truncated: true }];
            for (const candidate of [minimalPlanProgress(progress, 0), minimalPlanProgress(progress, 0, false)]) {
              planProgress = candidate;
              const page = payload([]);
              if (budget.fits(json(page))) return budget.result(page);
            }
            return budget.firstFittingOrFloor(
              stopOnly.map((plan_progress) => ({ plan_progress, jobs: [], omitted_jobs: jobs.length, truncated: true })),
              { plan_progress: { ...markers, truncated: true }, truncated: true },
            );
          }
          shedOptional = false;
        }
      }
      planProgress = undefined;
      for (const getItems of itemFormats) {
        const items = getItems();
        if (fitsStatusPage(items)) return deliver(items);
      }
      // M32: even when no row fits, a review that exhausted its lineage is reported by its canonical pointer, never as OVERSIZED.
      const stopMarkers = progress && (progress.halted || progress.budget) ? compactStopMarkers(progress) : undefined;
      const pointerReply = exhaustedPointerReply(stopMarkers);
      if (pointerReply) return pointerReply;
      return budget.result({ ...(delegation ? { delegation: { state: delegation.state } } : {}), error: OVERSIZED_ERROR }, true);

      /**
       * The REVIEW_EXHAUSTED pointer reply of a page too small for any row, or undefined when no job exhausted its lineage. When the
       * plan is also halted or out of budget, its compact stop markers ride in `plan_progress` on every step, the last (floor) one
       * included, so neither signal ever displaces the other.
       */
      function exhaustedPointerReply(markers: object | undefined): CallToolResult | undefined {
        const exhaustedJobs = enriched.filter((job) => job.result?.review_exhausted !== undefined);
        if (exhaustedJobs.length === 0) return undefined;
        const delegationState = delegation ? { delegation: { state: delegation.state } } : {};
        const stop = markers ? { plan_progress: { ...markers, truncated: true } } : {};
        const pointerRow = (job: JobRecord) => ({
          job_id: job.job_id, status: job.status, result: { review_exhausted: reviewExhaustedPointer(job.result!.review_exhausted) },
        });
        const first = exhaustedJobs[0];
        const omitted = (shown: number) => (jobs.length > shown ? { omitted_jobs: jobs.length - shown } : {});
        return budget.firstFittingOrFloor([
          { ...delegationState, ...stop, jobs: exhaustedJobs.map(pointerRow), ...omitted(exhaustedJobs.length), truncated: true },
          { ...delegationState, ...stop, jobs: [pointerRow(first)], ...omitted(1), truncated: true },
        ],
        // Within the REVIEW_EXHAUSTED floor, so this last step always fits, whole full_packet_path included.
        { ...stop, jobs: [{ result: { review_exhausted: reviewExhaustedPointer(first.result!.review_exhausted) } }] });
      }
    }
    /** The event an omitted job would be reported for: its last change, or (terminal waits) the moment it finished. */
    function relevantSeq(result: WaitForStatusResult, job: JobRecord): number | undefined {
      const seqs = result.jobSeqs?.[job.job_id];
      return args.until === "any_change" ? seqs?.changeSeq : seqs?.terminalSeq;
    }
    /** Split of the result cursor into its boot prefix and the sequence the caller already acknowledged (-1 when none or foreign). */
    function incomingCursor(result: WaitForStatusResult): { prefix: string; seq: number } | undefined {
      const separator = result.cursor.indexOf(":");
      if (!result.cursor || separator < 0) return undefined;
      const prefix = result.cursor.slice(0, separator + 1);
      const tail = args.cursor?.startsWith(prefix) ? args.cursor.slice(prefix.length) : undefined;
      return { prefix, seq: tail !== undefined && /^\d+$/.test(tail) ? Number(tail) : -1 };
    }
    /** Event sequences of the omitted jobs the caller has not been shown: strictly after its incoming cursor. Undefined without sequence data. */
    function unseenSeqs(result: WaitForStatusResult, omitted: JobRecord[]): number[] | undefined {
      const incoming = incomingCursor(result);
      if (!incoming || !result.jobSeqs) return undefined;
      return omitted.flatMap((job) => {
        const relevant = relevantSeq(result, job);
        return relevant !== undefined && relevant > incoming.seq ? [relevant] : [];
      });
    }
    /** A cursor must never acknowledge a change the caller was not shown, so truncation holds it below omitted jobs. */
    function safeCursor(result: WaitForStatusResult, omitted: JobRecord[]): string {
      if (!result.cursor || omitted.length === 0) return result.cursor;
      const incoming = incomingCursor(result);
      if (!incoming || !result.jobSeqs) return args.cursor ?? "";
      const unseen = unseenSeqs(result, omitted) ?? [];
      return unseen.length === 0 ? result.cursor : `${incoming.prefix}${Math.max(0, Math.min(...unseen) - 1)}`;
    }
    async function summarizeWait(result: WaitForStatusResult): Promise<CallToolResult> {
      const changed = new Set(result.changedJobIds);
      const hasCursor = args.cursor !== undefined && args.cursor !== "";
      const rank = (job: JobRecord) => (isTerminalJob(job) ? (changed.has(job.job_id) ? 0 : 1) : (changed.has(job.job_id) ? 2 : 3));
      // Terminal jobs first, so budget truncation never hides a finished job behind running ones. Within a rank the earliest
      // event comes first: the cursor is held just below the earliest omitted event, so every page must end on a later one.
      const ordered = [...result.jobs].sort((left, right) => rank(left) - rank(right) ||
        (relevantSeq(result, left) ?? 0) - (relevantSeq(result, right) ?? 0));
      const pending = result.jobs.filter((job) => !isTerminalJob(job)).length;
      const render = (job: JobRecord): object => {
        if (isTerminalJob(job)) return jobSummary(job);
        if (hasCursor && !changed.has(job.job_id)) return runningStub(job, result.activity, queueInfo.get(job.job_id));
        return liveRender(result.activity)(job);
      };
      return summarize(ordered, (omitted, shedOptional = false) => {
        const cursor = safeCursor(result, omitted);
        const unseenCount = unseenSeqs(result, omitted)?.length ?? omitted.length;
        return {
          ...(cursor ? { cursor } : {}),
          wake_reason: result.wakeReason,
          held_ms: result.heldMs,
          ...(result.quorum && shedOptional ? {
            quorum: {
              satisfied: result.quorum.satisfied, completed_count: result.quorum.completed_count, min_completed: result.quorum.min_completed,
              straggler_count: result.quorum.stragglers.length,
            },
          } : {}),
          ...(result.quorum && !shedOptional ? { quorum: result.quorum, ...(result.quorum.stragglers.length > 0 ? {
            quorum_note: "Quorum reached. Stragglers keep running (flagged straggler:true) and are NOT cancelled: keep waiting for them " +
              "with until=all_terminal, or read their results with orch_status / orch_logs once they finish.",
          } : {}) } : {}),
          pending_count: pending,
          // Jobs the byte budget cut off stay reachable: the cursor is held below them, so `next` pages through every one.
          // Omitted jobs at or before the caller's own cursor were already shown to it and must not keep the loop alive.
          ...(unseenCount > 0 ? { unseen_count: unseenCount } : {}),
          // After a met quorum whose straggler grace ended a `next` quorum wait would return at once, so the caller decides about the
          // stragglers itself. A deadline wake while a straggler is still pending means the grace is still running (even with the vendor
          // coverage already met): the caller keeps waiting.
          ...(unseenCount > 0 || (pending > 0 && (!result.quorum?.satisfied || result.wakeReason === "deadline")) ? {
            next: {
              tool: "orch_status",
              args: {
                ...(planId === undefined ? {} : { plan_id: planId }),
                ...(jobIds === undefined ? {} : { job_ids: jobIds }),
                until: args.until,
                ...quorumArgs,
                ...(cursor ? { cursor } : {}),
                // Keep the caller's wait budget; each continuation applies the current session cap.
                ...(requestedWaitMs ? { wait_ms: requestedWaitMs } : {}),
              },
            },
          } : {}),
        };
      }, render, result.activity);
    }

    const holdsUntilTerminal = args.until !== "any_change";
    const progressToken = extra._meta?.progressToken;
    // Terminal waits without wait_ms hold for the session cap; plain any_change keeps returning an instant snapshot.
    const shouldHold = requestedWaitMs === undefined ? holdsUntilTerminal : requestedWaitMs > 0;

    if (shouldHold) {
      // Holds with a different `until` are independent waits, so they must not supersede (and mis-calibrate) each other.
      const scopeKey = JSON.stringify([planId, jobIds && [...new Set(jobIds)].sort(), args.until]);
      const hold = beginHold(scopeKey);
      const capMs = holdCapMs(config, progressToken !== undefined);
      const holdRampIndex = rampIndex;
      const waitMs = Math.min(requestedWaitMs ?? capMs, capMs);
      const signal = AbortSignal.any([extra.signal, hold.controller.signal]);
      const describe = () => {
        const jobs = snapshot(runner.listJobs());
        return describeProgress(jobs, readActivity(jobs), Date.now());
      };
      const heartbeat = progressToken === undefined
        ? undefined : startProgressHeartbeat(extra, progressToken, progressIntervalMs, describe);
      try {
        let result: WaitForStatusResult | undefined;
        try {
          result = await waitDetailed({
            jobIds, planId, sinceVersion: args.since_version, waitMs, until: args.until, cursor: args.cursor, settleMs, ...quorumOptions,
            // Only emit a state-change progress frame while jobs remain active; a terminal "N/N done" frame written in
            // the same stdout chunk as the tool reply races the SDK's microtask notification handler after response cleanup.
            onStateChange: heartbeat && (() => {
              if (snapshot(runner.listJobs()).some((job) => !isTerminalJob(job))) heartbeat.send();
            }),
            signal,
          });
        } catch (cause) {
          if (!signal.aborted) throw cause;
          if (extra.signal.aborted) learnHoldCap(performance.now() - hold.startedAt);
        } finally {
          endHold(scopeKey, hold);
        }
        if (!result) {
          const cancelledJobs = snapshot(runner.listJobs());
          const activity = readActivity(cancelledJobs);
          return await summarize(cancelledJobs, {
            cancelled_wait: true, wake_reason: "cancelled", held_ms: Math.round(performance.now() - hold.startedAt),
          }, liveRender(activity), activity);
        }
        // A clean full-length hold proves the next ramp step is safe for this host.
        if (result.wakeReason === "deadline" && waitMs === capMs && explicitHoldCapMs(config) === 0) {
          // Concurrent holds that started on the same step prove it once; they must not skip the following step.
          if (progressToken !== undefined && holdRampIndex === rampIndex) {
            rampIndex = Math.min(rampIndex + 1, rampStepsMs.length - 1);
          }
          if (learnedCapMs !== undefined && capMs === learnedCapMs) noteCleanLearnedCapHold();
        }
        // Nothing was waited for and every job is already terminal: a keepalive during slow reply enrichment would only
        // race the reply (a late frame after the response is an unknown progress token for the SDK), so stop it now.
        if (result.heldMs === 0 && result.jobs.every(isTerminalJob)) await heartbeat?.stop();
        return await summarizeWait(result);
      } finally {
        // Enriching failures can take another probe round. Keep reporting until the reply is ready.
        await heartbeat?.stop();
      }
    }
    if (holdsUntilTerminal) {
      const result = await waitDetailed({
        jobIds, planId, sinceVersion: args.since_version, waitMs: 0, until: args.until, cursor: args.cursor, settleMs, ...quorumOptions,
      });
      return summarizeWait(result);
    }
    const allJobs = runner.listJobs();
    const jobs = snapshot(allJobs);
    // An instant any_change snapshot still hands back a cursor so the caller can continue from it.
    const cursorResult = args.cursor === undefined ? undefined : await waitDetailed({
      jobIds, planId, sinceVersion: args.since_version, waitMs: 0, until: args.until, cursor: args.cursor, settleMs, ...quorumOptions,
    });
    const instantActivity = readActivity(jobs);
    return summarize(jobs, (omitted) => {
      const cursor = cursorResult && safeCursor(cursorResult, omitted);
      return {
        ...(cursor ? { cursor } : {}),
        active_count: allJobs.filter((job) => job.status === "running").length,
        queued_count: allJobs.filter((job) => job.status === "queued").length,
      };
    }, liveRender(instantActivity), instantActivity);
  }));

  server.registerTool("orch_logs", {
    description: "Read a byte range from stored job output.",
    inputSchema: LOGS_INPUT,
  }, (args) => respond(args, LOGS_KEYS, async (_config, budget, ignored) => {
    const jobId = args.job_id;
    if (jobId === undefined) throw invalidInputError("job_id is required.", ["job_id"], LOGS_EXAMPLE);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(jobId)) {
      return budget.result({ ...ignored, error: missingJob(jobId) }, true);
    }
    let limit = args.limit_bytes;
    for (;;) {
      const chunk = await runner.readLogs(jobId, args.part, args.offset_bytes, limit);
      if (chunk.total_bytes === 0) await checkEmptyLog(runner, jobId, args.part);
      const reply = { ...ignored, ...chunk };
      if (budget.fits(json(reply)) || (limit !== undefined && limit <= 1)) return budget.result(reply);
      // Re-read a shorter range so next_offset_bytes still points at the first unread byte.
      limit = Math.max(1, Math.floor(Math.min(limit ?? MAX_LOG_CHUNK_BYTES, chunk.next_offset_bytes - chunk.offset_bytes) / 2));
    }
  }));

  server.registerTool("orch_cancel", {
    description: "Cancel a job or pause a plan's auto-advance and cancel its active jobs. Worktree cleanup is optional. " +
      "With skip: true (plan_id, subtask_id, reason) it instead durably skips one idle optional readonly leaf subtask.",
    inputSchema: CANCEL_INPUT,
  }, (args) => respond(args, CANCEL_KEYS, async (_config, budget, ignored) => {
    if (args.skip === true) {
      // A skip is its own action on one saved subtask: it never cancels a job and never cleans a worktree.
      if (args.job_id !== undefined) {
        throw invalidInputError("skip: true skips a saved subtask by plan_id and subtask_id; omit job_id.", ["job_id"], SKIP_EXAMPLE);
      }
      const missing = (["plan_id", "subtask_id", "reason"] as const).filter((key) => args[key] === undefined);
      if (missing.length > 0) throw invalidInputError("skip: true needs plan_id, subtask_id and reason.", missing, SKIP_EXAMPLE);
      if (!runner.skipNode) throw new Error("This runner does not support skipping a subtask.");
      const skipped = await runner.skipNode(args.plan_id!, args.subtask_id!, args.reason!);
      return budget.result({ ...ignored, ...skipped });
    }
    if (args.subtask_id !== undefined || args.reason !== undefined) {
      const stray = [...(args.subtask_id !== undefined ? ["subtask_id"] : []), ...(args.reason !== undefined ? ["reason"] : [])];
      throw invalidInputError("subtask_id and reason apply only with skip: true. Cancel a job by job_id, or a whole plan by plan_id.",
        stray, SKIP_EXAMPLE);
    }
    if (args.job_id !== undefined) {
      const job = await runner.cancelJob(args.job_id, { cleanupWorktree: args.cleanup_worktree, forceCleanup: args.force_cleanup });
      return job ? budget.job(job, false, ignored) : budget.result({ ...ignored, error: missingJob(args.job_id) }, true);
    }
    if (args.plan_id === undefined) throw invalidInputError("job_id or plan_id is required.", ["job_id"], CANCEL_EXAMPLE);
    if (!runner.cancelPlan) throw new Error("This runner does not support plan cancellation.");
    const summary = await runner.cancelPlan(args.plan_id, { cleanup_worktree: args.cleanup_worktree, force_cleanup: args.force_cleanup });
    const { cancelled_job_ids, ...header } = summary;
    return budget.firstFitting([
      { ...ignored, ...summary },
      { ...header, cancelled_count: cancelled_job_ids.length, truncated: true },
    ]);
  }));

  server.registerTool("orch_integrate", {
    description: "Check, stage, apply, or discard completed worktree job results safely without running project code, or record_verification: attach a " +
      "check result (status, check_id, optional exit_code/summary/candidate_sha/source_job_id) to a staged integration_id or to job_ids so apply can require it.",
    inputSchema: INTEGRATE_INPUT,
  }, (args, extra) => respond(args, INTEGRATE_KEYS, async (config, budget, ignored) => {
    const { action, plan_id, integration_id, target_cwd, cleanup } = args;
    if (action === undefined) throw invalidInputError("action is required.", ["action"], INTEGRATE_EXAMPLE);
    const job_ids = resolveJobIds(args, INTEGRATE_EXAMPLE);
    if (plan_id === undefined && !job_ids?.length && integration_id === undefined) {
      throw invalidInputError("Pass a plan_id, job_ids, or integration_id.", ["plan_id or job_ids or integration_id"], INTEGRATE_EXAMPLE);
    }
    if (action === "record_verification") {
      const example = { action, integration_id: "<integration_id>", status: "passed", check_id: "npm-test" };
      const claimedSource = (args as Record<string, unknown>).source ?? (args as Record<string, unknown>).verification_source;
      if (claimedSource !== undefined) {
        throw invalidInputError("The verification source is derived by the server (host, or delegated_sandbox through source_job_id); " +
          "a self-reported source is never accepted.", ["source"], example);
      }
      if (integration_id === undefined && !job_ids?.length) {
        throw invalidInputError("record_verification needs an integration_id or job_ids; a plan_id alone is not enough.",
          ["integration_id or job_ids"], example);
      }
      if (integration_id !== undefined && job_ids?.length) {
        throw invalidInputError("record_verification targets either integration_id or job_ids, not both.", ["integration_id", "job_ids"], example);
      }
      if (args.status === undefined) throw invalidInputError("record_verification needs status: passed, failed, blocked or unverified.", ["status"], example);
      if (args.check_id === undefined || args.check_id.trim() === "") throw invalidInputError("record_verification needs a non-empty check_id.", ["check_id"], example);
      // A passing outcome that carries a failing exit code contradicts itself; it is never stored as a pass.
      if (args.status === "passed" && args.exit_code !== undefined && args.exit_code !== 0) {
        throw invalidInputError(`record_verification cannot record status "passed" with exit_code ${args.exit_code}; record "failed" instead.`,
          ["status", "exit_code"], example);
      }
    }
    if (action === "apply" && integration_id === undefined) {
      throw invalidInputError("apply requires the integration_id returned by stage.", ["integration_id"],
        { action: "apply", integration_id: "<integration_id>" });
    }
    if (integration_id !== undefined && job_ids?.length && (action === "apply" || action === "discard")) {
      throw invalidInputError("Use integration_id by itself to select staged jobs for apply or discard.", undefined,
        { action, integration_id: "<integration_id>" });
    }
    // A nested orchestrator at the depth limit may not change Git, worktrees or the plan ledger: refused after the pure argument checks but before the target
    // checkout is even resolved, so it can never learn about (or fail on) the parent's paths. `check` only reads.
    if (action !== "check") {
      // The runner's own environment decides, exactly as its integrate() gate does; a runner without the method falls back
      // to this process's environment.
      const blocked = runner.recursionLimitError ? runner.recursionLimitError() : checkRecursionLimit(config.defaults.orch_max_depth, process.env);
      if (blocked) return budget.firstFitting([{ ...ignored, error: blocked }, { error: errorCore(blocked) }], true);
    }
    if (!runner.integrate) throw new Error("This runner does not support integration.");
    const roots = allowedRootsFromEnv(process.env);
    let targetCwd = target_cwd ?? (action === "apply" && integration_id !== undefined ? stagedTargets.get(integration_id) : undefined);
    // An apply (like discard and record_verification) never gets a default checkout here: the runner reads the checkout the stage
    // recorded (`target_repo_path`), authorizes its git top-level against ORCH_ALLOWED_ROOTS and refuses any other checkout. The plan's
    // cwd or a job's cwd may be a different checkout, and a restart or cache eviction must not make a valid apply fail.
    if (targetCwd === undefined && action !== "apply" && action !== "discard" && action !== "record_verification" && roots.length > 0) {
      // The runner integrates at the repository root. Resolve the default here too when the root must be allowlisted.
      const cached = plan_id === undefined ? undefined : runner.getPlan(plan_id);
      const planCwd = cached && "cwd" in cached && typeof cached.cwd === "string" ? cached.cwd
        : plan_id === undefined ? undefined : (await runner.getPersistedPlan?.(plan_id))?.cwd;
      targetCwd = planCwd ?? (plan_id === undefined && job_ids?.length ? runner.getJob(job_ids[0])?.cwd : undefined);
      if (targetCwd === undefined) {
        throw invalidInputError("Pass target_cwd when the integration checkout cannot be determined within the allowed roots.",
          ["target_cwd"], { ...INTEGRATE_EXAMPLE, target_cwd: "/abs/project" });
      }
    }
    if (targetCwd !== undefined) {
      const validated = await validateCwd(targetCwd, roots);
      targetCwd = validated.gitTopLevel ?? validated.realCwd;
      await revalidateCwd(targetCwd, roots);
    }
    let result: IntegrateResponse;
    try {
      result = await runner.integrate({
        action, plan_id, job_ids: job_ids?.length ? job_ids : undefined, integration_id, target_cwd: targetCwd, cleanup, signal: extra.signal,
        ...(action === "record_verification" ? {
          status: args.status, check_id: args.check_id, exit_code: args.exit_code, summary: args.summary,
          candidate_sha: args.candidate_sha, source_job_id: args.source_job_id,
        } : {}),
      });
    } catch (cause) {
      const error = asStructuredError(cause);
      if (error.code === "REVIEW_EXHAUSTED") return reviewExhaustedReply(budget, error, ignored);
      return budget.firstFitting([{ ...ignored, error }, { error: errorCore(error) }], true);
    }
    if (result.stage?.ok && result.integration_id !== undefined && targetCwd !== undefined) {
      stagedTargets.set(result.integration_id, targetCwd);
      if (stagedTargets.size > MAX_STAGED_TARGETS) stagedTargets.delete(stagedTargets.keys().next().value!);
    }
    const isError = ("ok" in result && result.ok === false) || result.check?.ok === false || result.stage?.ok === false ||
      result.discard?.results.some(({ removed }) => !removed) === true;
    const full = { ...ignored, ...result };
    if (budget.fits(json(full))) return budget.result(full, isError);
    const { verification } = result;
    return budget.firstFitting([
      compactIntegration(result),
      // A recorded verification's outcome and provenance survive even the smallest fallbacks.
      ...(verification ? [
        { action, integration_id: result.integration_id, ok: !isError, truncated: true,
          verification: { status: verification.status, source: verification.source, check_id: verification.check_id } },
        { action, ok: !isError, truncated: true, verification: { status: verification.status, source: verification.source } },
      ] : []),
      { action, integration_id: result.integration_id, ok: !isError, truncated: true },
    ], isError);
  }));
}
