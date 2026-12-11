import { z } from "zod";
import { DRIVER_KINDS, DRIVER_METADATA, LEGACY_WRITE_PERMISSION_MODES } from "../drivers.js";
import { ROLES, resolveRoleId } from "../roles/registry.js";

/** Longest MCP server name an allowlist entry may hold. */
export const MAX_MCP_ALLOWLIST_NAME_CHARS = 128;
/** Most MCP server names one allowlist may hold. */
export const MAX_MCP_ALLOWLIST_ENTRIES = 64;

/** Trimmed names in first-seen order without repeats. */
function dedupePreservingOrder(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/**
 * The canonical effort levels, weakest first. An effort outside this list (for example a CLI's "default") is opaque: it has no
 * rank unless the model card maps it onto a level through `effort_profile.<effort>.rank`.
 */
export const EFFORT_LADDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLadderLevel = (typeof EFFORT_LADDER)[number];
/** Strength of each ladder level; "off" and "none" both mean no reasoning and share the lowest rank. */
export const EFFORT_RANK: Readonly<Record<EffortLadderLevel, number>> = Object.freeze({
  off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6,
});

/** Model cost tiers, cheapest first. */
export const COST_TIERS = ["low", "medium", "high", "premium"] as const;
/** What a model can do, as structured tags the router can filter on (the prose `strengths` stay free text). */
export const MODEL_CAPABILITIES = [
  "code", "tool_use", "structured_output", "vision", "long_context", "web_search", "reasoning", "image_generation",
] as const;
/** Input kinds a model accepts. */
export const MODEL_MODALITIES = ["text", "image", "pdf", "audio", "video"] as const;
export const MODEL_SPEED_TIERS = ["fast", "medium", "slow"] as const;

/** Most models one role may list in `prefer_models`. */
export const MAX_ROLE_PREFERRED_MODELS = 8;
/** Most benchmark records one model card may hold. */
export const MAX_MODEL_BENCHMARKS = 12;
/** Bounds of `defaults.max_node_reroutes`. */
export const MAX_NODE_REROUTES_LIMIT = 20;
export const DEFAULT_MAX_NODE_REROUTES = 4;

/**
 * MCP server names a write-mode worker may load (every other server is switched off). Entries are trimmed; an empty or
 * whitespace-only entry is rejected, and repeats are dropped in first-seen order. The orchestrator's own server is never
 * allowed, whatever this list holds.
 */
export const McpAllowlistSchema = z.array(z.string().trim().min(1).max(MAX_MCP_ALLOWLIST_NAME_CHARS))
  .max(MAX_MCP_ALLOWLIST_ENTRIES)
  .transform(dedupePreservingOrder);

/** How a CLI's native subagents behave for one job: "cli_limit" keeps the CLI's own limits, "off" disables them. */
export const NativeSubagentPolicySchema = z.enum(["cli_limit", "off"]);
export type NativeSubagentPolicy = z.output<typeof NativeSubagentPolicySchema>;

/** How role briefs are chosen: none at all, the built-in charter only, or operator-configured files where present. */
export const ROLE_PERSONA_MODES = ["off", "builtin", "configured"] as const;
export type RolePersonaMode = (typeof ROLE_PERSONA_MODES)[number];
/** Most skill names one role may hint at. */
export const MAX_ROLE_SKILL_HINTS = 8;
/** A skill hint is a bare skill name: never a path, a command, or free text. */
export const ROLE_SKILL_HINT_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * One `[roles.<role>]` table of the operator's config. `persona`: "builtin" forces the built-in charter, "file" requires a
 * custom file (`persona_file`, else `<config_dir>/roles/<role>.md`), "none" disables the brief for this role.
 */
export const RoleOverrideSchema = z.strictObject({
  persona: z.enum(["builtin", "file", "none"]).optional(),
  persona_file: z.string().min(1).optional(),
  skill_hints: z.array(z.string().regex(ROLE_SKILL_HINT_PATTERN)).max(MAX_ROLE_SKILL_HINTS).optional(),
  /** Model ids or aliases the role prefers, best first; entries are trimmed and must not repeat. */
  prefer_models: z.array(z.string().trim().min(1)).max(MAX_ROLE_PREFERRED_MODELS).optional(),
}).superRefine((role, ctx) => {
  addDuplicateIssues(role.prefer_models, "prefer_models", ctx);
});
/** The `[roles.<role>]` table under the name the routing code uses for it. */
export const RoleConfigSchema = RoleOverrideSchema;
export type RoleOverrideConfig = z.output<typeof RoleOverrideSchema>;

/** Optional `[roles.<role>]` fields a sparse override may clear again through `_unset`. */
export const ROLE_UNSETTABLE_FIELDS = ["persona", "persona_file", "skill_hints", "prefer_models"] as const;
export const RoleUnsetSchema = z.array(z.enum(ROLE_UNSETTABLE_FIELDS));

/** Reports every repeated entry of a list field at its own position. */
function addDuplicateIssues(values: readonly string[] | undefined, field: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  values?.forEach((value, position) => {
    if (seen.has(value)) {
      ctx.addIssue({ code: "custom", path: [field, position], message: `${field} entry ${JSON.stringify(value)} is listed more than once` });
    }
    seen.add(value);
  });
}

export const DefaultsSchema = z.strictObject({
  locale: z.enum(["en", "ru"]).default("en"),
  stale_after_days: z.number().int().positive().default(90),
  max_concurrency: z.number().int().positive().default(8),
  max_queue_size: z.number().int().min(0).default(32),
  default_timeout_sec: z.number().int().positive().default(900),
  /** Used instead of default_timeout_sec when the caller omits timeout_sec and the effort is high, xhigh, or max. */
  high_effort_timeout_sec: z.number().int().positive().default(1800),
  max_timeout_sec: z.number().int().positive().default(3600),
  max_mcp_output_bytes: z.number().int().positive().default(24000),
  max_log_bytes_per_job: z.number().int().positive().default(10485760),
  orch_max_depth: z.number().int().min(0).default(1),
  inherit_mcp: z.boolean().default(false),
  /** Write-mode workers load only these MCP servers (never the orchestrator itself); unset means `inherit_mcp` decides. */
  mcp_allowlist: McpAllowlistSchema.optional(),
  require_plan_id: z.boolean().default(false),
  allow_unsandboxed_write: z.boolean().default(true),
  /** 0 = auto self-calibrating hold cap; 1..600 = explicit per-call hold cap for orch_status waits, in seconds. */
  mcp_max_wait_sec: z.number().int().min(0).max(600).default(0),
  /** Finished job directories under runs/ older than this many days are pruned; 0 disables age-based pruning. */
  run_retention_days: z.number().int().min(0).max(365).default(7),
  /** Total runs/ size cap in MiB (oldest finished jobs are pruned first); 0 disables size-based pruning. */
  max_runs_total_mb: z.number().int().min(0).max(102400).default(512),
  /** Parallel jobs per harness when neither the harness nor the CLI's own config states a limit. Schema-only default. */
  default_harness_concurrency: z.number().int().min(1).max(64).default(5),
  /** "cli_limit" lets a CLI's native subagents run within its own configured limits; "off" disables them per job. */
  native_subagents: NativeSubagentPolicySchema.default("cli_limit"),
  /** Deepest native subagent nesting a job may use; the CLI's own lower limit still wins. */
  native_subagent_depth: z.number().int().min(0).max(3).default(2),
  /** What `max_concurrency` is counted per: "repo" = one repository (worktrees fold into their main repo), "context" = one context_id, "global" = the whole host. */
  concurrency_scope: z.enum(["repo", "context", "global"]).default("repo"),
  /** Hard ceiling on running jobs across ALL sessions; the effective cap is max(host_max_concurrency, max_concurrency). */
  host_max_concurrency: z.number().int().min(1).max(256).default(24),
  /** Streaming jobs that are making real progress get their soft timeout extended instead of being killed. */
  auto_extend_timeout: z.boolean().default(true),
  /** A streaming job with no output or CPU activity for this long is killed as idle; 0 disables idle detection. */
  idle_timeout_sec: z.number().int().min(0).max(86400).default(900),
  /** How far one activity-based extension moves the soft deadline. */
  timeout_extension_sec: z.number().int().min(60).max(3600).default(600),
  /** A job counts as active when it produced output (or stderr / CPU) within this window. */
  activity_window_sec: z.number().int().min(30).max(1800).default(180),
  /** What to do when a job repeats the same output or tool calls without progress: "warn" only reports it, "terminate" kills the job, "off" disables detection. */
  stuck_detection: z.enum(["warn", "terminate", "off"]).default("warn"),
  /**
   * Whether `orch_integrate(action: "apply")` may write a staged patch into the main working tree. With false, check,
   * stage and discard still work, but apply is refused with SANDBOX_POLICY_VIOLATION.
   */
  allow_integrate_apply: z.boolean().default(true),
  /** A worktree job whose source checkout is dirty starts from a snapshot commit of the working state instead of HEAD. */
  dirty_worktree_snapshot: z.boolean().default(false),
  /** Most review rounds a multi-round review loop runs before it stops with REVIEW_EXHAUSTED. */
  max_review_rounds: z.number().int().min(1).max(10).default(3),
  /** Most activity-based timeout extensions one job may receive. */
  max_extensions: z.number().int().min(0).max(10).default(2),
  /** Untracked or ignored paths (relative to the source checkout) copied into every new job worktree. */
  worktree_seed: z.array(z.string().min(1)).default([]),
  /**
   * When true, `orch_integrate(action: "apply")` requires a passing recorded verification bound to the staged integration's
   * exact `candidate_sha` and `artifact_digest`; otherwise apply is refused with VERIFICATION_REQUIRED.
   */
  require_verified_apply: z.boolean().default(false),
  /** Most jobs one plan may admit; 0 disables the cap. */
  max_jobs_per_plan: z.number().int().min(0).max(1000).default(0),
  /** Most wall-clock seconds a plan may run, counted from its first admitted job; 0 disables the cap. */
  max_wall_clock_sec_per_plan: z.number().int().min(0).max(604800).default(0),
  /** Best-effort USD ceiling per plan from CLI-reported costs (always reported with `cost_coverage`); 0 disables the cap. */
  max_cost_usd_per_plan: z.number().min(0).max(10000).default(0),
  /** Fraction of any plan cap at which `launch: "ready"` and `auto_advance` stop starting new unstarted nodes so in-flight work finishes. */
  plan_wind_down_ratio: z.number().min(0.5).max(0.99).default(0.9),
  /** Halt a plan after this many consecutive non-throttle, non-cancelled terminal job failures; 0 disables the breaker. */
  max_consecutive_plan_failures: z.number().int().min(0).max(50).default(0),
  /**
   * Specialist role brief injected ahead of a role-bound job's system context: "off" injects none, "builtin" always uses the
   * built-in charter, "configured" also honors `[roles.<role>]` persona files and `<config_dir>/roles/<role>.md`.
   */
  role_personas: z.enum(ROLE_PERSONA_MODES).default("configured"),
  /**
   * Hard block, on by default: a verdict role (review, spec_review, security, judge) routed below its quality floor, or any role
   * routed to a model whose `avoid_roles` lists it, is refused with CAPABILITY_MISMATCH in the preview and before any spawn.
   * Only an unchanged pick of a plan stored before presets were retired stays exempt. Set false to only warn about breaches.
   */
  enforce_role_floors: z.boolean().default(true),
  /** Most times one plan node may be moved to another route after a failure; 0 disables rerouting. */
  max_node_reroutes: z.number().int().min(0).max(MAX_NODE_REROUTES_LIMIT).default(DEFAULT_MAX_NODE_REROUTES),
  /** Operator ceiling: a route on a model above this cost tier is refused. Unset means no ceiling. */
  max_cost_tier: z.enum(COST_TIERS).optional(),
  /** Operator ceiling: a route above this effort, or at an effort with no known rank, is refused. Unset means no ceiling. */
  max_effort: z.enum(EFFORT_LADDER).optional(),
  /** Operator allowlist of model ids or aliases; every other model is refused. Unset allows all, an empty list allows none. */
  allowed_models: z.array(z.string().min(1)).optional(),
  /** Operator allowlist of vendor families (compared in lower case); a model of another or unknown vendor is refused. An empty list allows none. */
  allowed_vendors: z.array(z.string().min(1).max(64)).optional(),
});

const entityMetadata = {
  enabled: z.boolean().default(true),
  custom: z.boolean().optional(),
  _base_hash: z.string().optional(),
};

const ISO_DATE_LENGTH = "YYYY-MM-DD".length;

/** TOML reads `2026-11-26` as a native date, not a string; every date field accepts both spellings. */
function dateFieldPreprocess(maxLength: number): (value: unknown) => unknown {
  return (value) => value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, maxLength) : value;
}

const IsoDateSchema = z.preprocess(dateFieldPreprocess(ISO_DATE_LENGTH), z.iso.date());
const IsoDateOrDateTimeSchema = z.preprocess(
  (value) => value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : value,
  z.union([z.iso.date(), z.iso.datetime({ offset: true, local: true })]),
);

/** How a harness's models are found: typed in by hand, listed by the CLI itself, or listed by a wrapper script. */
export const MODEL_DISCOVERY_MODES = ["manual", "native", "wrapper"] as const;
export const MODEL_SOURCES = ["catalog", "manual", "discovered"] as const;
export const METADATA_QUALITIES = ["curated", "template", "baseline", "reviewed"] as const;

const FREEHAND_AUTH_MODES = ["auto", "chatgpt", "api_key", "google", "none"] as const;
const FREEHAND_UPSTREAM_PROVIDERS = ["openai-responses", "openai-chat", "anthropic", "copilot"] as const;
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const API_KEY_ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const RESERVED_API_KEY_ENV_NAMES = new Set([
  "PATH", "HOME", "SHELL", "USER", "LOGNAME", "TMPDIR", "TERM", "LANG", "TZ", "IFS", "ENV", "BASH_ENV", "FREEHAND_HOME",
  "FREEHAND_AUTH_BASE", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  "PROMPT_COMMAND", "TMP", "TEMP", "PWD", "OLDPWD", "CDPATH",
]);
/** The only address a ChatGPT sign-in may be sent to (Freehand `agent.plan_signs`); mirrors the runtime check in `freehand-credentials.ts`. */
const CHATGPT_OFFICIAL_API_BASE = "https://api.openai.com/v1";
const CHATGPT_PROVIDER = "openai-responses";
const RESERVED_API_KEY_ENV_PREFIXES = ["ORCH_", "LD_", "DYLD_", "PYTHON", "NODE_", "LC_"] as const;

/** True for an https URL, or a plain-http URL on a loopback host, without credentials, query, or fragment. */
function isSafeApiBase(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname));
}

function isReservedApiKeyEnv(name: string): boolean {
  return RESERVED_API_KEY_ENV_NAMES.has(name) || RESERVED_API_KEY_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

interface ApiEndpointFields {
  readonly driver: (typeof DRIVER_KINDS)[number];
  readonly default_upstream_provider?: string | undefined;
  readonly api_base?: string | undefined;
  readonly api_key_env?: string | undefined;
  readonly auth_mode?: (typeof FREEHAND_AUTH_MODES)[number] | undefined;
}

function validateApiEndpointFields(harness: ApiEndpointFields, ctx: z.RefinementCtx): void {
  const issue = (field: string, message: string): void => {
    ctx.addIssue({ code: "custom", path: [field], message });
  };
  const endpointFields = (["api_base", "api_key_env", "auth_mode"] as const).filter((field) => harness[field] !== undefined);
  if (DRIVER_METADATA[harness.driver].usesApiEndpoint !== true) {
    for (const field of endpointFields) issue(field, `${field} is not supported by the ${harness.driver} driver`);
    return;
  }
  const provider = harness.default_upstream_provider;
  if (harness.driver === "freehand" && provider !== undefined && !(FREEHAND_UPSTREAM_PROVIDERS as readonly string[]).includes(provider)) {
    const padded = provider !== provider.trim();
    issue("default_upstream_provider", `default_upstream_provider must be one of ${FREEHAND_UPSTREAM_PROVIDERS.join(", ")} for the freehand driver${padded ? " (no leading or trailing whitespace)" : ""}`);
  }
  if (harness.api_base !== undefined && !isSafeApiBase(harness.api_base)) {
    issue("api_base", "api_base must be an https URL (or http on localhost/127.0.0.1/[::1]) without credentials, query, or fragment");
  }
  if (harness.api_key_env !== undefined) {
    if (!API_KEY_ENV_NAME.test(harness.api_key_env)) {
      issue("api_key_env", "api_key_env must match /^[A-Z_][A-Z0-9_]{0,127}$/");
    } else if (isReservedApiKeyEnv(harness.api_key_env)) {
      issue("api_key_env", `api_key_env ${harness.api_key_env} is a reserved environment variable name`);
    }
  }
  if (harness.auth_mode === "chatgpt") {
    if (provider !== undefined && provider !== CHATGPT_PROVIDER) {
      issue("auth_mode", `auth_mode chatgpt requires the ${CHATGPT_PROVIDER} provider, but default_upstream_provider is ${JSON.stringify(provider)}`);
    }
    if (harness.api_base !== undefined && harness.api_base.replace(/\/+$/, "") !== CHATGPT_OFFICIAL_API_BASE) {
      issue("auth_mode", `auth_mode chatgpt only works with ${CHATGPT_OFFICIAL_API_BASE}: another api_base would receive the ChatGPT token`);
    }
  }
  if (harness.driver !== "freehand") return;
  if (harness.auth_mode === "none" && provider === "anthropic") {
    issue("auth_mode", "auth_mode none is not allowed with the anthropic provider: Freehand requires an API key for Anthropic");
  }
  if (provider === "copilot" && (harness.api_base !== undefined || harness.api_key_env !== undefined || (harness.auth_mode !== undefined && harness.auth_mode !== "auto"))) {
    issue("default_upstream_provider", "the copilot provider uses the official SDK sign-in: api_base, api_key_env, and a non-auto auth_mode are not allowed");
  }
}

export const HarnessSchema = z.strictObject({
  driver: z.enum(DRIVER_KINDS),
  display_name: z.string().min(1),
  binary: z.string().min(1),
  profile: z.string().optional(),
  default_upstream_provider: z.string().optional(),
  write_permission_mode: z.string().min(1).max(64).optional(),
  inherit_mcp: z.boolean().optional(),
  /** Overrides `defaults.mcp_allowlist` for this harness. */
  mcp_allowlist: McpAllowlistSchema.optional(),
  extra_args: z.array(z.string()).optional(),
  /** Per-harness cap on parallel jobs; overrides what the CLI's own config states. */
  max_concurrency: z.number().int().min(1).max(64).optional(),
  model_discovery: z.enum(MODEL_DISCOVERY_MODES).optional(),
  /** Custom API endpoint of the upstream provider; only for drivers with `usesApiEndpoint`. */
  api_base: z.string().trim().min(1).max(2048).optional(),
  /** Name of the environment variable that holds the API key; the key itself never lives in the config. */
  api_key_env: z.string().trim().min(1).max(128).optional(),
  auth_mode: z.enum(FREEHAND_AUTH_MODES).optional(),
  ...entityMetadata,
}).superRefine((harness, ctx) => {
  validateApiEndpointFields(harness, ctx);
  const modes = DRIVER_METADATA[harness.driver].writePermissionModes;
  const legacy = LEGACY_WRITE_PERMISSION_MODES[harness.driver] ?? [];
  const mode = harness.write_permission_mode;
  if (mode !== undefined && modes?.length && !modes.includes(mode) && !legacy.includes(mode)) {
    ctx.addIssue({
      code: "custom",
      path: ["write_permission_mode"],
      message: `write_permission_mode must be one of ${modes.join(", ")} for the ${harness.driver} driver`,
    });
  }
});

/** Cards that were found by model discovery and not yet reviewed may omit the facts a person has to look up. */
function mayOmitCardFacts(model: { source?: string; metadata_quality?: string }): boolean {
  return model.source === "discovered" && model.metadata_quality !== "reviewed";
}

/** What is known about one effort of one model: where it sits on the ladder, what it costs relative to the default, and whether to avoid it. */
export const EffortProfileEntrySchema = z.strictObject({
  /** Maps an opaque effort name (for example "default") onto the canonical ladder; a ladder name always keeps its own rank. */
  rank: z.enum(EFFORT_LADDER).optional(),
  rel_cost: z.number().finite().positive().optional(),
  rel_latency: z.number().finite().positive().optional(),
  /** True when the effort should not be routed to; never allowed on the model's `default_effort`. */
  avoid: z.boolean().optional(),
  note: z.string().max(200).optional(),
});

/** One measured benchmark result with where and when it was measured. */
export const ModelBenchmarkSchema = z.strictObject({
  name: z.string().min(1).max(64),
  score: z.number().finite(),
  unit: z.string().min(1).max(32),
  source: z.string().min(1).max(200),
  measured_at: IsoDateSchema,
  harness: z.string().min(1).max(64).optional(),
  effort: z.string().min(1).max(32).optional(),
});

/** List prices in USD per million tokens as of a date; at least one rate must be given. */
export const ModelPriceSchema = z.strictObject({
  input_usd_per_mtok: z.number().finite().nonnegative().optional(),
  output_usd_per_mtok: z.number().finite().nonnegative().optional(),
  cached_input_usd_per_mtok: z.number().finite().nonnegative().optional(),
  as_of: IsoDateSchema,
  source: z.string().min(1).max(200).optional(),
});
const MODEL_PRICE_RATE_FIELDS = ["input_usd_per_mtok", "output_usd_per_mtok", "cached_input_usd_per_mtok"] as const;

/** How well a model fits a role: 1 = weak, 2 = adequate, 3 = strong. */
const RoleFitScoreSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

/** Why `role` cannot key a per-role model field, or undefined when it is a canonical role id. */
function canonicalRoleProblem(field: string, role: string): string | undefined {
  if (Object.hasOwn(ROLES, role)) return undefined;
  const canonical = resolveRoleId(role);
  const hint = Object.hasOwn(ROLES, canonical) && canonical !== role ? `; "${role}" is an alias, use "${canonical}"` : "";
  return `${field} entry ${JSON.stringify(role)} is not a canonical role${hint}; use one of ${Object.keys(ROLES).join(", ")}`;
}

type ModelPoolFields = {
  efforts: string[];
  default_effort: string;
  role_fit?: Record<string, 1 | 2 | 3> | undefined;
  capabilities?: string[] | undefined;
  modalities?: string[] | undefined;
  effort_profile?: Record<string, z.output<typeof EffortProfileEntrySchema>> | undefined;
  benchmarks?: Array<z.output<typeof ModelBenchmarkSchema>> | undefined;
  price?: z.output<typeof ModelPriceSchema> | undefined;
};

/** Cross-field rules of the structured model-pool fields; each one is checked against the efforts the (merged) card supports. */
function validateModelPoolFields(model: ModelPoolFields, ctx: z.RefinementCtx): void {
  for (const role of Object.keys(model.role_fit ?? {})) {
    const problem = canonicalRoleProblem("role_fit", role);
    if (problem) ctx.addIssue({ code: "custom", path: ["role_fit", role], message: problem });
  }
  addDuplicateIssues(model.capabilities, "capabilities", ctx);
  addDuplicateIssues(model.modalities, "modalities", ctx);
  for (const effort of Object.keys(model.effort_profile ?? {})) {
    if (model.efforts.includes(effort)) continue;
    ctx.addIssue({
      code: "custom", path: ["effort_profile", effort],
      message: `effort_profile entry ${JSON.stringify(effort)} is not one of the model's efforts (${model.efforts.join(", ")})`,
    });
  }
  const profile = model.effort_profile;
  if (profile && Object.hasOwn(profile, model.default_effort) && profile[model.default_effort].avoid === true) {
    ctx.addIssue({
      code: "custom", path: ["effort_profile", model.default_effort, "avoid"],
      message: `effort_profile marks the default effort ${JSON.stringify(model.default_effort)} as avoid; pick another default_effort or drop avoid`,
    });
  }
  model.benchmarks?.forEach((benchmark, position) => {
    if (benchmark.effort === undefined || model.efforts.includes(benchmark.effort)) return;
    ctx.addIssue({
      code: "custom", path: ["benchmarks", position, "effort"],
      message: `benchmarks effort ${JSON.stringify(benchmark.effort)} is not one of the model's efforts (${model.efforts.join(", ")})`,
    });
  });
  if (model.price && MODEL_PRICE_RATE_FIELDS.every((field) => model.price?.[field] === undefined)) {
    ctx.addIssue({ code: "custom", path: ["price"], message: `price needs at least one of ${MODEL_PRICE_RATE_FIELDS.join(", ")}` });
  }
}

export const ModelSchema = z.strictObject({
  harness: z.string().min(1),
  cli_model: z.string().min(1).optional(),
  cli_provider: z.string().min(1).optional(),
  vendor_family: z.string().min(1).max(64).optional(),
  display_name: z.string().min(1),
  /** One or two sentences on what the model is; shown next to the card, never parsed. */
  description: z.string().max(280).optional(),
  tier: z.enum(["deep", "standard", "light", "specialist"]),
  efforts: z.array(z.string().min(1)).min(1),
  default_effort: z.string().min(1),
  cost_tier: z.enum(COST_TIERS),
  cost_note: z.string().default(""),
  speed_note: z.string().default(""),
  context_window: z.number().int().positive().optional(),
  strengths: z.array(z.string()).default([]),
  weaknesses: z.array(z.string()).default([]),
  best_for: z.array(z.string()).default([]),
  avoid_for: z.array(z.string()).default([]),
  /** Structured counterpart of the prose `avoid_for`: canonical role ids this model must not be routed to (checked against `ROLES`). */
  avoid_roles: z.array(z.string().min(1)).optional(),
  /** Per canonical role id, how well the model fits it (1 weak, 2 adequate, 3 strong). */
  role_fit: z.record(z.string(), RoleFitScoreSchema).optional(),
  capabilities: z.array(z.enum(MODEL_CAPABILITIES)).optional(),
  modalities: z.array(z.enum(MODEL_MODALITIES)).optional(),
  /** Per effort the model supports: its ladder rank, relative cost and latency, and whether to avoid it. */
  effort_profile: z.record(z.string(), EffortProfileEntrySchema).optional(),
  benchmarks: z.array(ModelBenchmarkSchema).max(MAX_MODEL_BENCHMARKS).optional(),
  price: ModelPriceSchema.optional(),
  speed_tier: z.enum(MODEL_SPEED_TIERS).optional(),
  checked_at: IsoDateSchema.optional(),
  source: z.enum(MODEL_SOURCES).optional(),
  metadata_quality: z.enum(METADATA_QUALITIES).optional(),
  discovered_at: IsoDateOrDateTimeSchema.optional(),
  template_id: z.string().min(1).optional(),
  ...entityMetadata,
}).superRefine((model, ctx) => {
  if (!model.efforts.includes(model.default_effort)) {
    ctx.addIssue({ code: "custom", path: ["default_effort"], message: "default_effort must be included in efforts" });
  }
  model.avoid_roles?.forEach((role, position) => {
    const problem = canonicalRoleProblem("avoid_roles", role);
    if (problem) ctx.addIssue({ code: "custom", path: ["avoid_roles", position], message: problem });
  });
  validateModelPoolFields(model, ctx);
  if (mayOmitCardFacts(model)) return;
  for (const field of ["context_window", "checked_at"] as const) {
    if (model[field] === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: `${field} is required (only unreviewed discovered cards may omit it)`,
      });
    }
  }
});

/** Optional fields a sparse override may clear again through `_unset`, so an inherited value can be removed. */
export const HARNESS_UNSETTABLE_FIELDS = [
  "profile", "default_upstream_provider", "write_permission_mode", "inherit_mcp", "mcp_allowlist", "extra_args", "max_concurrency",
  "model_discovery", "api_base", "api_key_env", "auth_mode",
] as const;
export const MODEL_UNSETTABLE_FIELDS = [
  "cli_model", "cli_provider", "vendor_family", "context_window", "checked_at", "source", "metadata_quality", "discovered_at",
  "template_id", "avoid_roles",
  "description", "role_fit", "capabilities", "modalities", "effort_profile", "benchmarks", "price", "speed_tier",
] as const;

/** `_unset` exists only in the sparse user file: the resolver applies it and strips it from the resolved entity. */
export const HarnessUnsetSchema = z.array(z.enum(HARNESS_UNSETTABLE_FIELDS));
export const ModelUnsetSchema = z.array(z.enum(MODEL_UNSETTABLE_FIELDS));

/** Measured typical run times of one model in seconds; a planning hint, never a limit. */
export const ModelLatencySchema = z.strictObject({
  readonly_p50_sec: z.number().positive().optional(),
  readonly_p90_sec: z.number().positive().optional(),
  write_p50_sec: z.number().positive().optional(),
  write_p90_sec: z.number().positive().optional(),
});

export const CatalogSchema = z.strictObject({
  schema_version: z.literal(1),
  defaults: DefaultsSchema.prefault({}),
  aliases: z.record(z.string(), z.string().min(1)).default({}),
  harnesses: z.record(z.string(), HarnessSchema).default({}),
  models: z.record(z.string(), ModelSchema).default({}),
  /** Optional latency hints by model id. */
  latency: z.record(z.string(), ModelLatencySchema).optional(),
  /** Per canonical role: persona source and skill hints (keys are checked against the role registry when resolved). */
  roles: z.record(z.string(), RoleOverrideSchema).default({}),
});

/** The v0.4.0 defaults keys: always present in parsed output, optional for callers that build a legacy `DefaultsConfig` by hand. */
type V040DefaultsKeys = "dirty_worktree_snapshot" | "max_review_rounds" | "max_extensions" | "worktree_seed";
/** The swarm-control defaults keys: always present in parsed output, optional for callers that build a legacy `DefaultsConfig` by hand. */
type SwarmControlDefaultsKeys =
  | "require_verified_apply"
  | "max_jobs_per_plan"
  | "max_wall_clock_sec_per_plan"
  | "max_cost_usd_per_plan"
  | "plan_wind_down_ratio"
  | "max_consecutive_plan_failures";
/** The role-persona defaults keys: always present in parsed output, optional for callers that build a legacy `DefaultsConfig` by hand. */
type RolePersonaDefaultsKeys = "role_personas";
/** The role-floor defaults keys: always present in parsed output, optional for callers that build a legacy `DefaultsConfig` by hand. */
type RoleFloorDefaultsKeys = "enforce_role_floors";
/** The routing-policy defaults keys that carry a schema default: always present in parsed output, optional for a hand-built `DefaultsConfig`. */
type RoutingPolicyDefaultsKeys = "max_node_reroutes";
type OptionalDefaultsKeys =
  | V040DefaultsKeys | SwarmControlDefaultsKeys | RolePersonaDefaultsKeys | RoleFloorDefaultsKeys | RoutingPolicyDefaultsKeys;
export type DefaultsConfig = Omit<z.output<typeof DefaultsSchema>, OptionalDefaultsKeys> & Partial<Pick<z.output<typeof DefaultsSchema>, OptionalDefaultsKeys>>;
export type HarnessConfig = z.output<typeof HarnessSchema>;
export type ModelConfig = z.output<typeof ModelSchema> & { cli_model: string };
export type ModelLatency = z.output<typeof ModelLatencySchema>;
/** `defaults` stays source-compatible with legacy callers that omit the v0.4.0 keys; parsing through `CatalogSchema` always fills them. */
export type Catalog = Omit<z.output<typeof CatalogSchema>, "models" | "defaults" | "roles"> & {
  models: Record<string, ModelConfig>;
  defaults: DefaultsConfig;
  /** Always filled when parsed through `CatalogSchema`; optional for callers that build a legacy catalog by hand. */
  roles?: Record<string, RoleOverrideConfig>;
};

export type DefaultsPatch = Partial<DefaultsConfig>;
export type HarnessPatch = Partial<HarnessConfig> & { _unset?: Array<(typeof HARNESS_UNSETTABLE_FIELDS)[number]> };
export type ModelPatch = Partial<ModelConfig> & { _unset?: Array<(typeof MODEL_UNSETTABLE_FIELDS)[number]> };
export type RolePatch = Partial<RoleOverrideConfig> & { _unset?: Array<(typeof ROLE_UNSETTABLE_FIELDS)[number]> };

// Entity values stay `unknown` here so one malformed entity (for example `models.broken = false`) cannot fail the whole
// file; the resolver checks each entity on its own and quarantines only the broken one.
const entityOverrides = z.record(z.string(), z.unknown());

// Validate entities after merging, so an override only has to supply changed fields. Strict on purpose: every key here is
// active. The retired preset keys of an old user file are taken out by the resolver before this schema sees the file.
export const OverridesSchema = z.strictObject({
  schema_version: z.literal(1).optional(),
  defaults: z.record(z.string(), z.unknown()).optional(),
  aliases: z.record(z.string(), z.unknown()).optional(),
  harnesses: entityOverrides.optional(),
  models: entityOverrides.optional(),
  /** Optional latency hints by model id; entries are validated per model when the config is resolved. */
  latency: z.record(z.string(), z.unknown()).optional(),
  /** Sparse `[roles.<role>]` tables; each is validated (and quarantined on its own) when the config is resolved. */
  roles: entityOverrides.optional(),
});

export type ConfigOverrides = z.output<typeof OverridesSchema>;
