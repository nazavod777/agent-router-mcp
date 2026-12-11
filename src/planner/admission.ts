/**
 * The one route admission gate (new module). The planner preview and the runtime runner both ask it whether a route
 * (model + effort, for an optional role) may run, so a route the preview accepts is never refused at spawn for a rule the
 * preview did not apply, and the reverse. It judges two things: the operator's routing policy (`[defaults]` allowlists and
 * ceilings) and the role's quality floor.
 */
import { antigravityNativeEffort } from "../adapters/antigravity.js";
import { claudeNativeEffort } from "../adapters/claude.js";
import type { ConfigSnapshot, ResolvedHarness, ResolvedModel } from "../config/resolver.js";
import { resolveModelAlias } from "../config/resolver.js";
import { EFFORT_RANK, type EffortLadderLevel } from "../config/schema.js";
import {
  aliasesForRole, getRoleDefinition, inferVendorFamily, isKnownVendor, isVerdictFloorRole, resolveRoleId, roleQualityFloor,
} from "../roles/registry.js";
import type { CostTier, ModelTier, RouteAdmissionSource } from "../types.js";

export { EFFORT_LADDER, EFFORT_RANK, type EffortLadderLevel } from "../config/schema.js";

/**
 * Roles whose effort never follows a subtask's `complexity`: their verdict is the quality gate, so a "fast" hint must not
 * weaken it. Lives here so the pool and the preview share one definition without importing each other.
 */
export const COMPLEXITY_EXEMPT_ROLES: ReadonlySet<string> = new Set(["review", "spec_review", "security", "judge"]);

// ---------------------------------------------------------------------------
// Effort ranks
// ---------------------------------------------------------------------------

type EffortProfile = ResolvedModel["effort_profile"];

/** The effort that is never picked implicitly: it costs several times more tokens than `high`/`xhigh` for little gain. */
const MAX_EFFORT_NAME = "max";

/** True for the `max` effort, however it is spelled (case and surrounding blanks do not matter). */
export function isMaxEffort(effort: string): boolean {
  return effort.trim().toLowerCase() === MAX_EFFORT_NAME;
}

/**
 * The strength of an effort, or undefined for an opaque one. A canonical ladder name always keeps its own rank; any other
 * name (for example a CLI's "default") is ranked only when the model card maps it through `effort_profile.<effort>.rank`.
 * An unranked effort proves nothing, so every check that needs a rank treats it as failing.
 */
export function effortRank(effort: string, model?: { effort_profile?: EffortProfile }): number | undefined {
  const level = effort.trim().toLowerCase();
  if (Object.hasOwn(EFFORT_RANK, level)) return EFFORT_RANK[level as EffortLadderLevel];
  const profile = model?.effort_profile;
  const mapped = profile && Object.hasOwn(profile, effort) ? profile[effort].rank : undefined;
  return mapped === undefined ? undefined : EFFORT_RANK[mapped];
}

/** The same check under the name the routing code uses when it reads as a verdict on a route's effort. */
export const evaluateEffortRank = effortRank;

/** True when the model card marks this effort as one to avoid. */
function isAvoidedEffort(effort: string, model: { effort_profile?: EffortProfile }): boolean {
  const profile = model.effort_profile;
  return profile !== undefined && Object.hasOwn(profile, effort) && profile[effort].avoid === true;
}

/** The model's supported, non-avoided efforts that have a known rank, weakest first (card order breaks ties). */
function rankedEfforts(model: { efforts: readonly string[]; effort_profile?: EffortProfile }): Array<{ effort: string; rank: number }> {
  return model.efforts
    .flatMap((effort, position) => {
      const rank = effortRank(effort, model);
      return rank === undefined || isAvoidedEffort(effort, model) ? [] : [{ effort, rank, position }];
    })
    .sort((a, b) => a.rank - b.rank || a.position - b.position)
    .map(({ effort, rank }) => ({ effort, rank }));
}

// ---------------------------------------------------------------------------
// Role quality floors
// ---------------------------------------------------------------------------

/** Tier strength for floor checks: a specialist model counts as standard, never as deep. */
const TIER_RANK: Record<ModelTier, number> = { light: 0, standard: 1, specialist: 1, deep: 2 };
/** A role word right after one of these ("Critical edits without review") names what the model skips, not what to avoid it for. */
const NEGATED_MENTION = /(?:^|[^\p{L}\p{N}])(?:without|no|без)[\s-]+$/iu;

/** The model-card facts a role floor reads. */
export interface RoleFloorCandidate {
  model: Pick<ResolvedModel, "tier" | "avoid_for"> & { avoid_roles?: readonly string[]; effort_profile?: EffortProfile };
}

export interface RoleFloorEvaluation {
  ok: boolean;
  tierBelow: boolean;
  /** True when the effort is below the floor, or is opaque and so cannot be shown to meet it. */
  effortBelow: boolean;
  /** The candidate's prose `avoid_for` notes that name the role. */
  avoidedNotes: string[];
  /** True when the candidate's structured `avoid_roles` lists the role (aliases resolved); independent of the role having a floor. */
  avoidedByRole: boolean;
  /**
   * One short line per breach ("tier standard below deep", "effort low below medium", "effort default is unverified for medium
   * floor", `avoid_for "…"`, "avoid_roles includes review"); empty when ok.
   */
  reasons: string[];
}

/** Matches a role name or alias with `_` read as a space or hyphen ("spec_review" also matches "spec review"). */
function roleNamePattern(name: string): RegExp {
  const words = name.split("_").map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`\\b${words.join("[ _-]")}\\b`, "i");
}

/** True when `pattern` occurs in `note` at least once outside a negated mention. */
function mentionsRole(note: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (const match of note.matchAll(global)) {
    if (!NEGATED_MENTION.test(note.slice(0, match.index))) return true;
  }
  return false;
}

/** The `avoid_for` notes that name the role by its canonical name, an alias, or one of its keywords. */
function avoidedForRole(roleId: string, avoidFor: readonly string[]): string[] {
  const role = getRoleDefinition(roleId);
  if (!role) return [];
  const patterns = [...role.keywords, ...[role.id, ...aliasesForRole(role.id)].map(roleNamePattern)];
  return avoidFor.filter((note) => patterns.some((pattern) => mentionsRole(note, pattern)));
}

/** True when the model's structured `avoid_roles` names the role, either canonically or by an alias. */
function avoidedByStructuredRole(roleId: string, avoidRoles: readonly string[] | undefined): boolean {
  if (!avoidRoles?.length) return false;
  const canonical = resolveRoleId(roleId);
  return avoidRoles.some((entry) => resolveRoleId(entry) === canonical);
}

/** True only for an effort with a known rank of medium or more; an opaque effort never meets the floor. */
function meetsMediumEffortFloor(effort: string, model: { effort_profile?: EffortProfile }): boolean {
  const rank = effortRank(effort, model);
  return rank !== undefined && rank >= EFFORT_RANK.medium;
}

/**
 * Checks a route against its role's quality floor (see `roleQualityFloor`) and the model's structured `avoid_roles`;
 * vendor-agnostic, it reads only the model card's tier, `avoid_for`, `avoid_roles` and `effort_profile` and the effort the route
 * runs at. A role without a floor passes, except when the model lists it in `avoid_roles` (that holds for any role).
 *
 * A "medium" effort floor is met only by an effort whose rank is known and at least medium. An opaque effort such as "default"
 * fails it unless the card maps it to medium or higher in `effort_profile`: an unknown effort must never pass as a verified one.
 */
export function evaluateRoleFloor(roleId: string, candidate: RoleFloorCandidate, effectiveEffort: string): RoleFloorEvaluation {
  const floor = roleQualityFloor(roleId);
  const tier = candidate.model.tier;
  const tierBelow = floor?.minTier !== undefined && TIER_RANK[tier] < TIER_RANK[floor.minTier];
  const effortBelow = floor?.minEffort === "medium" && !meetsMediumEffortFloor(effectiveEffort, candidate.model);
  const effortReason = effortRank(effectiveEffort, candidate.model) === undefined
    ? `effort ${effectiveEffort} is unverified for ${floor?.minEffort} floor`
    : `effort ${effectiveEffort} below ${floor?.minEffort}`;
  const avoidedNotes = floor?.checkAvoidFor ? avoidedForRole(resolveRoleId(roleId), candidate.model.avoid_for) : [];
  const avoidedByRole = avoidedByStructuredRole(roleId, candidate.model.avoid_roles);
  const reasons = [
    ...(tierBelow ? [`tier ${tier} below ${floor?.minTier}`] : []),
    ...(effortBelow ? [effortReason] : []),
    ...avoidedNotes.map((note) => `avoid_for ${JSON.stringify(note)}`),
    ...(avoidedByRole ? [`avoid_roles includes ${resolveRoleId(roleId)}`] : []),
  ];
  return { ok: reasons.length === 0, tierBelow, effortBelow, avoidedNotes, avoidedByRole, reasons };
}

/**
 * The effort a route of this role should run at: an effort that does not meet a "medium" floor ("low", or an opaque one) is
 * raised to the weakest supported, non-avoided effort that does; it is kept when the role has no effort floor or the model
 * supports nothing that meets it.
 */
export function floorAdequateEffort(
  roleId: string, model: Pick<ResolvedModel, "efforts"> & { effort_profile?: EffortProfile }, effort: string,
): string {
  if (roleQualityFloor(roleId)?.minEffort !== "medium" || meetsMediumEffortFloor(effort, model)) return effort;
  return rankedEfforts(model).find(({ rank }) => rank >= EFFORT_RANK.medium)?.effort ?? effort;
}

/** "tier deep, effort medium or higher" for messages; the effort part only when the floor has one. */
export function describeFloorRequirement(roleId: string): string {
  const floor = roleQualityFloor(roleId);
  return [
    ...(floor?.minTier ? [`tier ${floor.minTier}`] : []),
    ...(floor?.minEffort ? [`effort ${floor.minEffort} or higher`] : []),
  ].join(", ") || "no avoid_for match";
}

// ---------------------------------------------------------------------------
// Operator routing policy
// ---------------------------------------------------------------------------

export const COST_RANK: Readonly<Record<CostTier, number>> = Object.freeze({ low: 0, medium: 1, high: 2, premium: 3 });

/** The `[defaults]` keys that form the operator's routing policy; each doubles as the `policy:<key>` tag of a refusal. */
export const OPERATOR_POLICY_KEYS = ["allowed_models", "allowed_vendors", "max_cost_tier", "max_effort"] as const;
export type OperatorPolicyKey = (typeof OPERATOR_POLICY_KEYS)[number];

/** The part of the config the gate reads. */
export type AdmissionConfig = Pick<ConfigSnapshot, "defaults" | "aliases" | "models">;

/** A route's model as the gate sees it: the card facts plus the harness that decides its vendor. */
export interface RouteCandidate {
  modelId: string;
  model: Pick<ResolvedModel, "harness" | "cli_model" | "cli_provider" | "vendor_family" | "cost_tier" | "tier" | "avoid_for"> & {
    avoid_roles?: readonly string[];
    effort_profile?: EffortProfile;
  };
  harness: Pick<ResolvedHarness, "driver" | "default_upstream_provider">;
}

export interface OperatorPolicyViolation {
  policy: OperatorPolicyKey;
  /** Short, value-bearing reason ("cost tier premium above the ceiling high"). */
  reason: string;
}

export interface OperatorPolicyEvaluation {
  /** False when at least one allowlist or ceiling refuses the route. */
  ok: boolean;
  violations: OperatorPolicyViolation[];
  /**
   * True when the model card marks the effort `avoid` in its `effort_profile`. Advisory: it does not make `ok` false, but
   * automatic selection never suggests such an effort and an explicit choice is reported.
   */
  effortAvoided: boolean;
}

function normalizeVendor(vendor: string): string {
  return vendor.trim().toLowerCase();
}

/** The canonical model id an id or alias names; an alias cycle names no model, so the id is returned unchanged. */
export function canonicalModelId(config: Pick<ConfigSnapshot, "aliases" | "models">, id: string): string {
  try {
    return resolveModelAlias(id, config.aliases, config.models);
  } catch {
    return id;
  }
}

function allowedModelViolation(config: AdmissionConfig, candidate: RouteCandidate): OperatorPolicyViolation | undefined {
  const allowed = config.defaults.allowed_models;
  if (allowed === undefined) return undefined;
  const modelId = canonicalModelId(config, candidate.modelId);
  if (allowed.some((entry) => canonicalModelId(config, entry.trim()) === modelId)) return undefined;
  return { policy: "allowed_models", reason: `model ${modelId} is not in defaults.allowed_models` };
}

function allowedVendorViolation(config: AdmissionConfig, candidate: RouteCandidate): OperatorPolicyViolation | undefined {
  const allowed = config.defaults.allowed_vendors;
  if (allowed === undefined) return undefined;
  const vendor = inferVendorFamily(candidate.model, candidate.harness.driver, candidate.harness.default_upstream_provider);
  // Fail closed: an unknown vendor may be any vendor, so it is never confirmed as an allowed one.
  if (!isKnownVendor(vendor)) return { policy: "allowed_vendors", reason: "the model's vendor is unknown, so it cannot be confirmed as allowed" };
  if (allowed.some((entry) => normalizeVendor(entry) === normalizeVendor(vendor))) return undefined;
  return { policy: "allowed_vendors", reason: `vendor ${normalizeVendor(vendor)} is not in defaults.allowed_vendors` };
}

function costCeilingViolation(config: AdmissionConfig, candidate: RouteCandidate): OperatorPolicyViolation | undefined {
  const ceiling = config.defaults.max_cost_tier;
  const costTier = candidate.model.cost_tier;
  if (ceiling === undefined || COST_RANK[costTier] <= COST_RANK[ceiling]) return undefined;
  return { policy: "max_cost_tier", reason: `cost tier ${costTier} above the ceiling ${ceiling}` };
}

function effortCeilingViolation(config: AdmissionConfig, candidate: RouteCandidate, effort: string): OperatorPolicyViolation | undefined {
  const ceiling = config.defaults.max_effort;
  if (ceiling === undefined) return undefined;
  const rank = effortRank(effort, candidate.model);
  // Fail closed: an opaque effort may be any strength, so it is never confirmed as within the ceiling.
  if (rank === undefined) {
    return { policy: "max_effort", reason: `effort ${effort} has no known rank, so it cannot be verified against the ceiling ${ceiling}` };
  }
  return rank <= EFFORT_RANK[ceiling] ? undefined : { policy: "max_effort", reason: `effort ${effort} above the ceiling ${ceiling}` };
}

/**
 * Checks a route against the operator's routing policy: `defaults.allowed_models` (ids or aliases; an empty list allows none),
 * `defaults.allowed_vendors` (case-insensitive; an unknown vendor is refused), `defaults.max_cost_tier` and
 * `defaults.max_effort` (an unranked effort is refused). An unset key allows everything.
 */
export function evaluateOperatorPolicy(config: AdmissionConfig, candidate: RouteCandidate, effectiveEffort: string): OperatorPolicyEvaluation {
  const violations = [
    allowedModelViolation(config, candidate),
    allowedVendorViolation(config, candidate),
    costCeilingViolation(config, candidate),
    effortCeilingViolation(config, candidate, effectiveEffort),
  ].filter((violation): violation is OperatorPolicyViolation => violation !== undefined);
  return { ok: violations.length === 0, violations, effortAvoided: isAvoidedEffort(effectiveEffort, candidate.model) };
}

/**
 * The effort kept under `defaults.max_effort`: the given one when it is within the ceiling (or there is none), else the
 * strongest supported, non-avoided effort that is. Unchanged when the model supports nothing within the ceiling, so the
 * route is then refused by {@link evaluateOperatorPolicy} instead of being silently weakened to nothing.
 */
export function policyCappedEffort(
  config: Pick<AdmissionConfig, "defaults">, model: Pick<ResolvedModel, "efforts"> & { effort_profile?: EffortProfile }, effort: string,
): string {
  const ceiling = config.defaults.max_effort;
  if (ceiling === undefined) return effort;
  const rank = effortRank(effort, model);
  if (rank !== undefined && rank <= EFFORT_RANK[ceiling]) return effort;
  return rankedEfforts(model).filter((entry) => entry.rank <= EFFORT_RANK[ceiling]).at(-1)?.effort ?? effort;
}

/**
 * The effort an automatically picked route of this role runs at, starting from `effort` (the model's default when omitted):
 * raised to meet the role's effort floor, then capped by `defaults.max_effort`. An explicit effort is never passed through here.
 */
export function suggestedRouteEffort(
  config: Pick<AdmissionConfig, "defaults">, roleId: string,
  model: Pick<ResolvedModel, "efforts" | "default_effort"> & { effort_profile?: EffortProfile }, effort: string = model.default_effort,
): string {
  return policyCappedEffort(config, model, floorAdequateEffort(roleId, model, effort));
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

/**
 * The only source exempt from role floors: an unchanged pick recorded by a legacy preset plan, kept so old ledgers resume as
 * they were planned. New previews never produce it: their routes are "override", "route" or "pool", none of them exempt.
 */
const FLOOR_EXEMPT_SOURCE: RouteAdmissionSource = "preset";

/**
 * The effort a route really runs at, the very value the adapter puts on the CLI's argv. An Antigravity model name may pin its
 * own effort (`<model>-high`), which the CLI honours over the catalog effort; otherwise Antigravity maps `maximum` to `max` and
 * `off` to `low`, and Claude maps `maximum` to `max`. The routing policy, the role floor and the implicit-`max` ban judge this
 * one, and every consumer of the admission gate (the preview, the pool, a reroute and the runtime) goes through it, so none
 * of them can disagree with the adapter on an alias or a pinned suffix model.
 */
export function nativeRouteEffort(
  harness: Pick<ResolvedHarness, "driver">, model: Pick<ResolvedModel, "cli_model">, effort: string,
): string {
  if (harness.driver === "antigravity") return antigravityNativeEffort(model.cli_model, effort);
  return harness.driver === "claude" ? claudeNativeEffort(effort) : effort;
}

/** The `missing_capabilities` tag and the reason of a pool pick that would run at `max`. */
export const IMPLICIT_MAX_CAPABILITY = "implicit_effort:max";
const IMPLICIT_MAX_REASON =
  "effort max is never picked implicitly: no model of the pool runs below it for this role. Name the route and effort yourself (effort: \"max\") to use it";

export interface AdmitRouteInput {
  config: AdmissionConfig;
  /** The role the route serves (aliases resolve); a role-less route is judged against the operator policy only. */
  role?: string;
  candidate: RouteCandidate;
  /** The effort the route was asked to run at; the gate judges the native effort (see {@link nativeRouteEffort}), which may differ. */
  effort: string;
  /** Why the route was chosen; omitted means a route named directly by the caller ("route"). */
  selectionSource?: RouteAdmissionSource;
}

export interface RouteAdmission {
  /** False when the route must not run: the operator policy refuses it, or it breaches an enforced role floor. */
  ok: boolean;
  /** The canonical role that was judged, when the route has one. */
  role?: string;
  /** The effort the route actually runs at, which the policy and the role floor were judged on. */
  effort: string;
  policy: OperatorPolicyEvaluation;
  /** The role-floor verdict; absent for a role-less route and for an exempt (unchanged preset) pick. */
  floor?: RoleFloorEvaluation;
  /**
   * True when a pool pick (an implicit choice) would run at `max`, the effort only an explicit caller choice may use. The pool
   * never produces such a pick; this catches the empty-pool fallback row and a saved pool route, which are refused instead.
   */
  implicitMax: boolean;
  /**
   * True when a floor breach refuses the route: `defaults.enforce_role_floors` is on and either the role is a verdict role or
   * the model lists the role in `avoid_roles`. A breach with this false is advisory and only reported.
   */
  floorBlocked: boolean;
  /** `policy:<key>` and `role_floor: <reason>` entries for a CAPABILITY_MISMATCH refusal; empty when ok. */
  missingCapabilities: string[];
  /** Human-readable reasons in the same order as `missingCapabilities`. */
  reasons: string[];
}

/**
 * The single admission verdict for one route. The operator policy applies to every route, whatever chose it. The role floor
 * applies to every role-bound route except an unchanged preset pick, and refuses only under `defaults.enforce_role_floors`.
 */
export function admitRoute(input: AdmitRouteInput): RouteAdmission {
  const { config, candidate } = input;
  const effort = nativeRouteEffort(candidate.harness, candidate.model, input.effort);
  const source = input.selectionSource ?? "route";
  const canonicalRole = input.role === undefined ? "" : resolveRoleId(input.role);
  const policy = evaluateOperatorPolicy(config, candidate, effort);
  const floor = canonicalRole === "" || source === FLOOR_EXEMPT_SOURCE ? undefined : evaluateRoleFloor(canonicalRole, candidate, effort);
  const floorBlocked = floor !== undefined && !floor.ok && config.defaults.enforce_role_floors === true &&
    (isVerdictFloorRole(canonicalRole) || floor.avoidedByRole);
  const blockingFloorReasons = floorBlocked ? floor.reasons : [];
  const implicitMax = source === "pool" && isMaxEffort(effort);
  return {
    ok: policy.ok && !floorBlocked && !implicitMax,
    effort,
    implicitMax,
    ...(canonicalRole === "" ? {} : { role: canonicalRole }),
    policy,
    ...(floor ? { floor } : {}),
    floorBlocked,
    missingCapabilities: [
      ...policy.violations.map((violation) => `policy:${violation.policy}`),
      ...blockingFloorReasons.map((reason) => `role_floor: ${reason}`),
      ...(implicitMax ? [IMPLICIT_MAX_CAPABILITY] : []),
    ],
    reasons: [
      ...policy.violations.map((violation) => `${violation.policy}: ${violation.reason}`), ...blockingFloorReasons,
      ...(implicitMax ? [IMPLICIT_MAX_REASON] : []),
    ],
  };
}
