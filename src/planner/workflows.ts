import type { ArtifactInputEdge, PlanSubtaskInput, TournamentDiversity } from "./preview.js";

/**
 * Declarative workflow templates.
 *
 * A template expands into ordinary `PlanSubtaskInput` items (ids, roles, modes, contracts and `depends_on` edges), so the
 * planner validates, routes and orders them exactly like hand-written subtasks and the caller can inspect every node.
 */

export const WORKFLOW_KINDS = ["design_consult", "ultraplan", "two_stage_review", "spec_driven", "tournament"] as const;
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number];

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
}

export interface WorkflowExpansion {
  subtasks: PlanSubtaskInput[];
  /** Set when the template is a design consultation, so the planner applies its vendor-diversity checks. */
  inferredIntent?: "design_consult";
}

/** Raised for a malformed workflow spec; the planner reports it as a `PLAN_REQUIRED` error with the same details. */
export class WorkflowSpecError extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "WorkflowSpecError";
    this.details = details;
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

const EXPLORER_ROLES = [
  { id: "explore_1", task_type: "research", title: "Research explorer" },
  { id: "explore_2", task_type: "architecture", title: "Architecture explorer" },
  { id: "explore_3", task_type: "codebase_qa", title: "Codebase Q&A explorer" },
] as const;

interface Forwarding {
  scope?: boolean;
  acceptance?: boolean;
  prompt?: boolean;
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
}

function designConsult(workflow: WorkflowSpec): PlanSubtaskInput[] {
  const shared = forward(workflow, { scope: true, acceptance: true, prompt: true });
  return [
    { id: "arch_advisor", title: titled(workflow, "Architecture advisor"), task_type: "architecture", mode: "readonly", output: "plan", ...shared },
    {
      id: "second_opinion_advisor", title: titled(workflow, "Second-opinion advisor"), task_type: "second_opinion", mode: "readonly",
      output: "plan", ...shared,
    },
  ];
}

function ultraplan(workflow: WorkflowSpec): PlanSubtaskInput[] {
  const count = Math.min(MAX_EXPLORERS, Math.max(MIN_EXPLORERS, workflow.explorers ?? MIN_EXPLORERS));
  const explorers = EXPLORER_ROLES.slice(0, count).map((role): PlanSubtaskInput => ({
    id: role.id, title: titled(workflow, role.title), task_type: role.task_type, mode: "readonly", output: "plan",
    ...forward(workflow, { scope: true, acceptance: true, prompt: true }),
  }));
  const explorerIds = explorers.map((explorer) => explorer.id);
  return [
    ...explorers,
    {
      id: "critic_synthesis", title: titled(workflow, "Critic synthesis"), task_type: "second_opinion", mode: "readonly",
      depends_on: explorerIds, inputs: explorerIds.map(structuredOf), output: "plan",
      ...forward(workflow, { scope: true, acceptance: true }),
    },
  ];
}

/**
 * The task as later stages see it: the subject and the entry prompt (cut to TASK_EXCERPT_MAX_CHARS so a near-limit entry
 * prompt cannot push a generated prompt past the planner's size limit). Undefined when the caller gave neither, because a
 * stage prompt without the task would be too vague to run unattended.
 */
function taskContext(workflow: WorkflowSpec): string | undefined {
  const subject = workflow.title?.trim();
  const request = workflow.prompt?.trim();
  if (!subject && !request) return undefined;
  const lines = subject ? [`Task: ${subject}`] : [];
  if (request) {
    const characters = Array.from(request);
    const excerpt = characters.length > TASK_EXCERPT_MAX_CHARS
      ? `${characters.slice(0, TASK_EXCERPT_MAX_CHARS).join("")}\n[... cut; the entry subtask's stored prompt has the full request]`
      : request;
    lines.push("Original request:", excerpt);
  }
  return lines.join("\n");
}

function acceptanceBlock(workflow: WorkflowSpec): string {
  const criteria = (workflow.acceptance ?? []).map((entry) => entry.trim()).filter(Boolean);
  return criteria.length > 0
    ? ["Acceptance criteria:", ...criteria.map((entry) => `- ${entry}`)].join("\n")
    : "No explicit acceptance criteria were given; judge against the task itself.";
}

/** Joins the stage instruction, the task, the acceptance criteria and the closing instruction into one stored prompt. */
function stagePrompt(context: string, workflow: WorkflowSpec, opening: string, closing: string): string {
  return [opening, context, acceptanceBlock(workflow), closing].join("\n\n");
}

/** Pre-stored prompts for the generated review stages, so a batch launch or auto_advance never skips them. */
function reviewPrompts(workflow: WorkflowSpec): { specReview?: string; codeReview?: string } {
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

/** spec_review -> code_review pair that inspects the author's worktree. */
function reviewStages(workflow: WorkflowSpec, authorId: string): PlanSubtaskInput[] {
  const prompts = reviewPrompts(workflow);
  return [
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
}

function twoStageReview(workflow: WorkflowSpec): PlanSubtaskInput[] {
  return [
    {
      id: "author", title: titled(workflow, "Author"), task_type: workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE,
      mode: "write", isolation: "worktree", output: "patch_report", ...forward(workflow, { scope: true, acceptance: true, prompt: true }),
    },
    ...reviewStages(workflow, "author"),
  ];
}

/** Pre-stored prompts for the generated critique and implementation stages of spec_driven. */
function specDrivenPrompts(workflow: WorkflowSpec): { critic?: string; implement?: string } {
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

function specDriven(workflow: WorkflowSpec): PlanSubtaskInput[] {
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

function tournament(workflow: WorkflowSpec): PlanSubtaskInput[] {
  return [{
    id: "solve", title: titled(workflow, "Best-of-N solution"), task_type: workflow.author_task_type ?? DEFAULT_AUTHOR_TASK_TYPE,
    mode: "write", isolation: "worktree", output: "patch_report",
    candidates: workflow.candidates ?? DEFAULT_TOURNAMENT_CANDIDATES,
    diversity: workflow.diversity ?? "vendor",
    judge_permutations: workflow.judge_permutations ?? 1,
    ...forward(workflow, { scope: true, acceptance: true, prompt: true }),
  }];
}

const TEMPLATES: Record<WorkflowKind, (workflow: WorkflowSpec) => PlanSubtaskInput[]> = {
  design_consult: designConsult,
  ultraplan,
  two_stage_review: twoStageReview,
  spec_driven: specDriven,
  tournament,
};

/**
 * Expands a workflow template into plain subtasks. `extraSubtasks` are appended after the template's nodes and may
 * depend on them; duplicate IDs, out-of-range counts and unknown references are rejected later by the planner.
 */
export function expandWorkflow(workflow: WorkflowSpec, extraSubtasks?: PlanSubtaskInput[]): WorkflowExpansion {
  validateWorkflow(workflow);
  const subtasks = [...TEMPLATES[workflow.kind](workflow), ...(extraSubtasks ?? [])];
  return workflow.kind === "design_consult" ? { subtasks, inferredIntent: "design_consult" } : { subtasks };
}
