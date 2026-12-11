/**
 * Deterministic model-pool selection (new module): picks and ranks models for a role straight from the model cards, with no
 * preset in between. Every eligible candidate passes the one route admission gate (`admitRoute`, source "pool"), so a pool pick
 * is never refused for a rule the gate applies elsewhere. Ranking has no randomness and no clock: the same config, health and
 * input always produce the same order, ending in the model id so even a full tie is stable.
 */
import { effectivePiModelProvider } from "../adapters/pi.js";
import { DRIVER_SECURITY_GUARANTEES } from "../adapters/registry.js";
import { DRIVER_METADATA } from "../drivers.js";
import type { ConfigSnapshot, ResolvedHarness, ResolvedModel } from "../config/resolver.js";
import type { EffortLadderLevel } from "../config/schema.js";
import { envelopeSatisfiesRequirements, resolveExecutionEnvelope } from "./capabilities.js";
import {
  COMPLEXITY_EXEMPT_ROLES, COST_RANK, EFFORT_RANK, admitRoute, canonicalModelId, effortRank, isMaxEffort, nativeRouteEffort,
  type RouteAdmission,
} from "./admission.js";
import {
  getRoleDefinition, inferVendorFamily, isKnownVendor, isVerdictFloorRole, keywordsForRole, resolveRoleId, roleQualityFloor,
} from "../roles/registry.js";
import type { RuntimeDegradation } from "../runtime/runner.js";
import type {
  DriverKind, ExecutionEnvelope, HarnessHealth, ModelFreshness, ModelTier, RunMode, SecurityGuarantee, SubtaskComplexity,
  SubtaskRequirements,
} from "../types.js";

/** Most cached selections one memo keeps; a plan has far fewer distinct (role, mode, requires, vendors, complexity) keys. */
const MAX_MEMO_ENTRIES = 256;

type EffortCard = Pick<ResolvedModel, "efforts" | "default_effort"> & { effort_profile?: ResolvedModel["effort_profile"] };

// ---------------------------------------------------------------------------
// Effort resolution
// ---------------------------------------------------------------------------

interface RankedEffort {
  effort: string;
  rank: number;
}

/** Maps a catalog effort to the effort the route really runs at (see `nativeRouteEffort`); the identity when the driver is unknown. */
type NativeEffortOf = (effort: string) => string;
const IDENTITY_EFFORT: NativeEffortOf = (effort) => effort;

function isAvoided(model: EffortCard, effort: string): boolean {
  const profile = model.effort_profile;
  return profile !== undefined && Object.hasOwn(profile, effort) && profile[effort].avoid === true;
}

/**
 * The efforts an automatic pick may use: supported and not avoided, never `max` unless the model supports nothing else
 * that is allowed. Ranked ones are returned weakest first (card order breaks ties); opaque ones (no known rank) come last.
 */
function pickableEfforts(model: EffortCard, nativeOf: NativeEffortOf): { ranked: RankedEffort[]; opaque: string[] } {
  const allowed = model.efforts.filter((effort) => !isAvoided(model, effort));
  const withoutMax = allowed.filter((effort) => !isMaxEffort(nativeOf(effort)));
  const pool = withoutMax.length > 0 ? withoutMax : allowed;
  const ranked: Array<RankedEffort & { position: number }> = [];
  const opaque: string[] = [];
  pool.forEach((effort, position) => {
    const rank = effortRank(nativeOf(effort), model);
    if (rank === undefined) opaque.push(effort);
    else ranked.push({ effort, rank, position });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.position - b.position);
  return { ranked: ranked.map(({ effort, rank }) => ({ effort, rank })), opaque };
}

/** The ladder entry closest in strength to `rank` (the weaker one on a tie), or undefined when the ladder is empty. */
function nearestRanked(ladder: readonly RankedEffort[], rank: number): RankedEffort | undefined {
  let best: RankedEffort | undefined;
  for (const entry of ladder) {
    if (best === undefined || Math.abs(entry.rank - rank) < Math.abs(best.rank - rank)) best = entry;
  }
  return best;
}

/**
 * The effort an automatic pool pick of `roleId` runs `model` at. It starts from the model's `default_effort`, steps off an
 * avoided effort (or off `max` when anything else is allowed) to the nearest allowed one, lifts a role with a medium effort
 * floor to the weakest allowed effort that meets it, shifts one step down ("fast") or up ("deep") for a role that follows
 * complexity, and finally stays within `max_effort`. `max` is NEVER returned: when the model supports nothing else (`["max"]`),
 * or stepping off `max` would land on an effort weaker than `high` (`["off", "max"]`), the model has no acceptable effort for an
 * implicit pick and the result is `undefined`, so the pool skips the card instead of running `max` or collapsing to a weak effort.
 * When nothing allowed fits a floor or the ceiling the effort is left as it is, so the admission gate refuses the route
 * instead of the effort being silently weakened to nothing.
 */
export function resolvePoolEffort(
  roleId: string, model: EffortCard, complexity: SubtaskComplexity | undefined, maxEffort: EffortLadderLevel | undefined,
  nativeOf: NativeEffortOf = IDENTITY_EFFORT,
): string | undefined {
  const canonicalRole = resolveRoleId(roleId);
  const { ranked, opaque } = pickableEfforts(model, nativeOf);
  const rankOf = (effort: string): number | undefined => effortRank(nativeOf(effort), model);
  const allowedNames = new Set([...ranked.map(({ effort }) => effort), ...opaque]);
  const startRank = rankOf(model.default_effort);
  let effort = allowedNames.has(model.default_effort) ? model.default_effort
    : startRank !== undefined ? (nearestRanked(ranked, startRank)?.effort ?? opaque[0] ?? model.default_effort)
      : (opaque[0] ?? ranked[0]?.effort ?? model.default_effort);
  // Stepping off a `max` default must land on a strong effort: a ladder like ["off", "max"] keeps `max` instead of collapsing to "off".
  if (isMaxEffort(nativeOf(model.default_effort)) && effort !== model.default_effort && model.efforts.includes(model.default_effort) &&
      !isAvoided(model, model.default_effort)) {
    const steppedRank = rankOf(effort);
    if (steppedRank !== undefined && steppedRank < EFFORT_RANK.high) effort = model.default_effort;
  }

  const needsMedium = roleQualityFloor(canonicalRole)?.minEffort === "medium";
  const meetsFloor = (rank: number | undefined): boolean => !needsMedium || (rank !== undefined && rank >= EFFORT_RANK.medium);
  const withinCeiling = (rank: number | undefined): boolean =>
    maxEffort === undefined || (rank !== undefined && rank <= EFFORT_RANK[maxEffort]);

  if (!meetsFloor(rankOf(effort))) {
    effort = ranked.find(({ rank }) => meetsFloor(rank))?.effort ?? effort;
  }

  const shift = complexity === "fast" ? -1 : complexity === "deep" ? 1 : 0;
  if (shift !== 0 && !COMPLEXITY_EXEMPT_ROLES.has(canonicalRole)) {
    const position = ranked.findIndex((entry) => entry.effort === effort);
    const target = position < 0 ? undefined : ranked[position + shift];
    if (target && meetsFloor(target.rank) && withinCeiling(target.rank)) effort = target.effort;
  }

  if (maxEffort !== undefined && !withinCeiling(rankOf(effort))) {
    effort = ranked.filter(({ rank }) => withinCeiling(rank)).at(-1)?.effort ?? effort;
  }
  return isMaxEffort(nativeOf(effort)) ? undefined : effort;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

/** What excludes a model from every pool pick of a run: caller exclusions and the runner's live failure cooldowns. */
export interface PoolFilters {
  excludeHarnesses?: readonly string[];
  excludeModels?: readonly string[];
  runtimeDegradations?: readonly RuntimeDegradation[];
}

export interface PoolSelectionInput {
  config: ConfigSnapshot;
  /** The role to pick for; aliases resolve. */
  roleId: string;
  mode: RunMode;
  /** Probe results per harness; without them every harness counts as ready. */
  health?: Record<string, HarnessHealth>;
  filters?: PoolFilters;
  /** Only candidates whose execution envelope satisfies these requirements (and are ready) are eligible. */
  requires?: SubtaskRequirements;
  complexity?: SubtaskComplexity;
  /** Vendor families to stay independent of: a known vendor outside the set ranks before an overlapping or unknown one. */
  avoidVendors?: ReadonlySet<string>;
  /** Only models of this harness. */
  harnessOnly?: string;
  /** Drop a candidate whose harness is not installed or not authenticated, instead of ranking it last. */
  requireReady?: boolean;
}

/** How sure the probe is that a harness can run now: ready, installed with an unverified login, or neither. */
export type PoolReadiness = "ready" | "unknown" | "unavailable";
const READINESS_ORDER: Readonly<Record<PoolReadiness, number>> = { ready: 0, unknown: 1, unavailable: 2 };

export interface PoolCandidate {
  modelId: string;
  model: ResolvedModel;
  harness: ResolvedHarness;
  /** The vendor family the planner infers for the model (never empty; "unknown" when it cannot be told). */
  vendor: string;
  /** The effort the pick would run at (see {@link resolvePoolEffort}). */
  effort: string;
  readiness: PoolReadiness;
  /** The model's `role_fit` score for the role (0 when unrated). */
  roleFit: number;
  /** Position in the role's `prefer_models` (0 is best); undefined when the model is not listed. */
  preferIndex: number | undefined;
  admission: RouteAdmission;
}

/** True when the driver's adapter contract is verified (not experimental); an unregistered driver counts as unverified. */
function hasVerifiedContract(driver: DriverKind): boolean {
  return DRIVER_METADATA[driver]?.contract === "verified";
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lookup<T>(table: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** The role's `prefer_models` as canonical model ids, best first; an unresolvable entry keeps its slot so positions stay stable. */
function preferredModelIds(config: ConfigSnapshot, canonicalRole: string): string[] {
  return (lookup(config.roles, canonicalRole)?.prefer_models ?? []).map((id) => canonicalModelId(config, id));
}

// The helpers below are the one definition of each candidate fact (health, readiness, sandbox, envelope, cooldown, exclusion).
// The pool ranks with them and the plan preview reads the same ones, so the two can never disagree about a model.

/**
 * The harness health as it applies to one model. Pi authenticates per upstream provider and its probe checks only the
 * harness's default provider, so for a model routed to another provider that result (ready or not) says nothing: the
 * auth status becomes "unknown" instead of blocking or favouring a model whose own provider was never checked.
 */
export function healthForModel(
  probe: HarnessHealth | undefined, model: ResolvedModel, harness: Pick<ResolvedHarness, "driver" | "default_upstream_provider">,
): HarnessHealth | undefined {
  if (!probe || probe.auth_status === "unknown" || harness.driver !== "pi") return probe;
  const provider = effectivePiModelProvider(model);
  return provider === undefined || provider === harness.default_upstream_provider ? probe : { ...probe, auth_status: "unknown" };
}

/** Without any probe data every harness counts as ready. */
export function readinessOf(
  health: Record<string, HarnessHealth> | undefined, model: ResolvedModel, harness: Pick<ResolvedHarness, "driver" | "default_upstream_provider">,
): PoolReadiness {
  if (!health) return "ready";
  const probe = healthForModel(Object.hasOwn(health, model.harness) ? health[model.harness] : undefined, model, harness);
  if (!probe?.installed || probe.auth_status === "unauthenticated") return "unavailable";
  return probe.auth_status === "ready" ? "ready" : "unknown";
}

export function securityGuaranteeFor(driver: DriverKind, mode: RunMode, probe?: HarnessHealth): SecurityGuarantee {
  // A driver without a registered adapter gets the most conservative guarantee.
  return probe?.security_guarantees?.[mode] ?? DRIVER_SECURITY_GUARANTEES[driver]?.[mode] ?? "unsandboxed";
}

/** Readonly work always needs a real guarantee; unsandboxed writes depend on `allow_unsandboxed_write`. */
export function sandboxAllows(config: Pick<ConfigSnapshot, "defaults">, mode: RunMode, guarantee: SecurityGuarantee): boolean {
  return mode === "readonly" ? guarantee !== "unsandboxed" : config.defaults.allow_unsandboxed_write || guarantee !== "unsandboxed";
}

/** The access envelope a harness offers in `mode`: probed when known, else the driver's static table. */
export function harnessEnvelope(harness: ResolvedHarness, mode: RunMode, probe: HarnessHealth | undefined): ExecutionEnvelope | undefined {
  return resolveExecutionEnvelope(harness.driver, mode, { harness, ...(probe ? { health: probe } : {}) });
}

/** True when the harness's envelope in `mode` is known and satisfies `requires`. */
export function envelopeAllows(harness: ResolvedHarness, mode: RunMode, probe: HarnessHealth | undefined, requires: SubtaskRequirements): boolean {
  const envelope = harnessEnvelope(harness, mode, probe);
  return envelope !== undefined && envelopeSatisfiesRequirements(envelope, requires).ok;
}

/** The live failure cooldown that still covers the model (its own, or its whole harness's), if any. */
export function activeDegradation(
  modelId: string, harnessId: string, degradations: readonly RuntimeDegradation[] | undefined, nowMs: number = Date.now(),
): RuntimeDegradation | undefined {
  return degradations?.find((entry) => Date.parse(entry.expires_at) > nowMs && entry.harness === harnessId &&
    (entry.scope === "harness" || entry.model === modelId));
}

/**
 * True when a caller exclusion removes the model. `excludeModels` must already hold canonical ids; an excluded harness still
 * serves a route that names it explicitly (`explicitHarness`).
 */
export function isExcluded(
  modelId: string, harnessId: string, filters: Pick<PoolFilters, "excludeHarnesses" | "excludeModels"> | undefined, explicitHarness?: string,
): boolean {
  if (filters?.excludeModels?.includes(modelId)) return true;
  return harnessId !== explicitHarness && (filters?.excludeHarnesses?.includes(harnessId) ?? false);
}

/** How many of a card's notes match at least one of the role's keywords. */
export function countHits(notes: readonly string[], keywords: readonly RegExp[]): number {
  return notes.filter((note) => keywords.some((keyword) => keyword.test(note))).length;
}

const TIER_STRENGTH: Readonly<Record<ModelTier, number>> = { deep: 2, standard: 1, specialist: 1, light: 0 };
const FRESHNESS_ORDER: Readonly<Record<ModelFreshness, number>> = { fresh: 0, stale: 1, unknown: 2 };
const SPEED_ORDER: Readonly<Record<string, number>> = { fast: 0, medium: 1, slow: 2 };
const UNRATED_SPEED = 3;
/** A reviewed or curated card outranks an auto-generated template or baseline card when everything else ties. */
const METADATA_QUALITY_ORDER: Readonly<Record<NonNullable<ResolvedModel["metadata_quality"]>, number>> = { curated: 0, reviewed: 0, template: 1, baseline: 2 };

/**
 * Every model that may serve `roleId` in `mode`, best first. A model is eligible when it and its harness are enabled, it is
 * not excluded or cooling down, its sandbox guarantee allows the mode, its envelope satisfies `requires`, and the admission
 * gate accepts it (operator policy, and the role floor under `enforce_role_floors`) at the effort a pool pick would use. A model
 * that lists the role in `avoid_roles` is never eligible, whether or not floors are enforced.
 *
 * Order, each key breaking the previous one's ties: probe readiness (ready, unverified login, unavailable); the role's
 * `prefer_models` position; `role_fit` (3 first); no `avoid_for` note naming the role (before any cost or speed tie-break);
 * vendor independence from `avoidVendors`; the role's preferred tier (deep for a verdict role); freshness (fresh, stale, unknown); cost (cheapest first; for a verdict role the strongest tier first, then
 * cheapest); `speed_tier`; role-keyword hits on `best_for`/`strengths`; card metadata quality (curated or reviewed before
 * template before baseline); a verified driver contract before an experimental one; the model id in code-point order.
 */
export function rankPoolCandidates(input: PoolSelectionInput): PoolCandidate[] {
  const { config, mode, health, filters, requires, complexity, harnessOnly } = input;
  const canonicalRole = resolveRoleId(input.roleId);
  const maxEffort = config.defaults.max_effort;
  const nowMs = Date.now();
  const preferred = preferredModelIds(config, canonicalRole);
  const avoidVendors = new Set([...(input.avoidVendors ?? [])].map((vendor) => vendor.trim().toLowerCase()));
  const verdictRole = isVerdictFloorRole(canonicalRole);
  const preferredTier: ModelTier | undefined = verdictRole ? "deep" : getRoleDefinition(canonicalRole)?.preferredTier;
  const keywords = keywordsForRole(canonicalRole);
  // Exclusions may name aliases; they are compared as canonical ids.
  const exclusions = {
    excludeHarnesses: filters?.excludeHarnesses,
    excludeModels: filters?.excludeModels?.map((id) => canonicalModelId(config, id)),
  };

  const eligible: PoolCandidate[] = [];
  for (const [modelId, model] of Object.entries(config.models)) {
    if (!model.enabled) continue;
    const harness = lookup(config.harnesses, model.harness);
    if (!harness?.enabled) continue;
    if (harnessOnly !== undefined && model.harness !== harnessOnly) continue;
    if (isExcluded(modelId, model.harness, exclusions, harnessOnly)) continue;
    if (activeDegradation(modelId, model.harness, filters?.runtimeDegradations, nowMs)) continue;
    const probe = health && Object.hasOwn(health, model.harness) ? health[model.harness] : undefined;
    if (!sandboxAllows(config, mode, securityGuaranteeFor(harness.driver, mode, probe))) continue;
    const readiness = readinessOf(health, model, harness);
    if (requires && (!envelopeAllows(harness, mode, probe, requires) || readiness === "unavailable")) continue;
    if (input.requireReady && readiness === "unavailable") continue;
    const effort = resolvePoolEffort(canonicalRole, model, complexity, maxEffort, (value) => nativeRouteEffort(harness, model, value));
    // No acceptable effort short of `max`: such a card is never picked implicitly. That includes a card whose catalog effort is
    // fine but whose CLI model name pins `max` itself (an Antigravity `<model>-max`): the CLI honours the name over the effort.
    if (effort === undefined || isMaxEffort(nativeRouteEffort(harness, model, effort))) continue;
    const admission = admitRoute({ config, role: canonicalRole, candidate: { modelId, model, harness }, effort, selectionSource: "pool" });
    if (!admission.ok || admission.floor?.avoidedByRole) continue;
    const index = preferred.indexOf(modelId);
    eligible.push({
      modelId, model, harness, effort, readiness, admission,
      vendor: inferVendorFamily(model, harness.driver, harness.default_upstream_provider).trim().toLowerCase(),
      roleFit: lookup(model.role_fit, canonicalRole) ?? 0,
      preferIndex: index < 0 ? undefined : index,
    });
  }

  const independence = (candidate: PoolCandidate): number =>
    avoidVendors.size === 0 || (isKnownVendor(candidate.vendor) && !avoidVendors.has(candidate.vendor)) ? 0 : 1;
  const keywordScore = ({ model }: PoolCandidate): number =>
    countHits(model.best_for, keywords) * 10 + countHits(model.strengths, keywords) * 5 - countHits(model.avoid_for, keywords) * 15;
  // A card whose `avoid_for` names the role must lose to every card that does not, before vendor, cost or speed can promote it:
  // otherwise a cost tie would pick it and the preview would warn `role_avoided_model` about the pool's own pick.
  const avoidsRole = ({ admission, model }: PoolCandidate): number =>
    Number((admission.floor?.avoidedNotes.length ?? 0) > 0 || countHits(model.avoid_for, keywords) > 0);
  const scored = eligible.map((candidate) => ({ candidate, keyword: keywordScore(candidate) }));

  return scored.sort((a, b) => {
    const x = a.candidate;
    const y = b.candidate;
    return READINESS_ORDER[x.readiness] - READINESS_ORDER[y.readiness] ||
      (x.preferIndex ?? Number.POSITIVE_INFINITY) - (y.preferIndex ?? Number.POSITIVE_INFINITY) ||
      y.roleFit - x.roleFit ||
      avoidsRole(x) - avoidsRole(y) ||
      independence(x) - independence(y) ||
      Number(y.model.tier === preferredTier) - Number(x.model.tier === preferredTier) ||
      FRESHNESS_ORDER[x.model.freshness] - FRESHNESS_ORDER[y.model.freshness] ||
      (verdictRole ? TIER_STRENGTH[y.model.tier] - TIER_STRENGTH[x.model.tier] : 0) ||
      COST_RANK[x.model.cost_tier] - COST_RANK[y.model.cost_tier] ||
      (SPEED_ORDER[x.model.speed_tier ?? ""] ?? UNRATED_SPEED) - (SPEED_ORDER[y.model.speed_tier ?? ""] ?? UNRATED_SPEED) ||
      b.keyword - a.keyword ||
      METADATA_QUALITY_ORDER[x.model.metadata_quality ?? "curated"] - METADATA_QUALITY_ORDER[y.model.metadata_quality ?? "curated"] ||
      Number(hasVerifiedContract(y.harness.driver)) - Number(hasVerifiedContract(x.harness.driver)) ||
      compareText(x.modelId, y.modelId);
  }).map(({ candidate }) => candidate);
}

/** The best-ranked pool candidate for the role, or undefined when none is eligible. */
export function selectFromPool(input: PoolSelectionInput): PoolCandidate | undefined {
  return rankPoolCandidates(input)[0];
}

// ---------------------------------------------------------------------------
// Peer memoization
// ---------------------------------------------------------------------------

/** A stable JSON form: object keys sorted, arrays kept in order, so equal requirements always give one key. */
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => compareText(a, b));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableKey(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export type PoolMemoInput = Omit<PoolSelectionInput, "config" | "health" | "filters">;

/**
 * Caches pool picks for one fixed config, probe snapshot and set of exclusions, so peer deliverables of a workflow that ask for
 * the same (role, mode, requires, avoided vendors, complexity) always get the same model instead of re-ranking. Build one memo
 * per plan: a different config, health or filter needs a new instance. At most {@link MAX_MEMO_ENTRIES} picks are kept
 * (oldest dropped first).
 */
export class PoolSelectionMemo {
  private readonly cache = new Map<string, PoolCandidate | undefined>();

  constructor(private readonly base: Pick<PoolSelectionInput, "config" | "health" | "filters">) {}

  select(input: PoolMemoInput): PoolCandidate | undefined {
    const key = this.keyFor(input);
    if (this.cache.has(key)) return this.cache.get(key);
    const pick = selectFromPool({ ...this.base, ...input });
    if (this.cache.size >= MAX_MEMO_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(key, pick);
    return pick;
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }

  private keyFor(input: PoolMemoInput): string {
    return stableKey([
      resolveRoleId(input.roleId), input.mode, input.requires ?? null, [...(input.avoidVendors ?? [])].map((v) => v.trim().toLowerCase()).sort(),
      input.complexity ?? "standard", input.harnessOnly ?? null, input.requireReady === true,
    ]);
  }
}
