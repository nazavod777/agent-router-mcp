import { getRoleDefinition, resolveRoleId } from "../roles/registry.js";
import type { IsolationMode, ReviewMode, SubtaskRequirements, WorkflowTier } from "../types.js";
import type { ArtifactInputEdge, PlanRouteInput, PlanSubtaskInput, TournamentDiversity } from "./preview.js";

/** P3: class-wide repair sweep brief re-exported cleanly from `delta-packet.ts` (lazy severity rank avoids init cycles). */
export { buildRepairBrief, type RepairBriefInput } from "../runtime/delta-packet.js";

/**
 * Declarative workflow templates.
 *
 * A template expands into ordinary `PlanSubtaskInput` items (ids, roles, modes, contracts and `depends_on` edges), so the
 * planner validates, routes and orders them exactly like hand-written subtasks and the caller can inspect every node.
 */

export const WORKFLOW_KINDS = ["design_consult", "ultraplan", "two_stage_review", "spec_driven", "tournament", "research_review"] as const;
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number];

/** How `workflow.deliverables` expand: one namespaced pipeline per deliverable, or one pipeline that covers them all. */
export const WORKFLOW_LAYOUTS = ["per_deliverable", "unified"] as const;
export type WorkflowLayout = (typeof WORKFLOW_LAYOUTS)[number];

/** One peer item of a multi-deliverable workflow; peers share the template's role routing, so no per-item model choice exists. */
export interface WorkflowDeliverable {
  /** Safe identifier (letters, digits, "_" and "-", at most 32 characters); it prefixes the deliverable's node IDs. */
  id: string;
  title: string;
  /** Deliverable-specific request, combined with the workflow's own prompt. */
  prompt?: string;
  /** Replaces the workflow scope for this deliverable. */
  scope?: string[];
  /** Added to the workflow's acceptance criteria for this deliverable. */
  acceptance?: string[];
}

export function isWorkflowKind(value: unknown): value is WorkflowKind {
  return typeof value === "string" && (WORKFLOW_KINDS as readonly string[]).includes(value);
}

export interface WorkflowSpec {
  kind: WorkflowKind;
  /** Short task label appended to every generated title ("Author: Add retries"). */
  title?: string;
  /**
   * Pre-stored prompt for the template's entry nodes (the ones that work from the user's task directly). When it or
   * `title` is set, two_stage_review and spec_driven also store generated prompts on their later stages.
   */
  prompt?: string;
  /** Repo-relative paths or globs the work may touch; forwarded to authors and planners. */
  scope?: string[];
  /** Acceptance criteria; forwarded to authors, planners and spec reviewers. */
  acceptance?: string[];
  /** Role of the writing node (two_stage_review, spec_driven, tournament); defaults to "implementation". */
  author_task_type?: string;
  /** ultraplan: number of parallel explorers, clamped to 2..3 (default 2). */
  explorers?: number;
  /** tournament: number of competing candidates, 2..4 (default 2). */
  candidates?: number;
  /**
   * tournament: one starting angle per candidate (length must equal the candidate count, each entry 1..MAX_TOURNAMENT_ANGLE_CHARS
   * characters once trimmed). Refused on any other workflow kind. Never shown to the blind judges.
   */
  angles?: string[];
  /**
   * tournament: one explicit route per candidate (`candidate_routes[i]` runs candidate `i + 1`); the length must equal the
   * candidate count. Refused on any other workflow kind with INVALID_INPUT.
   */
  candidate_routes?: PlanRouteInput[];
  /** tournament: how candidates are kept independent (default "vendor"). */
  diversity?: TournamentDiversity;
  /** tournament: 2 adds a second blind judge that sees the candidates in reversed order (default 1). */
  judge_permutations?: 1 | 2;
  /**
   * Readonly access (host reads, a sandboxed shell) the generated reader nodes need: design_consult advisors and
   * ultraplan explorers. Never attached to write, judge, review or synthesis nodes.
   */
  requires?: SubtaskRequirements;
  /** 2..6 peer deliverables expanded with this template; see `layout`. Not allowed on a tournament. */
  deliverables?: WorkflowDeliverable[];
  /** Only with `deliverables`; default "per_deliverable". */
  layout?: WorkflowLayout;
  /** Only with `deliverables`: adds a cross-deliverable coherence review; default true for "per_deliverable", false for "unified". */
  coherence?: boolean;
  /**
   * two_stage_review and spec_driven: adds a readonly ui_review stage on the author's worktree. Defaults to true when the
   * author role is ui, ui_design or frontend; false opts out.
   */
  visual_review?: boolean;
  /** ultraplan: 2..3 readonly explorer roles replacing the default research/architecture/codebase_qa explorers. */
  explorer_roles?: string[];
  /**
   * two_stage_review and spec_driven: how the author's reviewers run. "sequential" (spec_review -> code_review) is the
   * default when neither this nor `tier` is set; "parallel" runs both on the author's diff at once; "unified" runs one
   * combined reviewer and is valid for the fast tier only. When omitted next to a `tier`, the tier picks the mode.
   */
  review_mode?: ReviewMode;
  /**
   * two_stage_review and spec_driven: how much review ceremony the change gets. The server computes a minimum tier from
   * the scope, the subject and the author role and refuses a lower one with INVALID_INPUT; omitted means that minimum.
   */
  tier?: WorkflowTier;
}

/** What a tier or review_mode request resolved to; present on an expansion only when the caller set `tier` or `review_mode`. */
export interface WorkflowPolicy {
  /** The tier in force: the caller's, or the computed floor when the caller gave none. */
  tier: WorkflowTier;
  /** The minimum tier the server computed from scope, subject and author role. */
  floor: WorkflowTier;
  /** Why the floor is not "fast" (empty for a fast floor). */
  floor_reasons: string[];
  review_mode: ReviewMode;
  /** Repair rounds the tier allows after the first review: fast 1, standard 2, high_stakes 2 (one initial review + 2 repairs = defaults.max_review_rounds). */
  repair_allowance: number;
}

export interface WorkflowExpansion {
  subtasks: PlanSubtaskInput[];
  /** Set when the template is a design consultation, so the planner applies its vendor-diversity checks. */
  inferredIntent?: "design_consult";
  /** IDs of the nodes the template generated, in order; appended extra subtasks are not listed. */
  generatedIds: string[];
  /** Set for a `workflow.deliverables` plan. */
  deliverables?: { layout: WorkflowLayout; ids: string[] };
  /** Set when the caller supplied `workflow.tier` or `workflow.review_mode`. */
  policy?: WorkflowPolicy;
}

/** Raised for a malformed workflow spec; the planner reports it as a `PLAN_REQUIRED` error with the same details. */
export class WorkflowSpecError extends Error {
  readonly details: Record<string, unknown>;
  /** Error code the planner reports; a malformed workflow spec asks for a complete plan, a misplaced field is invalid input. */
  readonly code: "PLAN_REQUIRED" | "INVALID_INPUT";

  constructor(message: string, details: Record<string, unknown> = {}, code: "PLAN_REQUIRED" | "INVALID_INPUT" = "PLAN_REQUIRED") {
    super(message);
    this.name = "WorkflowSpecError";
    this.details = details;
    this.code = code;
  }
}

/** Longest tournament starting angle (characters, after trimming). */
export const MAX_TOURNAMENT_ANGLE_CHARS = 300;

/** The caller-facing name of a workflow request (`WorkflowSpec`). */
export type WorkflowInput = WorkflowSpec;

export const MIN_EXPLORERS = 2;
export const MAX_EXPLORERS = 3;
export const DEFAULT_TOURNAMENT_CANDIDATES = 2;
/** A tournament needs at least two competing attempts; the upper bound is the planner's MAX_CANDIDATES. */
const MIN_TOURNAMENT_CANDIDATES = 2;
const DEFAULT_AUTHOR_TASK_TYPE = "implementation";
/** Longest piece of the entry prompt repeated in a generated stage prompt; well under the planner's stored-prompt limit. */
export const TASK_EXCERPT_MAX_CHARS = 4_000;

export const MIN_DELIVERABLES = 2;
export const MAX_DELIVERABLES = 6;
/** ID of the cross-deliverable coherence node; reserved, so no deliverable may use it. */
export const COHERENCE_NODE_ID = "coherence";
const DELIVERABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
/** Routing keys refused on a deliverable: peers must share one role routing. */
export const DELIVERABLE_ROUTING_KEYS = ["override", "harness", "model", "effort"] as const;
const DELIVERABLE_KEYS: ReadonlySet<string> = new Set(["id", "title", "prompt", "scope", "acceptance"]);
/** Kinds whose author's worktree a ui_review stage can inspect. */
const VISUAL_REVIEW_KINDS: ReadonlySet<string> = new Set(["two_stage_review", "spec_driven"]);
/** Author roles that turn visual_review on unless the caller opts out. */
const VISUAL_AUTHOR_ROLES: ReadonlySet<string> = new Set(["ui", "ui_design", "frontend"]);

export const REVIEW_MODES = ["sequential", "parallel", "unified"] as const satisfies readonly ReviewMode[];
export const WORKFLOW_TIERS = ["fast", "standard", "high_stakes"] as const satisfies readonly WorkflowTier[];
const TIER_RANK: Record<WorkflowTier, number> = { fast: 0, standard: 1, high_stakes: 2 };
/** Reviewers each tier runs when the caller sets only `tier`. */
const TIER_REVIEW_MODE: Record<WorkflowTier, ReviewMode> = { fast: "unified", standard: "parallel", high_stakes: "sequential" };
/**
 * Repair rounds after the first review that each tier allows. One initial review plus the repairs never exceeds
 * `defaults.max_review_rounds` (3): high_stakes = 1 + 2 = 3 rounds, standard = 1 + 2 at most, fast = 1 + 1.
 */
const TIER_REPAIR_ALLOWANCE: Record<WorkflowTier, number> = { fast: 1, standard: 2, high_stakes: 2 };
/** Stage ID of the single combined reviewer of `review_mode: "unified"`. */
export const UNIFIED_REVIEW_NODE_ID = "unified_review";

/**
 * Path prefixes of the safety, persistence, concurrency and public-contract code of this server (matched case-insensitively):
 * `src/types` also owns `src/types.ts`, `src/mcp` owns every file below `src/mcp/`.
 */
const HIGH_STAKES_PATH_PREFIXES: readonly string[] = [
  "src/types", "src/config/schema", "src/config/writer", "src/runtime/guard", "src/runtime/integrate", "src/runtime/contracts",
  "src/runtime/runner", "src/runtime/concurrency", "src/runtime/job-store", "src/runtime/plan-ledger", "src/runtime/worktree",
  "src/adapters/mcp-policy", "src/mcp", "src/drivers",
];
/** Prefixes that are whole directories, so a glob below them (`src/mcp/**`, `src/mcp/*.ts`) is high-stakes by its root alone. */
const HIGH_STAKES_DIRECTORIES: readonly string[] = ["src/mcp"];
// Representative files below a high-stakes directory: every real file there plus common names, so a glob such as
// src/<star>/server.ts or <globstar>/input.ts is caught.
const HIGH_STAKES_DIRECTORY_SAMPLE_NAMES: readonly string[] = [
  "tools.ts", "server.ts", "input.ts", "idempotency.ts", "index.ts", "main.ts", "handlers/jobs.ts", "handlers/index.ts",
];
/** Concrete files per high-stakes prefix: what a glob or a directory scope is tested against to see whether it reaches the code. */
const HIGH_STAKES_SAMPLE_FILES: readonly string[] = HIGH_STAKES_PATH_PREFIXES.flatMap((prefix) =>
  HIGH_STAKES_DIRECTORIES.includes(prefix) ? HIGH_STAKES_DIRECTORY_SAMPLE_NAMES.map((name) => `${prefix}/${name}`) : [`${prefix}.ts`]);
/** Words in a path segment that mark safety, permission, persistence, schema or contract code anywhere in a tree. */
const HIGH_STAKES_PATH_TOKENS: ReadonlySet<string> = new Set([
  "auth", "authn", "authz", "security", "sandbox", "permission", "permissions", "persistence", "schema", "schemas",
  "migration", "migrations", "concurrency", "contract", "contracts", "guard", "ledger", "secret", "secrets", "credential", "credentials",
]);
/** Top-level directories whose contents are not shipped behavior; a scope entry inside one never raises the floor by its name. */
const NON_PRODUCT_ROOTS: ReadonlySet<string> = new Set(["tests", "test", "docs", "doc", "examples"]);
/** Words in the subject (title) that mark safety, persistence, concurrency or public-contract work. */
const HIGH_STAKES_SUBJECT = new RegExp(
  "\\b(?:sandbox\\w*|auth(?:entication|enticat\\w*|oriz\\w*|n|z)?|permissions?|persist\\w*|schemas?|migrat\\w*|concurren\\w*|" +
    "secur(?:e|ity)|safety|contracts?|credentials?|secrets?|redact\\w*|public api)\\b", "i");
/** Author roles whose work is high-stakes by nature. */
const HIGH_STAKES_AUTHOR_ROLES: ReadonlySet<string> = new Set(["security"]);
/** Author roles whose work is never a trivial local edit. */
const NONTRIVIAL_AUTHOR_ROLES: ReadonlySet<string> = new Set(["deep_refactor", "debugging", "performance", "devops", "data_sql"]);
/** More scope paths than this make a change multi-file. */
const MAX_FAST_SCOPE_PATHS = 2;
const GLOB_CHARACTERS = /[*?[{]/;

const EXPLORER_ROLES = [
  { id: "explore_1", task_type: "research", title: "Research explorer" },
  { id: "explore_2", task_type: "architecture", title: "Architecture explorer" },
  { id: "explore_3", task_type: "codebase_qa", title: "Codebase Q&A explorer" },
] as const;

/**
 * A spec as a template sees it. A deliverables expansion keeps the shared request apart from the deliverable section,
 * so generated stage prompts may clip the shared narrative but always carry every deliverable's details in full.
 */
interface TemplateSpec extends WorkflowSpec {
  stageBrief?: StageBrief;
}

/** What generated stages of a deliverables expansion repeat, kept apart from the entry node's composed prompt. */
interface StageBrief {
  request?: string;
  deliverables: string;
  /**
   * Shared workflow-level criteria only, set when `deliverables` already lists every deliverable's own `Acceptance:`
   * criteria (unified layout), so stage prompts do not repeat those a second time. Undefined: render `acceptance`.
   */
  acceptance?: readonly string[];
  /** Acceptance IDs of `acceptance` from the pipeline-wide assignment (unified layout), so every stage cites the same IDs. */
  acceptanceIds?: readonly string[];
  /** Whether any deliverable listed in `deliverables` carries its own acceptance criteria. */
  hasDeliverableAcceptance?: boolean;
  /** Whether the deliverable criteria in `deliverables` carry their acceptance IDs in parentheses. */
  deliverableIdsAbove?: boolean;
  /** True when the entry node's stored prompt itself had to cut the shared request to fit the byte cap. */
  entryTruncated?: boolean;
}

interface Forwarding {
  scope?: boolean;
  acceptance?: boolean;
  prompt?: boolean;
}

/** Workflow kinds whose generated readonly advisors, explorers or researchers receive `workflow.requires`. */
const REQUIRES_WORKFLOW_KINDS: ReadonlySet<string> = new Set(["design_consult", "ultraplan", "research_review"]);

/** The workflow's access requirements for a generated readonly reader node (a fresh copy per node), or nothing. */
function readerRequires(workflow: WorkflowSpec): Pick<PlanSubtaskInput, "requires"> {
  return workflow.requires ? { requires: structuredClone(workflow.requires) } : {};
}

/** Copies the requested shared fields that the caller actually supplied. */
function forward(workflow: WorkflowSpec, fields: Forwarding): Partial<PlanSubtaskInput> {
  return {
    ...(fields.scope && workflow.scope ? { scope: [...workflow.scope] } : {}),
    ...(fields.acceptance && workflow.acceptance ? { acceptance: [...workflow.acceptance] } : {}),
    ...(fields.prompt && workflow.prompt !== undefined ? { prompt: workflow.prompt } : {}),
  };
}

function titled(workflow: WorkflowSpec, base: string): string {
  const label = workflow.title?.trim();
  return label ? `${base}: ${label}` : base;
}

function diffOf(from: string): ArtifactInputEdge {
  return { from, part: "diff" };
}

function structuredOf(from: string): ArtifactInputEdge {
  return { from, part: "structured" };
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function validateWorkflow(workflow: WorkflowSpec): void {
  if (typeof workflow !== "object" || workflow === null) {
    throw new WorkflowSpecError("workflow must be an object with a kind.");
  }
  if (!isWorkflowKind(workflow.kind)) {
    throw new WorkflowSpecError(`workflow.kind must be one of ${WORKFLOW_KINDS.join(", ")}.`, {
      workflow_kind: workflow.kind, available_workflows: [...WORKFLOW_KINDS],
    });
  }
  for (const field of ["title", "prompt"] as const) {
    if (workflow[field] !== undefined && typeof workflow[field] !== "string") {
      throw new WorkflowSpecError(`workflow.${field} must be a string.`, { field: `workflow.${field}` });
    }
  }
  for (const field of ["scope", "acceptance"] as const) {
    if (workflow[field] !== undefined && !isStringList(workflow[field])) {
      throw new WorkflowSpecError(`workflow.${field} must be a list of strings.`, { field: `workflow.${field}` });
    }
  }
  if (workflow.requires !== undefined && (typeof workflow.requires !== "object" || workflow.requires === null || Array.isArray(workflow.requires))) {
    throw new WorkflowSpecError("workflow.requires must be an object.", { field: "workflow.requires" }, "INVALID_INPUT");
  }
  if (workflow.requires !== undefined && !REQUIRES_WORKFLOW_KINDS.has(workflow.kind)) {
    throw new WorkflowSpecError(
      `workflow.requires has no node to apply to in a ${workflow.kind} workflow: it is passed only to the readonly advisors of design_consult, ` +
        "the explorers of ultraplan and the researcher of research_review. Remove it, or declare requires on individual subtasks instead.",
      { field: "workflow.requires", kind: workflow.kind }, "INVALID_INPUT");
  }
  if (workflow.author_task_type !== undefined && (typeof workflow.author_task_type !== "string" || !workflow.author_task_type.trim())) {
    throw new WorkflowSpecError("workflow.author_task_type must be a non-empty role name.", { field: "workflow.author_task_type" });
  }
  if (workflow.explorers !== undefined && !Number.isInteger(workflow.explorers)) {
    throw new WorkflowSpecError(`workflow.explorers must be an integer (clamped to ${MIN_EXPLORERS}..${MAX_EXPLORERS}).`, {
      field: "workflow.explorers", explorers: workflow.explorers,
    });
  }
  if (workflow.kind === "tournament" && workflow.candidates !== undefined &&
      (!Number.isInteger(workflow.candidates) || workflow.candidates < MIN_TOURNAMENT_CANDIDATES)) {
    throw new WorkflowSpecError(`workflow.candidates must be an integer of at least ${MIN_TOURNAMENT_CANDIDATES} for a tournament.`, {
      field: "workflow.candidates", candidates: workflow.candidates,
    });
  }
  validateAngles(workflow);
  validateCandidateRoutes(workflow);
  validateVisualReview(workflow);
  validateReviewTier(workflow);
  validateExplorerRoles(workflow);
  validateDeliverables(workflow);
  validateAcceptanceIds(workflow);
}

/**
 * Refuses a duplicate explicit `[A<n>]` acceptance ID in every criteria list a pipeline numbers: the workflow's own, each
 * per-deliverable pipeline's (shared plus its own), or the one unified list. Runs even when no stage prompt is generated.
 */
function validateAcceptanceIds(workflow: WorkflowSpec): void {
  acceptanceCriterionIds(workflow.acceptance);
  const deliverables = workflow.deliverables;
  if (deliverables === undefined) return;
  if ((workflow.layout ?? "per_deliverable") === "unified") {
    unifiedAcceptanceIds(workflow);
    return;
  }
  deliverables.forEach((entry, index) => {
    acceptanceCriterionIds([...(workflow.acceptance ?? []), ...(entry.acceptance ?? [])], `workflow.deliverables[${index}].acceptance`);
  });
}

function invalidField(message: string, field: string, details: Record<string, unknown> = {}): WorkflowSpecError {
  return new WorkflowSpecError(message, { field, ...details }, "INVALID_INPUT");
}

/** Refuses `angles` outside a tournament and a malformed list; their length and content are checked against the candidate count at preview. */
function validateAngles(workflow: WorkflowSpec): void {
  if (workflow.angles === undefined) return;
  if (workflow.kind !== "tournament") {
    throw invalidField("angles are only supported on tournament workflows: they give each competing candidate its own starting angle. " +
      `Remove workflow.angles from this ${workflow.kind} workflow.`, "workflow.angles", { kind: workflow.kind });
  }
  if (!isStringList(workflow.angles)) {
    throw invalidField("workflow.angles must be a list of strings, one per candidate.", "workflow.angles");
  }
}

/** Refuses `candidate_routes` outside a tournament, a non-list value and a list whose length differs from the candidate count. */
function validateCandidateRoutes(workflow: WorkflowSpec): void {
  const routes: unknown = workflow.candidate_routes;
  if (routes === undefined) return;
  if (workflow.kind !== "tournament") {
    throw invalidField("candidate_routes are only supported on tournament workflows: they give each competing candidate its own route. " +
      `Remove workflow.candidate_routes from this ${workflow.kind} workflow.`, "workflow.candidate_routes", { kind: workflow.kind });
  }
  if (!Array.isArray(routes)) {
    throw invalidField("workflow.candidate_routes must be a list of { model, harness?, effort? }, one per candidate.", "workflow.candidate_routes");
  }
  const candidates = workflow.candidates ?? DEFAULT_TOURNAMENT_CANDIDATES;
  if (routes.length !== candidates) {
    throw invalidField(`workflow.candidate_routes length (${routes.length}) must match the candidate count (${candidates}).`,
      "workflow.candidate_routes", { candidate_routes_length: routes.length, candidates });
  }
}

function validateVisualReview(workflow: WorkflowSpec): void {
  if (workflow.visual_review === undefined) return;
  if (typeof workflow.visual_review !== "boolean") throw invalidField("workflow.visual_review must be true or false.", "workflow.visual_review");
  if (!VISUAL_REVIEW_KINDS.has(workflow.kind)) {
    throw invalidField(`workflow.visual_review applies only to two_stage_review and spec_driven, which have an author worktree to inspect; ` +
      `a ${workflow.kind} workflow has none. Remove it.`, "workflow.visual_review", { kind: workflow.kind });
  }
}

function validateReviewTier(workflow: WorkflowSpec): void {
  if (workflow.review_mode === undefined && workflow.tier === undefined) return;
  for (const [field, allowed] of [["review_mode", REVIEW_MODES], ["tier", WORKFLOW_TIERS]] as const) {
    const value = workflow[field];
    if (value === undefined) continue;
    if (!(allowed as readonly string[]).includes(value)) {
      throw invalidField(`workflow.${field} must be one of ${allowed.join(", ")}.`, `workflow.${field}`, { [field]: value });
    }
    if (!VISUAL_REVIEW_KINDS.has(workflow.kind)) {
      throw invalidField(`workflow.${field} applies only to two_stage_review and spec_driven, which have an author and reviewers to arrange; ` +
        `a ${workflow.kind} workflow has none. Remove it.`, `workflow.${field}`, { kind: workflow.kind });
    }
  }
}

/** Scope entries and subjects the floor looks at: the workflow's own and each deliverable's. */
function floorInputs(workflow: WorkflowSpec): { scopes: string[]; subjects: string[] } {
  const deliverables = workflow.deliverables ?? [];
  return {
    scopes: [...(workflow.scope ?? []), ...deliverables.flatMap((entry) => entry.scope ?? [])],
    subjects: [workflow.title, ...deliverables.map((entry) => entry.title)].filter((value): value is string => typeof value === "string"),
  };
}

/** Slash-normalized scope entry without empty and `.` segments, case preserved. */
function scopePathSegments(entry: string): string[] {
  return entry.trim().replace(/\\/g, "/").split("/").filter((segment) => segment !== "" && segment !== ".");
}

function normalizedScopePath(entry: string): string {
  return scopePathSegments(entry).join("/").toLowerCase();
}

/**
 * Regex of one scope-glob segment, mirroring `matchesScope` in preview.ts (a module that imports this one, so the rules are
 * repeated here rather than imported): `*` and `?` stay inside the segment, `[...]` is a class (`[!x]` and `[^x]` negate it,
 * case-sensitive), `{a,b}` alternates, an unclosed `[` is literal.
 */
function scopeSegmentSource(segment: string): string {
  let source = "";
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index];
    const close = char === "[" ? segment.indexOf("]", index + 2) : char === "{" ? segment.indexOf("}", index + 1) : -1;
    if (char === "*") {
      while (segment[index + 1] === "*") index++;
      source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else if (char === "[" && close !== -1) {
      const body = segment.slice(index + 1, close);
      const negated = body.startsWith("!") || body.startsWith("^");
      const members = (negated ? body.slice(1) : body).replace(/\\/g, "\\\\");
      source += negated ? `[^/${members}]` : `(?!/)[${members}]`;
      index = close;
    } else if (char === "{" && close !== -1 && !segment.slice(index + 1, close).includes("{")) {
      source += `(?:${segment.slice(index + 1, close).split(",").map(scopeSegmentSource).join("|")})`;
      index = close;
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return source;
}

const MAX_SEGMENT_REGEXP_CACHE_ENTRIES = 512;
const segmentRegExpCache = new Map<string, RegExp | undefined>();
function scopeSegmentRegExp(segment: string): RegExp | undefined {
  if (!segmentRegExpCache.has(segment)) {
    if (segmentRegExpCache.size >= MAX_SEGMENT_REGEXP_CACHE_ENTRIES) segmentRegExpCache.clear();
    try {
      segmentRegExpCache.set(segment, new RegExp(`^${scopeSegmentSource(segment)}$`));
    } catch {
      segmentRegExpCache.set(segment, undefined);
    }
  }
  return segmentRegExpCache.get(segment);
}

/**
 * Whether one glob segment matches one name. Case-sensitive like `matchesScope`, so `[!M]` keeps meaning "not M"; a segment
 * without a character class is also tried lowercased, because the floor stays conservative on case-insensitive file systems.
 */
function segmentMatches(segment: string, name: string): boolean {
  if (scopeSegmentRegExp(segment)?.test(name)) return true;
  return !segment.includes("[") && scopeSegmentRegExp(segment.toLowerCase())?.test(name) === true;
}

/**
 * Whether a glob (as segments) matches `target`, with `matchesScope` semantics: `**` is any number of whole segments and a
 * match covers everything below the matched path. With `anyTail`, a glob that matches only the leading segments and could be
 * continued with any name (`src/m*` + `/preview-budget.ts`) also counts: it can create a file below `target`.
 */
function globReaches(pattern: readonly string[], target: readonly string[], anyTail: boolean, patternIndex = 0, targetIndex = 0): boolean {
  if (patternIndex === pattern.length) return true;
  if (anyTail && targetIndex === target.length) return true;
  const segment = pattern[patternIndex];
  if (segment === "**") {
    return globReaches(pattern, target, anyTail, patternIndex + 1, targetIndex) ||
      (targetIndex < target.length && globReaches(pattern, target, anyTail, patternIndex, targetIndex + 1));
  }
  return targetIndex < target.length && segmentMatches(segment, target[targetIndex]) &&
    globReaches(pattern, target, anyTail, patternIndex + 1, targetIndex + 1);
}

/** Whole leading segments of a pattern before the first glob segment. */
function staticPrefixOf(path: string): string {
  const segments = path.split("/");
  const firstGlob = segments.findIndex((segment) => GLOB_CHARACTERS.test(segment));
  return (firstGlob === -1 ? segments : segments.slice(0, firstGlob)).join("/");
}

function underHighStakesPrefix(path: string): string | undefined {
  return HIGH_STAKES_PATH_PREFIXES.find((candidate) => path === candidate || path.startsWith(`${candidate}/`) || path.startsWith(`${candidate}.`) ||
    path.startsWith(`${candidate}-`));
}

/** Paths a glob must not be able to match: the prefix as a file with any extension or suffix, or a directory below it. */
const HIGH_STAKES_PREFIX_FILE_SUFFIXES: readonly string[] = [".ts", ".js", ".json", "-x.ts", "/x.ts"];

/** The protected prefix a glob (as segments, case preserved) can match or create a file under, or undefined. */
function globReachedPrefix(pattern: readonly string[]): string | undefined {
  return HIGH_STAKES_PATH_PREFIXES.find((prefix) => HIGH_STAKES_DIRECTORIES.includes(prefix)
    // A whole protected directory: any name below it counts, existing or not.
    ? globReaches(pattern, prefix.split("/"), true)
    : HIGH_STAKES_PREFIX_FILE_SUFFIXES.some((suffix) => globReaches(pattern, `${prefix}${suffix}`.split("/"), false)));
}

/**
 * Whether a scope entry reaches high-stakes code: it is under a high-stakes prefix, it is a directory above one (`src`, `src/runtime`),
 * or it is a glob that matches one, or can create a new file in a protected directory (`src/m*` plus any file name). Returns the path it reaches.
 */
function reachedHighStakesPath(path: string, caseSensitiveSegments: readonly string[]): string | undefined {
  const prefix = underHighStakesPrefix(path);
  if (prefix) return prefix;
  if (!GLOB_CHARACTERS.test(path)) return HIGH_STAKES_SAMPLE_FILES.find((file) => file.startsWith(`${path}/`));
  const root = staticPrefixOf(path);
  const rootPrefix = root === "" ? undefined : underHighStakesPrefix(root);
  if (rootPrefix) return rootPrefix;
  return globReachedPrefix(caseSensitiveSegments);
}

/** The reason a scope entry is high-stakes, or undefined. Test, docs and example trees never count by their names. */
function highStakesPathReason(entry: string): string | undefined {
  const path = normalizedScopePath(entry);
  if (path === "" && entry.trim() !== "") return `scope ${JSON.stringify(entry)} is the whole repository, which includes safety, persistence, concurrency and public contract code`;
  if (path === "" || NON_PRODUCT_ROOTS.has(path.split("/")[0])) return undefined;
  const reached = reachedHighStakesPath(path, scopePathSegments(entry));
  if (reached) return `scope ${JSON.stringify(entry)} covers ${reached} (safety, persistence, concurrency or public contract code)`;
  const token = path.split("/").flatMap((segment) => segment.split(/[^a-z0-9]+/)).find((word) => HIGH_STAKES_PATH_TOKENS.has(word));
  return token ? `scope ${JSON.stringify(entry)} names "${token}" (safety, persistence, schema or contract code)` : undefined;
}

/**
 * The minimum tier a change needs, computed only from what the caller declared (scope, subject, author role), never from
 * the prompt text. high_stakes: a safety/sandbox/auth/permission/persistence/schema/migration/concurrency/public-contract
 * path or subject, or a security author. standard: more than two scope paths, a glob or directory scope, deliverables, or a
 * non-trivial author role. Otherwise fast.
 */
export function computeWorkflowFloor(workflow: WorkflowSpec): { floor: WorkflowTier; reasons: string[] } {
  const { scopes, subjects } = floorInputs(workflow);
  const author = resolveRoleId(workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE);
  const high: string[] = [];
  for (const entry of scopes) {
    const reason = highStakesPathReason(entry);
    if (reason && !high.includes(reason)) high.push(reason);
  }
  for (const subject of subjects) {
    const match = HIGH_STAKES_SUBJECT.exec(subject);
    if (match) high.push(`subject ${JSON.stringify(subject.trim())} mentions "${match[0]}"`);
  }
  if (HIGH_STAKES_AUTHOR_ROLES.has(author)) high.push(`author role ${author} is high-stakes by nature`);
  if (high.length > 0) return { floor: "high_stakes", reasons: high };
  const standard: string[] = [];
  const unique = new Set(scopes.map(normalizedScopePath).filter(Boolean));
  if (unique.size > MAX_FAST_SCOPE_PATHS) standard.push(`${unique.size} scope paths (more than ${MAX_FAST_SCOPE_PATHS})`);
  if (scopes.some((entry) => GLOB_CHARACTERS.test(entry) || !/\.[a-z0-9]+$/i.test(normalizedScopePath(entry)))) {
    standard.push("a directory or glob scope can reach several files");
  }
  if (workflow.deliverables !== undefined) standard.push("several deliverables");
  if (NONTRIVIAL_AUTHOR_ROLES.has(author)) standard.push(`author role ${author} is a non-trivial change`);
  return { floor: standard.length > 0 ? "standard" : "fast", reasons: standard };
}

/** Resolves `tier` and `review_mode`, refusing a tier below the computed floor and a unified review outside the fast tier. */
function resolveWorkflowPolicy(workflow: WorkflowSpec): WorkflowPolicy | undefined {
  if (workflow.tier === undefined && workflow.review_mode === undefined) return undefined;
  const { floor, reasons } = computeWorkflowFloor(workflow);
  const tier = workflow.tier ?? floor;
  if (TIER_RANK[tier] < TIER_RANK[floor]) {
    throw invalidField(`workflow.tier ${JSON.stringify(tier)} is below the minimum tier ${JSON.stringify(floor)} the server computed for this ` +
      `workflow (${reasons.join("; ")}). Use tier ${JSON.stringify(floor)} or higher, or narrow the scope and subject if the change is smaller.`,
    "workflow.tier", { tier, floor, floor_reasons: reasons });
  }
  const reviewMode = workflow.review_mode ?? TIER_REVIEW_MODE[tier];
  if (reviewMode === "unified" && tier !== "fast") {
    throw invalidField(`workflow.review_mode "unified" is valid for the fast tier only, but this workflow runs at tier ${JSON.stringify(tier)}` +
      (floor === "fast" ? "" : ` (minimum tier ${JSON.stringify(floor)}: ${reasons.join("; ")})`) +
      (tier === "high_stakes" ? ". Use review_mode sequential." : ". Use review_mode parallel or sequential."),
    "workflow.review_mode", { review_mode: reviewMode, tier, floor, floor_reasons: reasons });
  }
  if (tier === "high_stakes" && reviewMode !== "sequential") {
    throw invalidField(`workflow.review_mode ${JSON.stringify(reviewMode)} is refused at tier "high_stakes": the code review must wait for the ` +
      "spec review's approval, so only review_mode sequential is allowed" +
      (floor === "high_stakes" ? ` (minimum tier "high_stakes": ${reasons.join("; ")})` : "") + ".",
    "workflow.review_mode", { review_mode: reviewMode, tier, floor, floor_reasons: reasons });
  }
  return { tier, floor, floor_reasons: reasons, review_mode: reviewMode, repair_allowance: TIER_REPAIR_ALLOWANCE[tier] };
}

function validateExplorerRoles(workflow: WorkflowSpec): void {
  const roles = workflow.explorer_roles;
  if (roles === undefined) return;
  if (workflow.kind !== "ultraplan") {
    throw invalidField(`workflow.explorer_roles applies only to ultraplan; a ${workflow.kind} workflow has no explorers. Remove it.`,
      "workflow.explorer_roles", { kind: workflow.kind });
  }
  if (!isStringList(roles) || roles.length < MIN_EXPLORERS || roles.length > MAX_EXPLORERS) {
    throw invalidField(`workflow.explorer_roles must list ${MIN_EXPLORERS}..${MAX_EXPLORERS} readonly role names.`, "workflow.explorer_roles");
  }
  const seen = new Set<string>();
  for (const role of roles) {
    const definition = getRoleDefinition(role);
    if (definition?.defaultMode !== "readonly") {
      throw invalidField(`workflow.explorer_roles entry ${JSON.stringify(role)} is not a readonly role; explorers only read ` +
        "(for example research, architecture, codebase_qa, root_cause, performance, data_sql, long_context).",
      "workflow.explorer_roles", { role });
    }
    if (seen.has(definition.id)) {
      throw invalidField(`workflow.explorer_roles lists ${JSON.stringify(role)} twice; each explorer needs a distinct role.`,
        "workflow.explorer_roles", { role });
    }
    seen.add(definition.id);
  }
  if (workflow.explorers !== undefined && workflow.explorers !== roles.length) {
    throw invalidField(`workflow.explorers (${workflow.explorers}) disagrees with the ${roles.length} explorer_roles; omit explorers.`,
      "workflow.explorers", { explorers: workflow.explorers });
  }
}

function validateDeliverable(entry: unknown, index: number, seen: Set<string>): void {
  const path = `workflow.deliverables[${index}]`;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw invalidField(`${path} must be an object with an id and a title.`, path);
  const record = entry as Record<string, unknown>;
  const routing = DELIVERABLE_ROUTING_KEYS.filter((key) => Object.hasOwn(record, key) && record[key] !== undefined);
  if (routing.length > 0) {
    throw invalidField(`${path} sets ${routing.join(", ")}: peer deliverables share one role routing, so a per-deliverable model choice is ` +
      "refused. Put model diversity between stages (author vs reviewer) or in a tournament, or set override on an extra subtask.",
    `${path}.${routing[0]}`, { keys: routing });
  }
  const { id, title, prompt, scope, acceptance } = record;
  if (typeof id !== "string" || !DELIVERABLE_ID_PATTERN.test(id)) {
    throw invalidField(`${path}.id must be 1..32 letters, digits, "_" or "-" starting with a letter or digit (no dots or spaces).`,
      `${path}.id`, { id });
  }
  if (id === COHERENCE_NODE_ID) throw invalidField(`${path}.id "${COHERENCE_NODE_ID}" is reserved for the coherence review.`, `${path}.id`, { id });
  if (seen.has(id)) throw invalidField(`Duplicate deliverable id ${JSON.stringify(id)}.`, `${path}.id`, { id });
  seen.add(id);
  if (typeof title !== "string" || !title.trim()) throw invalidField(`${path}.title must be a non-empty string.`, `${path}.title`);
  if (prompt !== undefined && typeof prompt !== "string") throw invalidField(`${path}.prompt must be a string.`, `${path}.prompt`);
  for (const [field, value] of [["scope", scope], ["acceptance", acceptance]] as const) {
    if (value !== undefined && !isStringList(value)) throw invalidField(`${path}.${field} must be a list of strings.`, `${path}.${field}`);
  }
  const unknown = Object.keys(record).filter((key) => !DELIVERABLE_KEYS.has(key) && record[key] !== undefined);
  if (unknown.length > 0) {
    throw invalidField(`${path} has unknown keys ${unknown.join(", ")}; a deliverable takes id, title, prompt, scope and acceptance.`,
      `${path}.${unknown[0]}`, { keys: unknown });
  }
}

function validateDeliverables(workflow: WorkflowSpec): void {
  const { deliverables } = workflow;
  if (deliverables === undefined) {
    for (const field of ["layout", "coherence"] as const) {
      if (workflow[field] !== undefined) {
        throw invalidField(`workflow.${field} applies only together with workflow.deliverables.`, `workflow.${field}`);
      }
    }
    return;
  }
  if (workflow.kind === "tournament") {
    throw invalidField("A tournament compares competing attempts at ONE deliverable, so workflow.deliverables is refused; use " +
      "two_stage_review, spec_driven or research_review with deliverables, or one tournament per deliverable.", "workflow.deliverables");
  }
  if (!Array.isArray(deliverables) || deliverables.length < MIN_DELIVERABLES || deliverables.length > MAX_DELIVERABLES) {
    throw invalidField(`workflow.deliverables must list ${MIN_DELIVERABLES}..${MAX_DELIVERABLES} deliverables.`, "workflow.deliverables",
      Array.isArray(deliverables) ? { deliverables: deliverables.length } : {});
  }
  const seen = new Set<string>();
  deliverables.forEach((entry, index) => validateDeliverable(entry, index, seen));
  if (workflow.layout !== undefined && !(WORKFLOW_LAYOUTS as readonly string[]).includes(workflow.layout)) {
    throw invalidField(`workflow.layout must be one of ${WORKFLOW_LAYOUTS.join(", ")}.`, "workflow.layout", { layout: workflow.layout });
  }
  if (workflow.coherence !== undefined && typeof workflow.coherence !== "boolean") {
    throw invalidField("workflow.coherence must be true or false.", "workflow.coherence");
  }
}

/** Whether a deliverables workflow ends in a coherence review: on by default per deliverable, opt-in for a unified pipeline. */
function wantsCoherence(workflow: WorkflowSpec): boolean {
  return (workflow.layout ?? "per_deliverable") === "unified" ? workflow.coherence === true : workflow.coherence !== false;
}

function designConsult(workflow: TemplateSpec): PlanSubtaskInput[] {
  const shared = forward(workflow, { scope: true, acceptance: true, prompt: true });
  return [
    {
      id: "arch_advisor", title: titled(workflow, "Architecture advisor"), task_type: "architecture", mode: "readonly", output: "plan",
      ...shared, ...readerRequires(workflow),
    },
    {
      id: "second_opinion_advisor", title: titled(workflow, "Second-opinion advisor"), task_type: "second_opinion", mode: "readonly",
      output: "plan", ...shared, ...readerRequires(workflow),
    },
  ];
}

/** Title of a caller-chosen explorer role: the built-in title when it matches one, else the role name ("Root cause explorer"). */
function explorerTitle(role: string): string {
  const known = EXPLORER_ROLES.find((explorer) => explorer.task_type === resolveRoleId(role));
  if (known) return known.title;
  const words = role.trim().replace(/_/g, " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} explorer`;
}

function explorerSlots(workflow: TemplateSpec): ReadonlyArray<{ id: string; task_type: string; title: string }> {
  if (workflow.explorer_roles) {
    return workflow.explorer_roles.map((role, index) => ({ id: `explore_${index + 1}`, task_type: role, title: explorerTitle(role) }));
  }
  const count = Math.min(MAX_EXPLORERS, Math.max(MIN_EXPLORERS, workflow.explorers ?? MIN_EXPLORERS));
  return EXPLORER_ROLES.slice(0, count);
}

function ultraplan(workflow: TemplateSpec): PlanSubtaskInput[] {
  const explorers = explorerSlots(workflow).map((role): PlanSubtaskInput => ({
    id: role.id, title: titled(workflow, role.title), task_type: role.task_type, mode: "readonly", output: "plan",
    ...forward(workflow, { scope: true, acceptance: true, prompt: true }), ...readerRequires(workflow),
  }));
  const explorerIds = explorers.map((explorer) => explorer.id);
  return [
    ...explorers,
    {
      id: "critic_synthesis", title: titled(workflow, "Critic synthesis"), task_type: "second_opinion", mode: "readonly",
      depends_on: explorerIds, inputs: explorerIds.map(structuredOf), output: "plan",
      ...forward(workflow, { scope: true, acceptance: true }), ...synthesisPrompt(workflow),
    },
  ];
}

/**
 * Stored prompt of the ultraplan synthesis, generated only in a deliverables expansion (the explorers there work from a
 * composed request that the synthesis must see too); a plain ultraplan keeps its caller-written launch prompt.
 */
function synthesisPrompt(workflow: TemplateSpec): Pick<PlanSubtaskInput, "prompt"> {
  const context = workflow.stageBrief ? taskContext(workflow) : undefined;
  if (context === undefined) return {};
  return {
    prompt: stagePrompt(context, workflow,
      "Critique and synthesize the explorers' findings for this task into one implementation plan.",
      "The explorers' plans are in <upstream_artifacts>. Compare them, resolve their contradictions, reject weak options with " +
        "reasons, and produce one plan whose steps cover every deliverable listed above and every acceptance criterion; name " +
        "the deliverable ID each step serves. Do not edit files."),
  };
}

/** Appended to a shared request that a generated stage prompt repeats only in part. */
const REQUEST_CUT_NOTE = "\n[... cut; the entry subtask's stored prompt has the full request]";
/** The same note when the entry subtask's stored prompt was cut too, so no stored prompt holds the full request. */
const REQUEST_CUT_TO_LIMIT_NOTE = "\n[... cut to fit the stored-prompt size limit]";

/** The cut note that is true for this workflow's stages. */
function requestCutNote(workflow: TemplateSpec): string {
  return workflow.stageBrief?.entryTruncated === true ? REQUEST_CUT_TO_LIMIT_NOTE : REQUEST_CUT_NOTE;
}

/** The request cut to TASK_EXCERPT_MAX_CHARS, followed by `cutNote` when anything was cut. */
function requestExcerpt(request: string, cutNote: string): string {
  const characters = Array.from(request);
  return characters.length > TASK_EXCERPT_MAX_CHARS
    ? `${characters.slice(0, TASK_EXCERPT_MAX_CHARS).join("")}${cutNote}`
    : request;
}

/**
 * The task as later stages see it: the subject, the shared request (repeated only as an excerpt, see `fitStagePrompt`)
 * and, in a deliverables expansion, the deliverable section that always follows in full.
 */
interface StageContext {
  subject?: string;
  request?: string;
  deliverables?: string;
}

/**
 * The task context of a generated stage. Undefined when the caller gave neither subject nor request, because a stage
 * prompt without the task would be too vague to run unattended.
 */
function taskContext(workflow: TemplateSpec): StageContext | undefined {
  const subject = workflow.title?.trim() || undefined;
  const brief = workflow.stageBrief;
  const request = (brief ? brief.request : workflow.prompt)?.trim() || undefined;
  if (!subject && !request && !brief) return undefined;
  return { subject, request, ...(brief ? { deliverables: brief.deliverables } : {}) };
}

/** Renders the task context with the given request excerpt (none omits the "Original request" block). */
function renderContext(context: StageContext, excerpt: string | undefined): string {
  const lines = context.subject ? [`Task: ${context.subject}`] : [];
  if (excerpt) lines.push("Original request:", excerpt);
  const head = lines.join("\n");
  return context.deliverables !== undefined ? nonBlank([head, context.deliverables]).join("\n\n") : head;
}

function fitsStoredPrompt(text: string): boolean {
  return Buffer.byteLength(text, "utf8") <= MAX_UNIFIED_ENTRY_PROMPT_BYTES;
}

/**
 * Renders a complete stage prompt with as much of the shared request as fits the stored-prompt byte cap. The excerpt is
 * at most `requestExcerpt(request)`; when the whole prompt is still too large, the request is cut further at a code
 * point boundary, and dropped when no room is left. Every other part, deliverable sections included, is kept in full;
 * if those alone exceed the cap, the planner reports the oversized prompt as before.
 */
function fitStagePrompt(
  request: string | undefined, render: (excerpt: string | undefined) => string, cutNote: string = REQUEST_CUT_NOTE,
): string {
  if (!request) return render(undefined);
  const full = render(requestExcerpt(request, cutNote));
  if (fitsStoredPrompt(full)) return full;
  const bare = render(undefined);
  if (!fitsStoredPrompt(bare)) return bare;
  const characters = Array.from(request).slice(0, TASK_EXCERPT_MAX_CHARS);
  const withPrefix = (length: number): string => render(`${characters.slice(0, length).join("")}${cutNote}`);
  // Byte size grows with the prefix length, so the longest fitting prefix is found by binary search.
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fitsStoredPrompt(withPrefix(middle))) low = middle;
    else high = middle - 1;
  }
  return low > 0 ? withPrefix(low) : bare;
}

const NO_ACCEPTANCE_NOTE = "No explicit acceptance criteria were given; judge against the task itself.";
/** Points at the per-deliverable `Acceptance:` lists a deliverable section already carries, instead of repeating them. */
const DELIVERABLE_ACCEPTANCE_NOTE = "Also verify each deliverable's Acceptance criteria listed above.";
const DELIVERABLE_ACCEPTANCE_ONLY_NOTE = "Acceptance criteria: each deliverable's Acceptance criteria listed above.";

/** A criterion that already names its own acceptance ID ("[A3] retries 3 times") keeps it. */
const EXPLICIT_ACCEPTANCE_ID = /^\[(A\d+)\]/;
/** Longest piece of a criterion quoted in a duplicate-ID diagnosis. */
const MAX_QUOTED_CRITERION_CHARS = 120;

function nonBlankCriteria(criteria: readonly string[] | undefined): string[] {
  return (criteria ?? []).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * Stable acceptance IDs of the non-blank criteria, in listed order. Pass 1 reserves every explicit `[A<n>]` prefix and
 * refuses the same explicit ID on two criteria (INVALID_INPUT on `field`); pass 2 gives each remaining criterion the
 * smallest `A<n>` (n = 1, 2, ...) not yet taken, so `["[A2] x", "y"]` yields `["A2", "A1"]`, never a repeated ID. Authors
 * cite these in `requirements_covered`, reviewers in `requirement_id`, so every round refers to a criterion by one ID.
 */
export function acceptanceCriterionIds(criteria: readonly string[] | undefined, field = "workflow.acceptance"): string[] {
  const listed = nonBlankCriteria(criteria);
  const explicit = listed.map((entry) => EXPLICIT_ACCEPTANCE_ID.exec(entry)?.[1]);
  const reserved = new Set<string>();
  explicit.forEach((id, index) => {
    if (id === undefined) return;
    if (reserved.has(id)) {
      const first = explicit.indexOf(id);
      throw invalidField(`Acceptance criteria ${first + 1} and ${index + 1} both declare the explicit acceptance ID [${id}] ` +
        `(${JSON.stringify(listed[index].slice(0, MAX_QUOTED_CRITERION_CHARS))}); give every criterion its own ID or drop the prefix.`,
      field, { acceptance_id: id, criteria_positions: [first + 1, index + 1] });
    }
    reserved.add(id);
  });
  let next = 1;
  return explicit.map((id) => {
    if (id !== undefined) return id;
    while (reserved.has(`A${next}`)) next++;
    const allocated = `A${next}`;
    reserved.add(allocated);
    return allocated;
  });
}

/**
 * One acceptance-ID assignment shared by every stage of a unified deliverables pipeline: the IDs of the shared criteria,
 * and per deliverable the IDs of its own criteria aligned with `acceptance` (undefined for a blank entry). It is computed
 * once over the same order the pipeline's `acceptance` list uses (shared criteria first, then each deliverable's).
 */
interface UnifiedAcceptanceIds {
  shared: readonly string[];
  byDeliverable: ReadonlyMap<string, readonly (string | undefined)[]>;
  all: readonly string[];
}

function unifiedAcceptanceIds(workflow: WorkflowSpec): UnifiedAcceptanceIds {
  const deliverables = workflow.deliverables ?? [];
  const shared = nonBlankCriteria(workflow.acceptance);
  const all = acceptanceCriterionIds([...shared, ...deliverables.flatMap((entry) => nonBlankCriteria(entry.acceptance))], "workflow.deliverables.acceptance");
  let cursor = shared.length;
  const byDeliverable = new Map(deliverables.map((entry) =>
    [entry.id, (entry.acceptance ?? []).map((criterion) => (criterion.trim() ? all[cursor++] : undefined))] as const));
  return { shared: all.slice(0, shared.length), byDeliverable, all };
}

/** How an acceptance block names its IDs. */
interface AcceptanceBlockOptions {
  /** The deliverable sections in the same prompt already list each deliverable's own criteria. */
  deliverableCriteriaAbove?: boolean;
  /** Precomputed IDs of `criteria` (a unified pipeline's shared map); computed from `criteria` alone otherwise. */
  ids?: readonly string[];
  /** The deliverable criteria above carry their own ID in parentheses. */
  deliverableIdsAbove?: boolean;
  /** Shortest wording, for a prompt that would not fit the stored-prompt byte cap otherwise. */
  compact?: boolean;
}

const ACCEPTANCE_ID_CITATION = "Cite them as requirement_id in must_fix and advisories (reviewers) and as requirements_covered[].id (authors).";
const DELIVERABLE_IDS_ABOVE_NOTE = "Each deliverable's criteria above carry their acceptance ID in parentheses.";

/**
 * Line naming the acceptance IDs. It follows the list instead of prefixing each bullet, so the criteria themselves stay
 * verbatim in the prompt.
 */
function acceptanceIdLine(ids: readonly string[], options: AcceptanceBlockOptions): string {
  if (options.compact) return `Acceptance IDs: ${ids.join(", ")}${options.deliverableIdsAbove ? "; deliverable IDs in parentheses above" : ""}.`;
  return `Acceptance IDs, in the order listed: ${ids.join(", ")}.${options.deliverableIdsAbove ? ` ${DELIVERABLE_IDS_ABOVE_NOTE}` : ""} ` +
    ACCEPTANCE_ID_CITATION;
}

/**
 * The acceptance block for `criteria`. With `deliverableCriteriaAbove`, the deliverable sections in the same prompt
 * already list each deliverable's own criteria, so the block names only these and points at those.
 */
function acceptanceBlock(criteria: readonly string[] | undefined, options: AcceptanceBlockOptions = {}): string {
  const listed = nonBlankCriteria(criteria);
  if (listed.length === 0) {
    if (!options.deliverableCriteriaAbove) return NO_ACCEPTANCE_NOTE;
    if (!options.deliverableIdsAbove) return DELIVERABLE_ACCEPTANCE_ONLY_NOTE;
    return `${DELIVERABLE_ACCEPTANCE_ONLY_NOTE}\n${options.compact ? "Acceptance IDs: in parentheses above." : `${DELIVERABLE_IDS_ABOVE_NOTE} ${ACCEPTANCE_ID_CITATION}`}`;
  }
  return [
    "Acceptance criteria:", ...listed.map((entry) => `- ${entry}`), ...(options.deliverableCriteriaAbove ? [DELIVERABLE_ACCEPTANCE_NOTE] : []),
    acceptanceIdLine(options.ids ?? acceptanceCriterionIds(listed), options),
  ].join("\n");
}

/**
 * Closing guidance of every first-round reviewer: one exhaustive pass, nits kept out of the blocking ledger. Kept short:
 * a coherence prompt repeats every deliverable in full and may already sit near the stored-prompt byte cap.
 */
const ROUND_ONE_REVIEW_GUIDANCE =
  "Round 1 is exhaustive: report ALL blocking findings now (critical and high always block); put non-blocking nits in advisories.";
const REPLY_IN_ENGLISH = "Reply in English.";
/** Reviewer instruction used instead of a stage's own closing when the full prompt would not fit the stored-prompt byte cap. */
const COMPACT_REVIEW_CLOSING =
  "Judge the work in <upstream_artifacts> against the task and each acceptance criterion; do not edit files; approve only " +
  "when every criterion is met, otherwise name each problem with its evidence.";

/** A stage's closing instruction, plus the shorter one used when the full prompt would not fit the stored-prompt byte cap. */
interface StageClosing {
  full: string;
  compact: string;
}

/** A first-round reviewer's closing instruction followed by the shared round-one guidance and the reply language. */
function reviewClosing(closing: string): StageClosing {
  const tail = `${ROUND_ONE_REVIEW_GUIDANCE} ${REPLY_IN_ENGLISH}`;
  return { full: `${closing} ${tail}`, compact: `${COMPACT_REVIEW_CLOSING} ${tail}` };
}

/** A stage's acceptance block: the shared criteria only when the stage brief already carries the deliverables' own. */
function stageAcceptanceBlock(workflow: TemplateSpec, compact: boolean): string {
  const brief = workflow.stageBrief;
  return brief?.acceptance !== undefined
    ? acceptanceBlock(brief.acceptance, {
      deliverableCriteriaAbove: brief.hasDeliverableAcceptance === true, ids: brief.acceptanceIds,
      deliverableIdsAbove: brief.deliverableIdsAbove === true, compact,
    })
    : acceptanceBlock(workflow.acceptance, { compact });
}

/**
 * The first rendering that fits the stored-prompt byte cap, trying `renders` in order (each with as much of the request
 * as fits); the last, most compact one when none fits, so the planner reports the oversized prompt as before.
 */
function fitFirstRendering(request: string | undefined, renders: readonly ((excerpt: string | undefined) => string)[], cutNote: string): string {
  let prompt = "";
  for (const render of renders) {
    prompt = fitStagePrompt(request, render, cutNote);
    if (fitsStoredPrompt(prompt)) return prompt;
  }
  return prompt;
}

/**
 * Joins the stage instruction, the task, the acceptance criteria and the closing instruction into one stored prompt that
 * stays within the stored-prompt byte cap: first by clipping only the shared request, then by compact acceptance-ID and
 * closing wording. Every acceptance criterion and deliverable section is always kept in full.
 */
function stagePrompt(context: StageContext, workflow: TemplateSpec, opening: string, closing: string | StageClosing): string {
  const closings = typeof closing === "string" ? { full: closing, compact: closing } : closing;
  const variants: ReadonlyArray<[boolean, string]> = [[false, closings.full], [true, closings.full], [true, closings.compact]];
  return fitFirstRendering(context.request, variants.map(([compact, close]) => {
    const acceptance = stageAcceptanceBlock(workflow, compact);
    return (excerpt: string | undefined) => [opening, renderContext(context, excerpt), acceptance, close].join("\n\n");
  }), requestCutNote(workflow));
}

/** The mode a template's reviewers run in; "sequential" unless the workflow asked otherwise. */
function reviewModeOf(workflow: TemplateSpec): ReviewMode {
  return workflow.review_mode ?? "sequential";
}

/** Pre-stored prompts for the generated review stages, so a batch launch or auto_advance never skips them. */
function reviewPrompts(workflow: TemplateSpec): { specReview?: string; codeReview?: string; unifiedReview?: string } {
  const context = taskContext(workflow);
  if (context === undefined) return {};
  const mode = reviewModeOf(workflow);
  if (mode === "unified") {
    return {
      unifiedReview: stagePrompt(context, workflow,
        "Review the change made for this task in one pass: first its spec compliance, then its code quality.",
        reviewClosing("The author's diff is in <upstream_artifacts>; your working directory is the author's worktree, so read the changed " +
          "files there. First check each acceptance criterion one by one and flag anything required that is missing, wrong, or " +
          "outside the task. Then look for correctness bugs, unhandled errors and edge cases, missing or weak tests, and code " +
          "that does not fit the surrounding style. Report every blocking finding in this one review, with file, line and " +
          "severity. Do not edit files. Approve only when every criterion is met and no blocking defect remains.")),
    };
  }
  return {
    specReview: stagePrompt(context, workflow,
      "Review whether the change made for this task does what the task and its acceptance criteria require.",
      reviewClosing("The author's diff is in <upstream_artifacts>; your working directory is the author's worktree, so read the changed " +
        "files there. Check each acceptance criterion one by one and flag anything required that is missing, wrong, or " +
        "outside the task. Do not edit files. Approve only when every criterion is met; otherwise request changes and " +
        "name each unmet criterion with file and line evidence.")),
    codeReview: mode === "parallel"
      ? stagePrompt(context, workflow,
        "Review the code quality of the change made for this task.",
        reviewClosing("<upstream_artifacts> holds the author's diff; your working directory is the author's worktree. A separate reviewer " +
          "checks spec compliance at the same time, so do not judge acceptance criteria unless a gap hides a defect. Look for " +
          "correctness bugs, unhandled errors and edge cases, missing or weak tests, and code that does not fit the " +
          "surrounding style. Do not edit files. Give every finding a file, line and severity."))
      : stagePrompt(context, workflow,
        "Review the code quality of the change made for this task.",
        reviewClosing("<upstream_artifacts> holds the author's diff and the spec compliance review's verdict; your working directory is the " +
          "author's worktree. Look for correctness bugs, unhandled errors and edge cases, missing or weak tests, and code " +
          "that does not fit the surrounding style; do not repeat spec compliance findings unless they hide a defect. Do not " +
          "edit files. Give every finding a file, line and severity.")),
  };
}

/** Whether a two_stage_review or spec_driven workflow gets a ui_review stage: explicit, or implied by a UI author role. */
function wantsVisualReview(workflow: TemplateSpec): boolean {
  if (!VISUAL_REVIEW_KINDS.has(workflow.kind)) return false;
  return workflow.visual_review ?? VISUAL_AUTHOR_ROLES.has(resolveRoleId(workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE));
}

/** Readonly visual review of the author's worktree, run after the spec review next to the code review. */
function visualReviewStage(workflow: TemplateSpec, authorId: string): PlanSubtaskInput {
  const context = taskContext(workflow);
  return {
    id: "ui_review", title: titled(workflow, "Visual UI review"), task_type: "ui_review", mode: "readonly",
    // Sequential: after the spec review. Parallel and unified have no spec review to wait for, so it runs beside the reviewers.
    depends_on: [reviewModeOf(workflow) === "sequential" ? "spec_review" : authorId], cwd_from: authorId, inputs: [diffOf(authorId)], output: "verdict",
    ...forward(workflow, { acceptance: true }),
    ...(context === undefined ? {} : {
      prompt: stagePrompt(context, workflow,
        "Review the user interface produced for this task: layout, visual polish, interaction and accessibility.",
        reviewClosing("The author's diff is in <upstream_artifacts>; your working directory is the author's worktree, so inspect the changed UI " +
          "files there (render them in a browser when one is available). Check layout at narrow and wide widths, spacing, " +
          "typography, color contrast, keyboard focus and accessible names. Do not edit files. Approve only when the UI meets the " +
          "task and its acceptance criteria; otherwise request changes and name each problem with file and line evidence.")),
    }),
  };
}

/** spec_review -> code_review pair (plus ui_review when requested) that inspects the author's worktree. */
function reviewStages(workflow: TemplateSpec, authorId: string): PlanSubtaskInput[] {
  const prompts = reviewPrompts(workflow);
  const mode = reviewModeOf(workflow);
  const stages: PlanSubtaskInput[] = mode === "unified" ? [
    {
      id: UNIFIED_REVIEW_NODE_ID, title: titled(workflow, "Unified spec and code review"), task_type: "review", mode: "readonly",
      depends_on: [authorId], cwd_from: authorId, inputs: [diffOf(authorId)], output: "verdict",
      ...forward(workflow, { acceptance: true }), ...(prompts.unifiedReview ? { prompt: prompts.unifiedReview } : {}),
    },
  ] : [
    {
      id: "spec_review", title: titled(workflow, "Spec compliance review"), task_type: "spec_review", mode: "readonly",
      depends_on: [authorId], cwd_from: authorId, inputs: [diffOf(authorId)], output: "verdict",
      ...forward(workflow, { acceptance: true }), ...(prompts.specReview ? { prompt: prompts.specReview } : {}),
    },
    {
      // Parallel: both reviewers read the same author diff, so the second review wave disappears.
      id: "code_review", title: titled(workflow, "Code quality review"), task_type: "review", mode: "readonly",
      depends_on: [mode === "parallel" ? authorId : "spec_review"], cwd_from: authorId,
      inputs: mode === "parallel" ? [diffOf(authorId)] : [diffOf(authorId), structuredOf("spec_review")], output: "verdict",
      ...(prompts.codeReview ? { prompt: prompts.codeReview } : {}),
    },
  ];
  return wantsVisualReview(workflow) ? [...stages, visualReviewStage(workflow, authorId)] : stages;
}

function twoStageReview(workflow: TemplateSpec): PlanSubtaskInput[] {
  return [
    {
      id: "author", title: titled(workflow, "Author"), task_type: workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE,
      mode: "write", isolation: "worktree", output: "patch_report", ...forward(workflow, { scope: true, acceptance: true, prompt: true }),
    },
    ...reviewStages(workflow, "author"),
  ];
}

/** Pre-stored prompts for the generated critique and implementation stages of spec_driven. */
function specDrivenPrompts(workflow: TemplateSpec): { critic?: string; implement?: string } {
  const context = taskContext(workflow);
  if (context === undefined) return {};
  const scope = (workflow.scope ?? []).map((entry) => entry.trim()).filter(Boolean);
  const scopeRule = scope.length > 0 ? `Change only files inside the declared scope (${scope.join(", ")}). ` : "";
  return {
    critic: stagePrompt(context, workflow,
      "Critique the specification written for this task before anyone implements it.",
      reviewClosing("The specification is in <upstream_artifacts>. Check that it covers every acceptance criterion, names the files and " +
        "interfaces to change, handles failure and edge cases, and includes a test plan. Do not edit files. Approve when " +
        "it is ready to implement; otherwise request changes and list each gap.")),
    implement: stagePrompt(context, workflow,
      "Implement the specification written for this task.",
      `The specification is in <upstream_artifacts>; follow it. ${scopeRule}Add or update tests for the changed behavior, ` +
        "run them, and report what you changed and verified."),
  };
}

function specDriven(workflow: TemplateSpec): PlanSubtaskInput[] {
  const prompts = specDrivenPrompts(workflow);
  return [
    {
      id: "spec", title: titled(workflow, "Write specification"), task_type: "architecture", mode: "readonly", output: "plan",
      ...forward(workflow, { scope: true, acceptance: true, prompt: true }),
    },
    {
      id: "spec_critic", title: titled(workflow, "Critique specification"), task_type: "second_opinion", mode: "readonly",
      depends_on: ["spec"], inputs: [structuredOf("spec")], output: "verdict", ...forward(workflow, { acceptance: true }),
      ...(prompts.critic ? { prompt: prompts.critic } : {}),
    },
    {
      id: "implement", title: titled(workflow, "Implement specification"), task_type: workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE,
      mode: "write", isolation: "worktree", depends_on: ["spec_critic"], inputs: [structuredOf("spec")], output: "patch_report",
      ...forward(workflow, { scope: true, acceptance: true }), ...(prompts.implement ? { prompt: prompts.implement } : {}),
    },
    ...reviewStages(workflow, "implement"),
  ];
}

function tournament(workflow: TemplateSpec): PlanSubtaskInput[] {
  return [{
    id: "solve", title: titled(workflow, "Best-of-N solution"), task_type: workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE,
    mode: "write", isolation: "worktree", output: "patch_report",
    candidates: workflow.candidates ?? DEFAULT_TOURNAMENT_CANDIDATES,
    ...(workflow.angles !== undefined ? { angles: [...workflow.angles] } : {}),
    ...(workflow.candidate_routes !== undefined ? { candidate_routes: workflow.candidate_routes.map((route) => ({ ...route })) } : {}),
    diversity: workflow.diversity ?? "vendor",
    judge_permutations: workflow.judge_permutations ?? 1,
    ...forward(workflow, { scope: true, acceptance: true, prompt: true }),
  }];
}

/** Stored prompt of the research_review verifier; generated whenever the task is known, so a batch launch never skips it. */
function verifyPrompt(workflow: TemplateSpec): string | undefined {
  const context = taskContext(workflow);
  if (context === undefined) return undefined;
  return stagePrompt(context, workflow,
    "Independently verify the research result produced for this task.",
    reviewClosing("The research result is in <upstream_artifacts>. Check every factual claim against primary sources or the material it " +
      "cites; look for contradictions, unsupported assumptions and traps such as outdated data, wrong units, or model and " +
      "version mismatches; and check each acceptance criterion one by one. Do not edit files. Approve only when the result " +
      "is correct and meets every criterion; otherwise request changes and list each problem with its evidence."));
}

/** Readonly research, then an independent cross-vendor verification of it; nothing writes. */
function researchReview(workflow: TemplateSpec): PlanSubtaskInput[] {
  const prompt = verifyPrompt(workflow);
  return [
    {
      id: "research", title: titled(workflow, "Research"), task_type: "research", mode: "readonly", output: "plan",
      ...forward(workflow, { scope: true, acceptance: true, prompt: true }), ...readerRequires(workflow),
    },
    {
      id: "verify", title: titled(workflow, "Independent verification"), task_type: "second_opinion", mode: "readonly",
      depends_on: ["research"], inputs: [structuredOf("research")], output: "verdict",
      ...forward(workflow, { acceptance: true }), ...(prompt === undefined ? {} : { prompt }),
    },
  ];
}

const TEMPLATES: Record<WorkflowKind, (workflow: TemplateSpec) => PlanSubtaskInput[]> = {
  design_consult: designConsult,
  ultraplan,
  two_stage_review: twoStageReview,
  spec_driven: specDriven,
  tournament,
  research_review: researchReview,
};

// ---------------------------------------------------------------------------
// Multi-deliverable composition
// ---------------------------------------------------------------------------

function nonBlank(values: readonly (string | undefined)[]): string[] {
  return values.map((value) => value?.trim()).filter((value): value is string => Boolean(value));
}

/** The workflow without its multi-deliverable fields: the base every expanded pipeline starts from. */
function baseSpec(workflow: WorkflowSpec): WorkflowSpec {
  const { deliverables: _deliverables, layout: _layout, coherence: _coherence, ...base } = workflow;
  return base;
}

/** "Deliverable m1 (1 of 3): Title", then its own request and a note that its peers run elsewhere. */
function deliverableBrief(deliverable: WorkflowDeliverable, all: readonly WorkflowDeliverable[]): string {
  const position = all.indexOf(deliverable) + 1;
  const peers = all.filter((entry) => entry !== deliverable).map((entry) => entry.id).join(", ");
  return nonBlank([
    `Deliverable ${deliverable.id} (${position} of ${all.length}): ${deliverable.title.trim()}`,
    deliverable.prompt,
    `Work on deliverable ${deliverable.id} only; its peers (${peers}) are separate subtasks with the same role.`,
  ]).join("\n\n");
}

function deliverableSpec(workflow: WorkflowSpec, deliverable: WorkflowDeliverable, all: readonly WorkflowDeliverable[]): TemplateSpec {
  const parent = workflow.title?.trim();
  const scope = deliverable.scope ?? workflow.scope;
  const acceptance = [...(workflow.acceptance ?? []), ...(deliverable.acceptance ?? [])];
  const brief = deliverableBrief(deliverable, all);
  return {
    ...baseSpec(workflow),
    title: parent ? `${parent} — ${deliverable.title.trim()}` : deliverable.title.trim(),
    // The entry node gets the whole request; later stages get the shared part cut and this deliverable in full.
    prompt: nonBlank([workflow.prompt, brief]).join("\n\n"),
    stageBrief: { request: workflow.prompt, deliverables: brief },
    scope: scope ? [...scope] : undefined,
    acceptance: acceptance.length > 0 ? acceptance : undefined,
  };
}

/** Prefixes a node's ID and every local reference with the deliverable ID; writers always get their own worktree. */
function namespaced(prefix: string, node: PlanSubtaskInput): PlanSubtaskInput {
  const local = (reference: string): string => `${prefix}.${reference}`;
  return {
    ...node, id: local(node.id),
    ...(node.depends_on ? { depends_on: node.depends_on.map(local) } : {}),
    ...(node.inputs ? { inputs: node.inputs.map((edge) => ({ ...edge, from: local(edge.from) })) } : {}),
    ...(node.cwd_from !== undefined ? { cwd_from: local(node.cwd_from) } : {}),
    ...(node.mode === "write" ? { isolation: "worktree" as const } : {}),
  };
}

/** Nodes no other node of the same pipeline depends on, reads from, or inspects. */
function terminalIds(nodes: readonly PlanSubtaskInput[]): string[] {
  const referenced = new Set(nodes.flatMap((node) => [
    ...(node.depends_on ?? []), ...(node.inputs ?? []).map((edge) => edge.from), ...(node.cwd_from !== undefined ? [node.cwd_from] : []),
  ]));
  return nodes.map((node) => node.id).filter((id) => !referenced.has(id));
}

/** " (A3)" after a criterion, unless the criterion already opens with its explicit `[A3]`. */
function criterionIdSuffix(criterion: string, id: string | undefined): string {
  return id === undefined || criterion.trim().startsWith(`[${id}]`) ? "" : ` (${id})`;
}

/**
 * One deliverable in full: heading, its own request, scope and acceptance criteria. With `ids` (aligned with the
 * deliverable's `acceptance`), each criterion keeps its exact text and is followed by its acceptance ID in parentheses.
 */
function deliverableSection(entry: WorkflowDeliverable, ids?: readonly (string | undefined)[]): string {
  return nonBlank([
    `## Deliverable ${entry.id}: ${entry.title.trim()}`,
    entry.prompt,
    entry.scope && entry.scope.length > 0 ? `Scope: ${entry.scope.join(", ")}` : undefined,
    entry.acceptance && entry.acceptance.length > 0
      ? ["Acceptance:", ...entry.acceptance.map((criterion, index) => `- ${criterion}${criterionIdSuffix(criterion, ids?.[index])}`)].join("\n")
      : undefined,
  ]).join("\n");
}

const MAX_UNIFIED_ENTRY_PROMPT_BYTES = 65_536;

/**
 * Fits a shared narrative ahead of a preserved deliverables section within the stored-prompt UTF-8 byte cap; `truncated`
 * tells whether any of the narrative had to be cut or dropped.
 */
function fitSharedAheadOfDeliverables(shared: string | undefined, section: string): { prompt: string; truncated: boolean } {
  const trimmed = shared?.trim();
  if (!trimmed) return { prompt: section, truncated: false };
  const combined = `${trimmed}\n\n${section}`;
  if (Buffer.byteLength(combined, "utf8") <= MAX_UNIFIED_ENTRY_PROMPT_BYTES) return { prompt: combined, truncated: false };
  const suffix = "\n… [truncated]\n\n";
  const budget = MAX_UNIFIED_ENTRY_PROMPT_BYTES - Buffer.byteLength(section, "utf8") - Buffer.byteLength(suffix, "utf8");
  if (budget <= 0) return { prompt: section, truncated: true };
  // Slice conservatively by code points without splitting a surrogate pair.
  let lo = 0;
  let hi = trimmed.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(trimmed.slice(0, mid), "utf8") <= budget) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0 && end < trimmed.length) {
    const code = trimmed.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return { prompt: `${trimmed.slice(0, end)}${suffix}${section}`, truncated: true };
}

/** Artifact edges delivering both the actual deliverable outputs (plans/diffs/patch reports) and terminal verdicts. */
function coherenceInputs(pipelines: readonly (readonly PlanSubtaskInput[])[], terminals: readonly string[]): ArtifactInputEdge[] {
  const edges: ArtifactInputEdge[] = [];
  const seen = new Set<string>();
  const add = (edge: ArtifactInputEdge): void => {
    const key = `${edge.from}:${edge.part}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  };
  for (const pipeline of pipelines) {
    const writers = pipeline.filter((node) => node.mode === "write");
    if (writers.length > 0) {
      for (const writer of writers) {
        add(diffOf(writer.id));
        add(structuredOf(writer.id));
      }
    } else {
      for (const producer of pipeline.filter((node) => node.output === "plan")) add(structuredOf(producer.id));
    }
  }
  for (const terminal of terminals) add(structuredOf(terminal));
  return edges;
}

/** Readonly review of all deliverables as one set, fed by both the deliverable outputs and terminal verdicts before it. */
function coherenceNode(
  workflow: WorkflowSpec, pipelines: readonly (readonly PlanSubtaskInput[])[], terminals: readonly string[], layout: WorkflowLayout,
  entryTruncated = false, unifiedIds?: UnifiedAcceptanceIds,
): PlanSubtaskInput {
  const deliverables = workflow.deliverables!;
  const context = taskContext(baseSpec(workflow));
  const hasDeliverableAcceptance = deliverables.some((entry) => (entry.acceptance?.length ?? 0) > 0);
  const inputs = coherenceInputs(pipelines, terminals);
  const inputList = [...new Set(inputs.map((edge) => edge.from))].join(", ");
  const sections = deliverables.map((entry) => deliverableSection(entry, unifiedIds?.byDeliverable.get(entry.id)));
  const closing = reviewClosing((layout === "unified"
    ? `<upstream_artifacts> holds the outputs and final verdicts of the unified pipeline (${inputList}). Check every listed deliverable and `
    : `<upstream_artifacts> holds the outputs and final verdicts of each deliverable's pipeline (${inputList}). Synthesize them and `) +
    "check that the deliverables are consistent with each other: shared assumptions, names, values and settings agree, nothing " +
    "in one contradicts another, and together they integrate into one coherent result that meets the shared acceptance " +
    "criteria. Do not edit files. Approve only when the set is coherent; otherwise request changes and name each " +
    "inconsistency with the deliverable IDs involved.");
  const render = (compact: boolean) => (excerpt: string | undefined): string => [
    layout === "unified"
      ? "Review the deliverables below together, as one set, after the unified pipeline produced and reviewed them."
      : "Review the deliverables below together, as one set, after each one passed its own pipeline.",
    ...(context === undefined ? [] : nonBlank([renderContext(context, excerpt)])),
    ["Deliverables:", ...deliverables.map((entry) => `- ${entry.id}: ${entry.title.trim()}`)].join("\n"),
    ...sections,
    acceptanceBlock(workflow.acceptance, {
      deliverableCriteriaAbove: hasDeliverableAcceptance, ids: unifiedIds?.shared,
      deliverableIdsAbove: unifiedIds !== undefined && hasDeliverableAcceptance, compact,
    }),
    compact ? closing.compact : closing.full,
  ].join("\n\n");
  const prompt = fitFirstRendering(context?.request, [render(false), render(true)], entryTruncated ? REQUEST_CUT_TO_LIMIT_NOTE : REQUEST_CUT_NOTE);
  return {
    id: COHERENCE_NODE_ID, title: titled(workflow, "Cross-deliverable coherence review"), task_type: "second_opinion", mode: "readonly",
    output: "verdict", depends_on: [...terminals], inputs, ...forward(workflow, { acceptance: true }), prompt,
  };
}

function perDeliverable(workflow: WorkflowSpec): PlanSubtaskInput[] {
  const deliverables = workflow.deliverables!;
  const pipelines = deliverables.map((deliverable) =>
    TEMPLATES[workflow.kind](deliverableSpec(workflow, deliverable, deliverables)).map((node) => namespaced(deliverable.id, node)));
  const nodes = pipelines.flat();
  return wantsCoherence(workflow) ? [...nodes, coherenceNode(workflow, pipelines, pipelines.flatMap(terminalIds), "per_deliverable")] : nodes;
}

/** Entry-prompt line mapping the pipeline's acceptance list (shared criteria first, then each deliverable's) to its IDs. */
function unifiedEntryIdLine(acceptanceIds: UnifiedAcceptanceIds): string | undefined {
  if (acceptanceIds.all.length === 0) return undefined;
  const marked = acceptanceIds.all.length > acceptanceIds.shared.length ? ` ${DELIVERABLE_IDS_ABOVE_NOTE}` : "";
  return `Acceptance IDs, in the order of the acceptance criteria list: ${acceptanceIds.all.join(", ")}.${marked} ` +
    "Cite them as requirements_covered[].id.";
}

/** One pipeline whose title, request, scope and acceptance criteria enumerate every deliverable. */
function unifiedSpec(workflow: WorkflowSpec, acceptanceIds: UnifiedAcceptanceIds): TemplateSpec {
  const deliverables = workflow.deliverables!;
  const ids = deliverables.map((entry) => entry.id).join(", ");
  const parent = workflow.title?.trim();
  const section = [
    `Produce all ${deliverables.length} deliverables below as one cohesive result and keep them consistent with each other.`,
    ...deliverables.map((entry) => deliverableSection(entry, acceptanceIds.byDeliverable.get(entry.id))),
  ].join("\n\n");
  const hasDeliverableAcceptance = deliverables.some((item) => (item.acceptance?.length ?? 0) > 0);
  // A deliverable without its own scope inherits the workflow scope; with neither, the work is not confined at all.
  const unscoped = workflow.scope === undefined && deliverables.some((entry) => entry.scope === undefined);
  const scope = unscoped ? undefined : [...new Set([...(workflow.scope ?? []), ...deliverables.flatMap((entry) => entry.scope ?? [])])];
  const acceptance = [
    ...(workflow.acceptance ?? []).filter((criterion) => criterion.trim() !== ""),
    ...deliverables.flatMap((entry) =>
      (entry.acceptance ?? []).filter((criterion) => criterion.trim() !== "").map((criterion) => `[${entry.id}] ${criterion}`)),
  ];
  // Reserve space for the full deliverables section so a large shared prompt never fails the 65,536-byte limit. The
  // entry also names the whole ID assignment, because its stored prompt does not repeat the shared criteria.
  const entryIdLine = unifiedEntryIdLine(acceptanceIds);
  const entry = fitSharedAheadOfDeliverables(workflow.prompt, entryIdLine ? `${section}\n\n${entryIdLine}` : section);
  return {
    ...baseSpec(workflow),
    title: parent ? `${parent} [${ids}]` : `Deliverables ${ids}`,
    prompt: entry.prompt,
    // `section` already lists each deliverable's own criteria, so stage prompts repeat only the shared ones.
    stageBrief: {
      request: workflow.prompt, deliverables: section, acceptance: workflow.acceptance ?? [], acceptanceIds: acceptanceIds.shared,
      hasDeliverableAcceptance, deliverableIdsAbove: hasDeliverableAcceptance, entryTruncated: entry.truncated,
    },
    scope: scope && scope.length > 0 ? scope : undefined,
    acceptance: acceptance.length > 0 ? acceptance : undefined,
  };
}

function unified(workflow: WorkflowSpec): PlanSubtaskInput[] {
  // One ID assignment for the whole pipeline: author, reviewers and coherence all cite the same [A1..An].
  const acceptanceIds = unifiedAcceptanceIds(workflow);
  const spec = unifiedSpec(workflow, acceptanceIds);
  const nodes = TEMPLATES[workflow.kind](spec);
  return wantsCoherence(workflow)
    ? [...nodes, coherenceNode(workflow, [nodes], terminalIds(nodes), "unified", spec.stageBrief?.entryTruncated === true, acceptanceIds)]
    : nodes;
}

function expandTemplate(workflow: WorkflowSpec): PlanSubtaskInput[] {
  if (workflow.deliverables === undefined) return TEMPLATES[workflow.kind](workflow);
  return (workflow.layout ?? "per_deliverable") === "unified" ? unified(workflow) : perDeliverable(workflow);
}

/**
 * Expands a workflow template into plain subtasks. `extraSubtasks` are appended after the template's nodes and may
 * depend on them; duplicate IDs, out-of-range counts and unknown references are rejected later by the planner.
 */
export function expandWorkflow(workflow: WorkflowSpec, extraSubtasks?: PlanSubtaskInput[]): WorkflowExpansion {
  validateWorkflow(workflow);
  const policy = resolveWorkflowPolicy(workflow);
  const generated = expandTemplate(policy ? { ...workflow, review_mode: policy.review_mode } : workflow);
  const subtasks = [...generated, ...(extraSubtasks ?? [])];
  return {
    subtasks,
    generatedIds: generated.map((node) => node.id),
    ...(policy ? { policy } : {}),
    ...(workflow.kind === "design_consult" ? { inferredIntent: "design_consult" as const } : {}),
    ...(workflow.deliverables ? {
      deliverables: { layout: workflow.layout ?? "per_deliverable", ids: workflow.deliverables.map((entry) => entry.id) },
    } : {}),
  };
}

// ---------------------------------------------------------------------------
// Delta review: follow-up reviews after a repair
// ---------------------------------------------------------------------------

/** What a follow-up review round needs to know about the repair it checks. */
export interface DeltaReviewInput {
  /** The write node that holds the repair; with "worktree" isolation every follow-up reviewer inspects it through `cwd_from`. */
  repair_id: string;
  /**
   * How the repair ran (default "worktree"). "worktree": reviewers open the repair's worktree through `cwd_from`. "shared":
   * the repair edited the shared checkout, which leaves no worktree behind, so `cwd_from` is omitted and reviewers read the
   * shared checkout plus the saved repair diff.
   */
  repair_isolation?: IsolationMode;
  /**
   * Earned confirmation round: one unified reviewer (`review_r<round>`) that only confirms the remaining open blockers are
   * fixed and nothing regressed; `review_mode` is ignored. See `buildConfirmationReviewSubtask`.
   */
  confirmation?: boolean;
  /** Review nodes of the previous round: their verdicts carry the open `must_fix` ledger the repair has to close. */
  prior_review_ids: string[];
  /** The review round being scheduled, 2 or more (round 1 is the exhaustive first review). */
  round: number;
  /** How the follow-up reviewers run; use the mode of the first round so every stale required review runs again (default "sequential"). */
  review_mode?: ReviewMode;
  /** Paths the repair changed; reviewers are told to stay inside them and the nodes carry them as their scope. */
  repair_scope?: string[];
  /** Short task label appended to every generated title. */
  title?: string;
  /** Acceptance criteria forwarded to the spec-facing reviewers. */
  acceptance?: string[];
  /** Prefix for the generated node IDs (`<prefix>.<node>_r<round>`), for a deliverable's namespaced pipeline; `repair_id` and `prior_review_ids` are full IDs. */
  id_prefix?: string;
}

const REPAIR_ISOLATION_MODES = ["worktree", "shared"] as const satisfies readonly IsolationMode[];
/** Local ID stem of the earned confirmation reviewer (`review_r<round>`). */
const CONFIRMATION_NODE_STEM = "review";

function deltaIds(round: number, prefix: string | undefined): { spec: string; code: string; unified: string; confirmation: string } {
  const local = (id: string): string => (prefix ? `${prefix}.${id}_r${round}` : `${id}_r${round}`);
  return { spec: local("spec_review"), code: local("code_review"), unified: local(UNIFIED_REVIEW_NODE_ID), confirmation: local(CONFIRMATION_NODE_STEM) };
}

function validateDeltaReview(input: DeltaReviewInput): void {
  if (typeof input !== "object" || input === null) throw invalidField("delta review input must be an object.", "delta_review");
  if (typeof input.repair_id !== "string" || !input.repair_id.trim()) {
    throw invalidField("delta review needs the repair_id of the write node that holds the repair.", "delta_review.repair_id");
  }
  if (!isStringList(input.prior_review_ids) || input.prior_review_ids.length === 0 || input.prior_review_ids.some((id) => !id.trim())) {
    throw invalidField("delta review needs prior_review_ids: the previous round's review nodes whose verdicts it must re-check.",
      "delta_review.prior_review_ids");
  }
  if (!Number.isInteger(input.round) || input.round < 2) {
    throw invalidField("delta review round must be an integer of 2 or more; round 1 is the exhaustive first review.", "delta_review.round",
      { round: input.round });
  }
  if (input.review_mode !== undefined && !(REVIEW_MODES as readonly string[]).includes(input.review_mode)) {
    throw invalidField(`delta review review_mode must be one of ${REVIEW_MODES.join(", ")}.`, "delta_review.review_mode", { review_mode: input.review_mode });
  }
  for (const field of ["repair_scope", "acceptance"] as const) {
    if (input[field] !== undefined && !isStringList(input[field])) throw invalidField(`delta review ${field} must be a list of strings.`, `delta_review.${field}`);
  }
  if (input.repair_isolation !== undefined && !(REPAIR_ISOLATION_MODES as readonly string[]).includes(input.repair_isolation)) {
    throw invalidField(`delta review repair_isolation must be one of ${REPAIR_ISOLATION_MODES.join(", ")}.`, "delta_review.repair_isolation",
      { repair_isolation: input.repair_isolation });
  }
  if (input.confirmation !== undefined && typeof input.confirmation !== "boolean") {
    throw invalidField("delta review confirmation must be true or false.", "delta_review.confirmation");
  }
}

/**
 * Where a follow-up reviewer reads the repair: through `cwd_from` for a worktree repair, from the shared checkout otherwise.
 * `artifacts` says truthfully what <upstream_artifacts> carries: a shared repair may leave no captured diff behind, so its
 * reviewers are told to inspect the shared checkout directly against the prior verdicts when no diff is attached.
 */
function repairLocation(input: DeltaReviewInput): {
  cwdFrom: Pick<PlanSubtaskInput, "cwd_from">; artifacts: (verdictsLabel: string) => string;
} {
  if ((input.repair_isolation ?? "worktree") === "shared") {
    return {
      cwdFrom: {},
      artifacts: (verdictsLabel) => `<upstream_artifacts> carries ${verdictsLabel} and the repair diff if one was captured; ` +
        "your working directory is the shared checkout containing the repair. If no diff artifact is attached, inspect the " +
        "shared checkout directly against the prior verdicts.",
    };
  }
  return {
    cwdFrom: { cwd_from: input.repair_id },
    artifacts: (verdictsLabel) => `<upstream_artifacts> holds the repair diff and ${verdictsLabel}; your working directory is the repair's worktree.`,
  };
}

/** The earned confirmation reviewer: one unified readonly node that only confirms the open blockers are closed. */
function confirmationReviewNode(input: DeltaReviewInput, scopeList: readonly string[], titledRound: (base: string) => string): PlanSubtaskInput {
  const { repair_id: repairId, round, prior_review_ids: prior } = input;
  const location = repairLocation(input);
  const prompt = [
    `This is review round ${round}, the final earned confirmation round of a repair, not a fresh review.`,
    location.artifacts(`the previous verdicts (${prior.join(", ")})`),
    "Verify ONLY that each blocking must_fix finding still open in the previous verdicts is fixed, and that the repair " +
      "introduced no regressions" + (scopeList.length > 0 ? ` inside ${scopeList.join(", ")}.` : "."),
    "List the finding IDs you confirm fixed in closed[]: a prior open blocker closes only when listed there (an omitted one stays " +
      "open and vetoes approve). Report in must_fix only blockers that are still open (provenance " +
      "prior_open) or that the repair broke (provenance regression), with file, line and evidence.",
    "Do not reopen findings that were already closed and do not widen the scope; put any non-blocking nits in advisories. " +
      "Do not edit files.",
    REPLY_IN_ENGLISH,
  ].join(" ");
  return {
    id: deltaIds(round, input.id_prefix).confirmation, title: titledRound("Confirmation review"), task_type: "review",
    mode: "readonly", output: "verdict", delta_review: true, depends_on: [repairId], inputs: [diffOf(repairId), ...prior.map(structuredOf)],
    ...location.cwdFrom,
    ...(scopeList.length > 0 ? { scope: [...scopeList] } : {}),
    ...(input.acceptance && input.acceptance.length > 0 ? { acceptance: [...input.acceptance] } : {}),
    prompt,
  };
}

/**
 * Follow-up review nodes for round 2 and later. Each reads the repair's worktree and diff and carries the previous round's
 * verdicts, so the reviewer judges the repair diff against the open `must_fix` ledger instead of re-reading the whole change.
 * The node set mirrors the first round's `review_mode`: one unified node, or a spec_review and a code_review (the code review
 * after the spec review in "sequential", beside it in "parallel"). `confirmation: true` instead builds the single earned
 * confirmation reviewer; `repair_isolation: "shared"` drops `cwd_from` and keeps the diff and verdict inputs.
 */
export function buildDeltaReviewSubtasks(input: DeltaReviewInput): PlanSubtaskInput[] {
  validateDeltaReview(input);
  const { repair_id: repairId, round } = input;
  const mode = input.review_mode ?? "sequential";
  const ids = deltaIds(round, input.id_prefix);
  const prior = input.prior_review_ids;
  const scopeList = (input.repair_scope ?? []).map((entry) => entry.trim()).filter(Boolean);
  const label = input.title?.trim();
  const titledRound = (base: string): string => `${base} (round ${round})${label ? `: ${label}` : ""}`;
  if (input.confirmation === true) return [confirmationReviewNode(input, scopeList, titledRound)];
  const location = repairLocation(input);
  const shared = {
    mode: "readonly" as const, ...location.cwdFrom, output: "verdict" as const, delta_review: true,
    ...(scopeList.length > 0 ? { scope: scopeList } : {}),
    ...(input.acceptance && input.acceptance.length > 0 ? { acceptance: [...input.acceptance] } : {}),
  };
  const deltaContext = [
    `This is review round ${round}: a delta re-review of a repair, not a fresh review.`,
    location.artifacts(`the previous round's verdicts (${prior.join(", ")})`),
    scopeList.length > 0 ? `Look only at the repair diff inside ${scopeList.join(", ")} and what it affects.` : "Look only at the repair diff and what it affects.",
    "First confirm that each open must_fix finding from the previous verdicts is fixed; then check the repair for new defects it introduced.",
    "List the finding IDs you confirm fixed in closed[]: every prior open blocker MUST be listed there to close (an omitted one stays",
    "open and vetoes approve). Mark each must_fix item's provenance (prior_open, regression or new_in_delta);",
    "put nits and findings outside the repair diff in advisories[] (provenance out_of_delta), not in must_fix, unless they are critical or high.",
    "Do not re-report findings that were already closed. Do not edit files.",
    REPLY_IN_ENGLISH,
  ].join(" ");
  const verdictInputs = [diffOf(repairId), ...prior.map(structuredOf)];
  const node = (id: string, task_type: string, title: string, depends_on: string[], inputs: ArtifactInputEdge[], focus: string): PlanSubtaskInput => ({
    id, title: titledRound(title), task_type, depends_on, inputs, ...shared, prompt: `${focus} ${deltaContext}`,
  });
  if (mode === "unified") {
    return [node(ids.unified, "review", "Unified delta review", [repairId], verdictInputs,
      "Delta-review the repair for spec compliance and code quality together.")];
  }
  const specNode = node(ids.spec, "spec_review", "Spec delta review", [repairId], verdictInputs,
    "Delta-review the repair for spec compliance: every open acceptance criterion from the previous verdicts.");
  const sequential = mode === "sequential";
  const codeNode = node(ids.code, "review", "Code delta review", [sequential ? ids.spec : repairId],
    sequential ? [...verdictInputs, structuredOf(ids.spec)] : verdictInputs,
    "Delta-review the repair for code quality: correctness, edge cases, tests and style of the changed lines.");
  return [specNode, codeNode];
}

/** The earned confirmation reviewer of round `input.round` as one plan subtask (`<prefix.>review_r<round>`). */
export function buildConfirmationReviewSubtask(input: Omit<DeltaReviewInput, "confirmation" | "review_mode">): PlanSubtaskInput {
  return buildDeltaReviewSubtasks({ ...input, confirmation: true })[0];
}

/**
 * The recommended round >= 2 pattern: ONE unified cross-vendor delta reviewer (`<prefix.>unified_review_r<round>`, `delta_review:
 * true`, so it keeps the deep model at "medium" effort unless an explicit effort overrides it).
 */
export function buildUnifiedDeltaReviewSubtask(input: Omit<DeltaReviewInput, "review_mode" | "confirmation">): PlanSubtaskInput {
  return buildDeltaReviewSubtasks({ ...input, review_mode: "unified" })[0];
}
