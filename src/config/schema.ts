import { z } from "zod";
import { DRIVER_KINDS, DRIVER_METADATA, LEGACY_WRITE_PERMISSION_MODES } from "../drivers.js";

/** Longest MCP server name an allowlist entry may hold. */
export const MAX_MCP_ALLOWLIST_NAME_CHARS = 128;
/** Most MCP server names one allowlist may hold. */
export const MAX_MCP_ALLOWLIST_ENTRIES = 64;

/** Trimmed names in first-seen order without repeats. */
function dedupePreservingOrder(names: readonly string[]): string[] {
  return [...new Set(names)];
}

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

export const ModelSchema = z.strictObject({
  harness: z.string().min(1),
  cli_model: z.string().min(1).optional(),
  cli_provider: z.string().min(1).optional(),
  vendor_family: z.string().min(1).max(64).optional(),
  display_name: z.string().min(1),
  tier: z.enum(["deep", "standard", "light", "specialist"]),
  efforts: z.array(z.string().min(1)).min(1),
  default_effort: z.string().min(1),
  cost_tier: z.enum(["low", "medium", "high", "premium"]),
  cost_note: z.string().default(""),
  speed_note: z.string().default(""),
  context_window: z.number().int().positive().optional(),
  strengths: z.array(z.string()).default([]),
  weaknesses: z.array(z.string()).default([]),
  best_for: z.array(z.string()).default([]),
  avoid_for: z.array(z.string()).default([]),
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
  "template_id",
] as const;

/** `_unset` exists only in the sparse user file: the resolver applies it and strips it from the resolved entity. */
export const HarnessUnsetSchema = z.array(z.enum(HARNESS_UNSETTABLE_FIELDS));
export const ModelUnsetSchema = z.array(z.enum(MODEL_UNSETTABLE_FIELDS));

export const PresetRoleSchema = z.strictObject({
  harness: z.string(),
  model: z.string(),
  effort: z.string(),
});

/** Partial route replacing a preset role's route for one effort tier; omitted fields keep the role's own value. */
export const PresetRoleOverrideSchema = z.strictObject({
  harness: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
});

/** Per role: the route to use for fast and for deep subtasks instead of the role's standard route. */
export const EffortTiersSchema = z.strictObject({
  fast: PresetRoleOverrideSchema.optional(),
  deep: PresetRoleOverrideSchema.optional(),
});

export const PresetSchema = z.strictObject({
  description: z.string(),
  roles: z.record(z.string(), PresetRoleSchema),
  /** Optional per-role routes for fast and deep subtasks; a preset without it routes every subtask through `roles`. */
  effort_tiers: z.record(z.string(), EffortTiersSchema).optional(),
  ...entityMetadata,
});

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
  presets: z.record(z.string(), PresetSchema).default({}),
  /** Optional latency hints by model id. */
  latency: z.record(z.string(), ModelLatencySchema).optional(),
});

/** The v0.4.0 defaults keys: always present in parsed output, optional for callers that build a legacy `DefaultsConfig` by hand. */
type V040DefaultsKeys = "dirty_worktree_snapshot" | "max_review_rounds" | "max_extensions" | "worktree_seed";
export type DefaultsConfig = Omit<z.output<typeof DefaultsSchema>, V040DefaultsKeys> & Partial<Pick<z.output<typeof DefaultsSchema>, V040DefaultsKeys>>;
export type HarnessConfig = z.output<typeof HarnessSchema>;
export type ModelConfig = z.output<typeof ModelSchema> & { cli_model: string };
export type PresetRole = z.output<typeof PresetRoleSchema>;
export type PresetRoleOverride = z.output<typeof PresetRoleOverrideSchema>;
export type ModelLatency = z.output<typeof ModelLatencySchema>;
export type PresetConfig = z.output<typeof PresetSchema>;
/** `defaults` stays source-compatible with legacy callers that omit the v0.4.0 keys; parsing through `CatalogSchema` always fills them. */
export type Catalog = Omit<z.output<typeof CatalogSchema>, "models" | "defaults"> & {
  models: Record<string, ModelConfig>;
  defaults: DefaultsConfig;
};

export type DefaultsPatch = Partial<DefaultsConfig>;
export type HarnessPatch = Partial<HarnessConfig> & { _unset?: Array<(typeof HARNESS_UNSETTABLE_FIELDS)[number]> };
export type ModelPatch = Partial<ModelConfig> & { _unset?: Array<(typeof MODEL_UNSETTABLE_FIELDS)[number]> };
export type PresetPatch = Partial<Omit<PresetConfig, "roles">> & {
  roles?: Record<string, Partial<PresetRole> | null>;
};

// Entity values stay `unknown` here so one malformed entity (for example `models.broken = false`) cannot fail the whole
// file; the resolver checks each entity on its own and quarantines only the broken one.
const entityOverrides = z.record(z.string(), z.unknown());

// Validate entities after merging, so an override only has to supply changed fields.
export const OverridesSchema = z.strictObject({
  schema_version: z.literal(1).optional(),
  defaults: z.record(z.string(), z.unknown()).optional(),
  aliases: z.record(z.string(), z.unknown()).optional(),
  harnesses: entityOverrides.optional(),
  models: entityOverrides.optional(),
  presets: entityOverrides.optional(),
  /** Optional latency hints by model id; entries are validated per model when the config is resolved. */
  latency: z.record(z.string(), z.unknown()).optional(),
});

export type ConfigOverrides = z.output<typeof OverridesSchema>;
