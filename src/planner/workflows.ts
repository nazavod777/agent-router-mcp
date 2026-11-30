import { getRoleDefinition, resolveRoleId } from "../roles/registry.js";
import type { SubtaskRequirements } from "../types.js";
import type { ArtifactInputEdge, PlanSubtaskInput, TournamentDiversity } from "./preview.js";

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
}

export interface WorkflowExpansion {
  subtasks: PlanSubtaskInput[];
  /** Set when the template is a design consultation, so the planner applies its vendor-diversity checks. */
  inferredIntent?: "design_consult";
  /** IDs of the nodes the template generated, in order; appended extra subtasks are not listed. */
  generatedIds: string[];
  /** Set for a `workflow.deliverables` plan. */
  deliverables?: { layout: WorkflowLayout; ids: string[] };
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
  /** Whether any deliverable listed in `deliverables` carries its own acceptance criteria. */
  hasDeliverableAcceptance?: boolean;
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
  validateVisualReview(workflow);
  validateExplorerRoles(workflow);
  validateDeliverables(workflow);
}

function invalidField(message: string, field: string, details: Record<string, unknown> = {}): WorkflowSpecError {
  return new WorkflowSpecError(message, { field, ...details }, "INVALID_INPUT");
}

function validateVisualReview(workflow: WorkflowSpec): void {
  if (workflow.visual_review === undefined) return;
  if (typeof workflow.visual_review !== "boolean") throw invalidField("workflow.visual_review must be true or false.", "workflow.visual_review");
  if (!VISUAL_REVIEW_KINDS.has(workflow.kind)) {
    throw invalidField(`workflow.visual_review applies only to two_stage_review and spec_driven, which have an author worktree to inspect; ` +
      `a ${workflow.kind} workflow has none. Remove it.`, "workflow.visual_review", { kind: workflow.kind });
  }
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

/**
 * The acceptance block for `criteria`. With `deliverableCriteriaAbove`, the deliverable sections in the same prompt
 * already list each deliverable's own criteria, so the block names only these and points at those.
 */
function acceptanceBlock(criteria: readonly string[] | undefined, deliverableCriteriaAbove = false): string {
  const listed = (criteria ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (listed.length === 0) return deliverableCriteriaAbove ? DELIVERABLE_ACCEPTANCE_ONLY_NOTE : NO_ACCEPTANCE_NOTE;
  return ["Acceptance criteria:", ...listed.map((entry) => `- ${entry}`), ...(deliverableCriteriaAbove ? [DELIVERABLE_ACCEPTANCE_NOTE] : [])]
    .join("\n");
}

/** A stage's acceptance block: the shared criteria only when the stage brief already carries the deliverables' own. */
function stageAcceptanceBlock(workflow: TemplateSpec): string {
  const brief = workflow.stageBrief;
  return brief?.acceptance !== undefined
    ? acceptanceBlock(brief.acceptance, brief.hasDeliverableAcceptance === true)
    : acceptanceBlock(workflow.acceptance);
}

/**
 * Joins the stage instruction, the task, the acceptance criteria and the closing instruction into one stored prompt that
 * stays within the stored-prompt byte cap by clipping only the shared request.
 */
function stagePrompt(context: StageContext, workflow: TemplateSpec, opening: string, closing: string): string {
  const acceptance = stageAcceptanceBlock(workflow);
  return fitStagePrompt(context.request, (excerpt) => [opening, renderContext(context, excerpt), acceptance, closing].join("\n\n"),
    requestCutNote(workflow));
}

/** Pre-stored prompts for the generated review stages, so a batch launch or auto_advance never skips them. */
function reviewPrompts(workflow: TemplateSpec): { specReview?: string; codeReview?: string } {
  const context = taskContext(workflow);
  if (context === undefined) return {};
  return {
    specReview: stagePrompt(context, workflow,
      "Review whether the change made for this task does what the task and its acceptance criteria require.",
      "The author's diff is in <upstream_artifacts>; your working directory is the author's worktree, so read the changed " +
        "files there. Check each acceptance criterion one by one and flag anything required that is missing, wrong, or " +
        "outside the task. Do not edit files. Approve only when every criterion is met; otherwise request changes and " +
        "name each unmet criterion with file and line evidence."),
    codeReview: stagePrompt(context, workflow,
      "Review the code quality of the change made for this task.",
      "<upstream_artifacts> holds the author's diff and the spec compliance review's verdict; your working directory is the " +
        "author's worktree. Look for correctness bugs, unhandled errors and edge cases, missing or weak tests, and code " +
        "that does not fit the surrounding style; do not repeat spec compliance findings unless they hide a defect. Do not " +
        "edit files. Give every finding a file, line and severity."),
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
    depends_on: ["spec_review"], cwd_from: authorId, inputs: [diffOf(authorId)], output: "verdict",
    ...forward(workflow, { acceptance: true }),
    ...(context === undefined ? {} : {
      prompt: stagePrompt(context, workflow,
        "Review the user interface produced for this task: layout, visual polish, interaction and accessibility.",
        "The author's diff is in <upstream_artifacts>; your working directory is the author's worktree, so inspect the changed UI " +
          "files there (render them in a browser when one is available). Check layout at narrow and wide widths, spacing, " +
          "typography, color contrast, keyboard focus and accessible names. Do not edit files. Approve only when the UI meets the " +
          "task and its acceptance criteria; otherwise request changes and name each problem with file and line evidence."),
    }),
  };
}

/** spec_review -> code_review pair (plus ui_review when requested) that inspects the author's worktree. */
function reviewStages(workflow: TemplateSpec, authorId: string): PlanSubtaskInput[] {
  const prompts = reviewPrompts(workflow);
  const stages: PlanSubtaskInput[] = [
    {
      id: "spec_review", title: titled(workflow, "Spec compliance review"), task_type: "spec_review", mode: "readonly",
      depends_on: [authorId], cwd_from: authorId, inputs: [diffOf(authorId)], output: "verdict",
      ...forward(workflow, { acceptance: true }), ...(prompts.specReview ? { prompt: prompts.specReview } : {}),
    },
    {
      id: "code_review", title: titled(workflow, "Code quality review"), task_type: "review", mode: "readonly",
      depends_on: ["spec_review"], cwd_from: authorId, inputs: [diffOf(authorId), structuredOf("spec_review")], output: "verdict",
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
      "The specification is in <upstream_artifacts>. Check that it covers every acceptance criterion, names the files and " +
        "interfaces to change, handles failure and edge cases, and includes a test plan. Do not edit files. Approve when " +
        "it is ready to implement; otherwise request changes and list each gap."),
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
    "The research result is in <upstream_artifacts>. Check every factual claim against primary sources or the material it " +
      "cites; look for contradictions, unsupported assumptions and traps such as outdated data, wrong units, or model and " +
      "version mismatches; and check each acceptance criterion one by one. Do not edit files. Approve only when the result " +
      "is correct and meets every criterion; otherwise request changes and list each problem with its evidence.");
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

/** One deliverable in full: heading, its own request, scope and acceptance criteria. */
function deliverableSection(entry: WorkflowDeliverable): string {
  return nonBlank([
    `## Deliverable ${entry.id}: ${entry.title.trim()}`,
    entry.prompt,
    entry.scope && entry.scope.length > 0 ? `Scope: ${entry.scope.join(", ")}` : undefined,
    entry.acceptance && entry.acceptance.length > 0 ? ["Acceptance:", ...entry.acceptance.map((criterion) => `- ${criterion}`)].join("\n") : undefined,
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
  entryTruncated = false,
): PlanSubtaskInput {
  const deliverables = workflow.deliverables!;
  const context = taskContext(baseSpec(workflow));
  const hasDeliverableAcceptance = deliverables.some((entry) => (entry.acceptance?.length ?? 0) > 0);
  const inputs = coherenceInputs(pipelines, terminals);
  const inputList = [...new Set(inputs.map((edge) => edge.from))].join(", ");
  const prompt = fitStagePrompt(context?.request, (excerpt) => [
    layout === "unified"
      ? "Review the deliverables below together, as one set, after the unified pipeline produced and reviewed them."
      : "Review the deliverables below together, as one set, after each one passed its own pipeline.",
    ...(context === undefined ? [] : nonBlank([renderContext(context, excerpt)])),
    ["Deliverables:", ...deliverables.map((entry) => `- ${entry.id}: ${entry.title.trim()}`)].join("\n"),
    ...deliverables.map(deliverableSection),
    acceptanceBlock(workflow.acceptance, hasDeliverableAcceptance),
    (layout === "unified"
      ? `<upstream_artifacts> holds the outputs and final verdicts of the unified pipeline (${inputList}). Check every listed deliverable and `
      : `<upstream_artifacts> holds the outputs and final verdicts of each deliverable's pipeline (${inputList}). Synthesize them and `) +
      "check that the deliverables are consistent with each other: shared assumptions, names, values and settings agree, nothing " +
      "in one contradicts another, and together they integrate into one coherent result that meets the shared acceptance " +
      "criteria. Do not edit files. Approve only when the set is coherent; otherwise request changes and name each " +
      "inconsistency with the deliverable IDs involved.",
  ].join("\n\n"), entryTruncated ? REQUEST_CUT_TO_LIMIT_NOTE : REQUEST_CUT_NOTE);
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

/** One pipeline whose title, request, scope and acceptance criteria enumerate every deliverable. */
function unifiedSpec(workflow: WorkflowSpec): TemplateSpec {
  const deliverables = workflow.deliverables!;
  const ids = deliverables.map((entry) => entry.id).join(", ");
  const parent = workflow.title?.trim();
  const section = [
    `Produce all ${deliverables.length} deliverables below as one cohesive result and keep them consistent with each other.`,
    ...deliverables.map(deliverableSection),
  ].join("\n\n");
  // A deliverable without its own scope inherits the workflow scope; with neither, the work is not confined at all.
  const unscoped = workflow.scope === undefined && deliverables.some((entry) => entry.scope === undefined);
  const scope = unscoped ? undefined : [...new Set([...(workflow.scope ?? []), ...deliverables.flatMap((entry) => entry.scope ?? [])])];
  const acceptance = [
    ...(workflow.acceptance ?? []),
    ...deliverables.flatMap((entry) => (entry.acceptance ?? []).map((criterion) => `[${entry.id}] ${criterion}`)),
  ];
  // Reserve space for the full deliverables section so a large shared prompt never fails the 65,536-byte limit.
  const entry = fitSharedAheadOfDeliverables(workflow.prompt, section);
  return {
    ...baseSpec(workflow),
    title: parent ? `${parent} [${ids}]` : `Deliverables ${ids}`,
    prompt: entry.prompt,
    // `section` already lists each deliverable's own criteria, so stage prompts repeat only the shared ones.
    stageBrief: {
      request: workflow.prompt, deliverables: section, acceptance: workflow.acceptance ?? [],
      hasDeliverableAcceptance: deliverables.some((item) => (item.acceptance?.length ?? 0) > 0), entryTruncated: entry.truncated,
    },
    scope: scope && scope.length > 0 ? scope : undefined,
    acceptance: acceptance.length > 0 ? acceptance : undefined,
  };
}

function unified(workflow: WorkflowSpec): PlanSubtaskInput[] {
  const spec = unifiedSpec(workflow);
  const nodes = TEMPLATES[workflow.kind](spec);
  return wantsCoherence(workflow)
    ? [...nodes, coherenceNode(workflow, [nodes], terminalIds(nodes), "unified", spec.stageBrief?.entryTruncated === true)]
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
  const generated = expandTemplate(workflow);
  const subtasks = [...generated, ...(extraSubtasks ?? [])];
  return {
    subtasks,
    generatedIds: generated.map((node) => node.id),
    ...(workflow.kind === "design_consult" ? { inferredIntent: "design_consult" as const } : {}),
    ...(workflow.deliverables ? {
      deliverables: { layout: workflow.layout ?? "per_deliverable", ids: workflow.deliverables.map((entry) => entry.id) },
    } : {}),
  };
}
