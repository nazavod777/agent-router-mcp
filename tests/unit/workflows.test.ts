import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import { MAX_AUTO_ADVANCE_SUBTASKS, MAX_SUBTASK_PROMPT_BYTES, PlanPreviewError, buildPlanPreview, type PlanSubtaskInput } from "../../src/planner/preview.js";
import {
  TASK_EXCERPT_MAX_CHARS, WORKFLOW_KINDS, WorkflowSpecError, expandWorkflow, isWorkflowKind, type WorkflowSpec,
} from "../../src/planner/workflows.js";
import { inferVendorFamily } from "../../src/roles/registry.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");

function loadConfig(): ConfigSnapshot {
  return new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load();
}

function onlyModels(...enabled: string[]): ConfigSnapshot {
  const config = loadConfig();
  for (const [id, model] of Object.entries(config.models)) model.enabled = enabled.includes(id);
  return config;
}

function planError(run: () => unknown): PlanPreviewError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlanPreviewError);
    return error as PlanPreviewError;
  }
  throw new Error("expected buildPlanPreview to throw");
}

const SHARED = { title: "Add retries", prompt: "Retry failed uploads", scope: ["src/net/**"], acceptance: ["retries 3 times"] } as const;
const spec = (kind: WorkflowSpec["kind"], fields: Partial<WorkflowSpec> = {}): WorkflowSpec =>
  ({ kind, ...SHARED, scope: [...SHARED.scope], acceptance: [...SHARED.acceptance], ...fields });
const shape = (subtasks: PlanSubtaskInput[]) => subtasks.map(({ id, task_type, mode, isolation, depends_on, inputs, cwd_from, output }) =>
  ({ id, task_type, mode, isolation, depends_on, inputs, cwd_from, output }));

describe("workflow kinds", () => {
  it("lists the six templates and recognizes only them", () => {
    expect(WORKFLOW_KINDS).toEqual(["design_consult", "ultraplan", "two_stage_review", "spec_driven", "tournament", "research_review"]);
    for (const kind of WORKFLOW_KINDS) expect(isWorkflowKind(kind)).toBe(true);
    for (const value of ["", "Tournament", "swarm", 3, undefined, null]) expect(isWorkflowKind(value)).toBe(false);
  });
});

describe("expandWorkflow templates", () => {
  it("design_consult: two readonly plan advisors and the design_consult intent", () => {
    const { subtasks, inferredIntent } = expandWorkflow(spec("design_consult"));
    expect(inferredIntent).toBe("design_consult");
    expect(shape(subtasks)).toEqual([
      { id: "arch_advisor", task_type: "architecture", mode: "readonly", output: "plan" },
      { id: "second_opinion_advisor", task_type: "second_opinion", mode: "readonly", output: "plan" },
    ].map((entry) => ({ isolation: undefined, depends_on: undefined, inputs: undefined, cwd_from: undefined, ...entry })));
    expect(subtasks.map((subtask) => subtask.title)).toEqual(["Architecture advisor: Add retries", "Second-opinion advisor: Add retries"]);
    for (const subtask of subtasks) {
      expect(subtask).toMatchObject({ scope: ["src/net/**"], acceptance: ["retries 3 times"], prompt: "Retry failed uploads" });
    }
  });

  it.each([
    [undefined, ["explore_1", "explore_2"]],
    [1, ["explore_1", "explore_2"]],
    [3, ["explore_1", "explore_2", "explore_3"]],
    [7, ["explore_1", "explore_2", "explore_3"]],
  ])("ultraplan with explorers=%s: clamped explorers feed one critic synthesis", (explorers, ids) => {
    const { subtasks, inferredIntent } = expandWorkflow(spec("ultraplan", explorers === undefined ? {} : { explorers }));
    expect(inferredIntent).toBeUndefined();
    expect(subtasks.map((subtask) => [subtask.id, subtask.task_type, subtask.mode, subtask.output])).toEqual([
      ...ids.map((id, index) => [id, ["research", "architecture", "codebase_qa"][index], "readonly", "plan"]),
      ["critic_synthesis", "second_opinion", "readonly", "plan"],
    ]);
    const critic = subtasks.at(-1)!;
    expect(critic).toMatchObject({ depends_on: ids, inputs: ids.map((from) => ({ from, part: "structured" })) });
    expect(critic).not.toHaveProperty("prompt");
    expect(subtasks[0]).toMatchObject({ title: "Research explorer: Add retries", prompt: "Retry failed uploads" });
  });

  it("two_stage_review: a worktree author, then a spec review, then a code review of the author's checkout", () => {
    const { subtasks } = expandWorkflow(spec("two_stage_review", { author_task_type: "debugging" }));
    expect(shape(subtasks)).toEqual([
      { id: "author", task_type: "debugging", mode: "write", isolation: "worktree", depends_on: undefined, inputs: undefined,
        cwd_from: undefined, output: "patch_report" },
      { id: "spec_review", task_type: "spec_review", mode: "readonly", isolation: undefined, depends_on: ["author"],
        inputs: [{ from: "author", part: "diff" }], cwd_from: "author", output: "verdict" },
      { id: "code_review", task_type: "review", mode: "readonly", isolation: undefined, depends_on: ["spec_review"],
        inputs: [{ from: "author", part: "diff" }, { from: "spec_review", part: "structured" }], cwd_from: "author", output: "verdict" },
    ]);
    expect(subtasks[0]).toMatchObject({ scope: ["src/net/**"], acceptance: ["retries 3 times"], prompt: "Retry failed uploads" });
    expect(subtasks[1]).toMatchObject({ acceptance: ["retries 3 times"] });
    expect(subtasks[1]).not.toHaveProperty("scope");
    expect(expandWorkflow({ kind: "two_stage_review" }).subtasks[0]).toMatchObject({ task_type: "implementation", title: "Author" });
  });

  it("spec_driven: spec, critique, implementation and the two-stage review in sequence", () => {
    const { subtasks } = expandWorkflow(spec("spec_driven"));
    expect(shape(subtasks)).toEqual([
      { id: "spec", task_type: "architecture", mode: "readonly", isolation: undefined, depends_on: undefined, inputs: undefined,
        cwd_from: undefined, output: "plan" },
      { id: "spec_critic", task_type: "second_opinion", mode: "readonly", isolation: undefined, depends_on: ["spec"],
        inputs: [{ from: "spec", part: "structured" }], cwd_from: undefined, output: "verdict" },
      { id: "implement", task_type: "implementation", mode: "write", isolation: "worktree", depends_on: ["spec_critic"],
        inputs: [{ from: "spec", part: "structured" }], cwd_from: undefined, output: "patch_report" },
      { id: "spec_review", task_type: "spec_review", mode: "readonly", isolation: undefined, depends_on: ["implement"],
        inputs: [{ from: "implement", part: "diff" }], cwd_from: "implement", output: "verdict" },
      { id: "code_review", task_type: "review", mode: "readonly", isolation: undefined, depends_on: ["spec_review"],
        inputs: [{ from: "implement", part: "diff" }, { from: "spec_review", part: "structured" }], cwd_from: "implement", output: "verdict" },
    ]);
    expect(subtasks.find((subtask) => subtask.id === "implement")).toMatchObject({ scope: ["src/net/**"], acceptance: ["retries 3 times"] });
    // The entry prompt stays on the spec writer only; implement gets its own generated stage prompt instead.
    expect(subtasks.find((subtask) => subtask.id === "implement")?.prompt).not.toBe("Retry failed uploads");
  });

  const stagePrompt = (subtasks: PlanSubtaskInput[], id: string): string => {
    const prompt = subtasks.find((subtask) => subtask.id === id)?.prompt;
    expect(prompt, `${id} has a stored prompt`).toEqual(expect.any(String));
    return prompt!;
  };

  it.each([
    ["two_stage_review", "spec_review", /^Review whether the change made for this task does what the task and its acceptance criteria require\./,
      /The author's diff is in <upstream_artifacts>; your working directory is the author's worktree/],
    ["two_stage_review", "code_review", /^Review the code quality of the change made for this task\./,
      /<upstream_artifacts> holds the author's diff and the spec compliance review's verdict/],
    ["spec_driven", "spec_critic", /^Critique the specification written for this task before anyone implements it\./,
      /The specification is in <upstream_artifacts>\. Check that it covers every acceptance criterion/],
    ["spec_driven", "implement", /^Implement the specification written for this task\./,
      /The specification is in <upstream_artifacts>; follow it\. Change only files inside the declared scope \(src\/net\/\*\*\)\./],
    ["spec_driven", "spec_review", /^Review whether the change made/, /The author's diff is in <upstream_artifacts>/],
    ["spec_driven", "code_review", /^Review the code quality/, /holds the author's diff and the spec compliance review's verdict/],
  ] as const)("%s: the generated %s stage stores a task-specific prompt", (kind, id, opening, artifacts) => {
    const prompt = stagePrompt(expandWorkflow(spec(kind)).subtasks, id);
    expect(prompt).toMatch(opening);
    expect(prompt).toMatch(artifacts);
    expect(prompt).toContain("Task: Add retries\nOriginal request:\nRetry failed uploads");
    expect(prompt).toContain("Acceptance criteria:\n- retries 3 times");
  });

  it("keeps the caller's entry prompt untouched and generates stage prompts from the subject alone", () => {
    const twoStage = expandWorkflow(spec("two_stage_review")).subtasks;
    expect(twoStage[0].prompt).toBe("Retry failed uploads");
    const specDriven = expandWorkflow(spec("spec_driven")).subtasks;
    expect(specDriven[0].prompt).toBe("Retry failed uploads");

    const subjectOnly = expandWorkflow({ kind: "spec_driven", title: "Add retries" }).subtasks;
    expect(subjectOnly[0]).not.toHaveProperty("prompt");
    for (const id of ["spec_critic", "implement", "spec_review", "code_review"]) {
      const prompt = stagePrompt(subjectOnly, id);
      expect(prompt).toContain("Task: Add retries");
      expect(prompt).not.toContain("Original request");
      expect(prompt).toContain("No explicit acceptance criteria were given; judge against the task itself.");
      expect(prompt).toContain("<upstream_artifacts>");
    }
    expect(stagePrompt(subjectOnly, "implement")).not.toContain("declared scope");
    const promptOnly = expandWorkflow({ kind: "two_stage_review", prompt: "Retry failed uploads" }).subtasks;
    expect(stagePrompt(promptOnly, "spec_review")).toMatch(/\n\nOriginal request:\nRetry failed uploads\n\n/);
  });

  it("generates no stage prompt without a subject or entry prompt, and none for the other templates", () => {
    for (const kind of ["two_stage_review", "spec_driven"] as const) {
      for (const workflow of [{ kind }, { kind, title: "  ", prompt: " ", acceptance: ["retries 3 times"] }]) {
        for (const subtask of expandWorkflow(workflow).subtasks) expect(subtask.prompt?.trim() || undefined).toBeUndefined();
      }
    }
    expect(expandWorkflow(spec("ultraplan")).subtasks.at(-1)).not.toHaveProperty("prompt");
  });

  it("repeats only a bounded excerpt of a long entry prompt so a stage prompt stays under the stored-prompt limit", () => {
    const longRequest = "é".repeat(MAX_SUBTASK_PROMPT_BYTES / 2 - 100);
    const subtasks = expandWorkflow(spec("two_stage_review", { prompt: longRequest })).subtasks;
    expect(subtasks[0].prompt).toBe(longRequest);
    const review = stagePrompt(subtasks, "spec_review");
    expect(review).toContain(`${"é".repeat(TASK_EXCERPT_MAX_CHARS)}\n[... cut; the entry subtask's stored prompt has the full request]`);
    expect(review).not.toContain("é".repeat(TASK_EXCERPT_MAX_CHARS + 1));
    expect(Buffer.byteLength(review, "utf8")).toBeLessThan(MAX_SUBTASK_PROMPT_BYTES);
    expect(buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { prompt: longRequest }) }).items).toHaveLength(3);
  });

  it("tournament: one Best-of-N subtask with defaults and forwarded fields", () => {
    expect(expandWorkflow(spec("tournament")).subtasks).toEqual([{
      id: "solve", title: "Best-of-N solution: Add retries", task_type: "implementation", mode: "write", isolation: "worktree",
      output: "patch_report", candidates: 2, diversity: "vendor", judge_permutations: 1,
      scope: ["src/net/**"], acceptance: ["retries 3 times"], prompt: "Retry failed uploads",
    }]);
    expect(expandWorkflow({ kind: "tournament", candidates: 4, diversity: "model", judge_permutations: 2, author_task_type: "frontend" })
      .subtasks[0]).toMatchObject({ task_type: "frontend", candidates: 4, diversity: "model", judge_permutations: 2 });
  });

  it("omits shared fields the caller did not supply and never aliases the caller's arrays", () => {
    const [author] = expandWorkflow({ kind: "two_stage_review" }).subtasks;
    for (const field of ["scope", "acceptance", "prompt"]) expect(author).not.toHaveProperty(field);
    const workflow = spec("two_stage_review");
    const expanded = expandWorkflow(workflow).subtasks[0];
    expanded.scope!.push("mutated");
    expect(workflow.scope).toEqual(["src/net/**"]);
  });

  it("appends extra subtasks after the template", () => {
    const extra = { id: "docs", title: "Docs", task_type: "writing", depends_on: ["code_review"] };
    expect(expandWorkflow({ kind: "two_stage_review" }, [extra]).subtasks.map((subtask) => subtask.id))
      .toEqual(["author", "spec_review", "code_review", "docs"]);
  });

  it.each([
    [{ kind: "swarm" }, /workflow\.kind must be one of design_consult, ultraplan/],
    [{ kind: "ultraplan", explorers: 2.5 }, /workflow\.explorers must be an integer/],
    [{ kind: "tournament", candidates: 1 }, /workflow\.candidates must be an integer of at least 2/],
    [{ kind: "tournament", candidates: 2.5 }, /workflow\.candidates must be an integer/],
    [{ kind: "two_stage_review", author_task_type: " " }, /workflow\.author_task_type must be a non-empty role name/],
    [{ kind: "spec_driven", scope: "src" }, /workflow\.scope must be a list of strings/],
    [{ kind: "spec_driven", title: 5 }, /workflow\.title must be a string/],
  ])("rejects the malformed spec %j", (workflow, message) => {
    expect(() => expandWorkflow(workflow as unknown as WorkflowSpec)).toThrow(WorkflowSpecError);
    expect(() => expandWorkflow(workflow as unknown as WorkflowSpec)).toThrow(message);
    const error = planError(() => buildPlanPreview({ config: loadConfig(), workflow: workflow as unknown as WorkflowSpec }));
    expect(error.structured.code).toBe("PLAN_REQUIRED");
    expect(error.message).toMatch(message);
  });
});

describe("buildPlanPreview with workflows", () => {
  const config = loadConfig();
  const vendorOf = (used: ConfigSnapshot, model: string): string => {
    const card = used.models[model];
    const harness = used.harnesses[card.harness];
    return inferVendorFamily(card, harness.driver, harness.default_upstream_provider);
  };

  it("design_consult routes two advisors from different vendors and records the inferred intent", () => {
    const plan = buildPlanPreview({ config, workflow: spec("design_consult") });
    expect(plan).toMatchObject({ workflow_kind: "design_consult", intent: "design_consult", waves: [["arch_advisor", "second_opinion_advisor"]] });
    expect(vendorOf(config, plan.items[0].model)).not.toBe(vendorOf(config, plan.items[1].model));
    expect(plan.warnings.join("\n")).not.toContain("design consultation");
    expect(plan.items[0]).toMatchObject({ output: "plan", prompt: "Retry failed uploads", scope: ["src/net/**"] });
    // An explicit intent always wins over the template's.
    expect(buildPlanPreview({ config, workflow: { kind: "design_consult" }, intent: "general" }).intent).toBe("general");
  });

  it("design_consult with one vendor warns that the advisors are not independent instead of failing", () => {
    const plan = buildPlanPreview({ config: onlyModels("claude-opus-5-5", "claude-sonnet-5-5"), workflow: { kind: "design_consult" } });
    expect(plan.launchable).toBe(true);
    for (const item of plan.items) {
      expect(item.warnings).toContainEqual(expect.stringMatching(/all advisors resolve to one vendor \(anthropic\)/));
    }
  });

  it("ultraplan runs the explorers in parallel and the synthesis after them", () => {
    const plan = buildPlanPreview({ config, workflow: { kind: "ultraplan", explorers: 3 } });
    expect(plan.workflow_kind).toBe("ultraplan");
    expect(plan.waves).toEqual([["explore_1", "explore_2", "explore_3"], ["critic_synthesis"]]);
    expect(plan.items.at(-1)).toMatchObject({ depends_on: ["explore_1", "explore_2", "explore_3"], wave: 2 });
    expect(plan.parallel_write_detected).toBe(false);
    expect(plan.markdown_table.split("\n")[0]).toContain("| Wave |");
  });

  it("two_stage_review reviews the author's worktree with vendors other than the author's", () => {
    const plan = buildPlanPreview({ config, workflow: spec("two_stage_review") });
    expect(plan.waves).toEqual([["author"], ["spec_review"], ["code_review"]]);
    expect(plan.parallel_write_detected).toBe(false);
    const [author, specReview, codeReview] = plan.items;
    expect(author).toMatchObject({ mode: "write", isolation: "worktree", isolation_source: "user", output: "patch_report", scope: ["src/net/**"] });
    expect(specReview).toMatchObject({ cwd_from: "author", depends_on: ["author"], output: "verdict", acceptance: ["retries 3 times"] });
    expect(codeReview).toMatchObject({ cwd_from: "author", depends_on: ["spec_review", "author"], wave: 3 });
    for (const review of [specReview, codeReview]) {
      expect(vendorOf(config, review.model)).not.toBe(vendorOf(config, author.model));
      expect(review.warnings.join("\n")).not.toContain("self-review");
    }
  });

  it("two_stage_review with a single vendor flags self-review but still plans every stage", () => {
    const plan = buildPlanPreview({ config: onlyModels("claude-opus-5-5", "claude-sonnet-5-5"), workflow: { kind: "two_stage_review" } });
    expect(plan.launchable).toBe(true);
    expect(plan.items).toHaveLength(3);
    for (const review of plan.items.slice(1)) expect(review.warnings).toContainEqual(expect.stringMatching(/^self-review — same vendor \(anthropic\)/));
  });

  it("spec_driven produces five sequential waves with the critic before the implementation", () => {
    const plan = buildPlanPreview({ config, workflow: spec("spec_driven") });
    expect(plan.waves).toEqual([["spec"], ["spec_critic"], ["implement"], ["spec_review"], ["code_review"]]);
    expect(plan.items.find((item) => item.id === "implement")).toMatchObject({
      depends_on: ["spec_critic", "spec"], inputs: [{ from: "spec", part: "structured" }], mode: "write", isolation: "worktree",
    });
    expect(plan.items.map((item) => item.output)).toEqual(["plan", "verdict", "patch_report", "verdict", "verdict"]);
  });

  it.each(["two_stage_review", "spec_driven"] as const)(
    "%s with auto_advance stores a prompt on every stage, so no generated node is skipped as prompt-less", (kind) => {
      const plan = buildPlanPreview({ config, auto_advance: true, workflow: spec(kind) });
      expect(plan.auto_advance).toBe(true);
      for (const item of plan.items) expect(item.prompt?.trim(), `${item.id} prompt`).toBeTruthy();
      expect(plan.items[0].prompt).toBe("Retry failed uploads");
    });

  it("tournament expands into vendor-diverse candidates and a judge from yet another vendor", () => {
    const plan = buildPlanPreview({ config, workflow: { kind: "tournament", candidates: 3, judge_permutations: 2 } });
    expect(plan.workflow_kind).toBe("tournament");
    expect(plan.waves).toEqual([["solve@1", "solve@2", "solve@3"], ["solve.judge", "solve.judge#2"]]);
    expect(plan.tournament_groups?.solve).toEqual({
      candidates: ["solve@1", "solve@2", "solve@3"], judge_ids: ["solve.judge", "solve.judge#2"], diversity: "vendor", cost_multiplier: 3,
    });
    const candidateVendors = plan.items.slice(0, 3).map((item) => vendorOf(config, item.model));
    expect(new Set(candidateVendors).size).toBe(3);
    for (const judge of plan.items.slice(3)) expect(candidateVendors).not.toContain(vendorOf(config, judge.model));
  });

  it("tournament with a single vendor degrades to distinct models, then to one model, with warnings", () => {
    const twoModels = buildPlanPreview({ config: onlyModels("claude-sonnet-5-5", "claude-opus-5-5"), workflow: { kind: "tournament" } });
    expect(twoModels.items[1].warnings).toContainEqual(expect.stringMatching(/^tournament diversity — candidate solve@2 is not from a distinct vendor/));
    expect(twoModels.items[0].model).not.toBe(twoModels.items[1].model);
    const oneModel = buildPlanPreview({ config: onlyModels("claude-opus-5-5"), workflow: { kind: "tournament" } });
    expect(oneModel.items[1].warnings).toContainEqual(expect.stringMatching(/^tournament diversity — candidate solve@2 reuses model claude-opus-5-5/));
    expect(oneModel.launchable).toBe(true);
  });

  it("tournament on one below-floor model still plans the candidates, but refuses its judge plan-locally", () => {
    const plan = buildPlanPreview({ config: onlyModels("claude-sonnet-5-5"), workflow: { kind: "tournament" } });
    expect(plan.items[1].warnings).toContainEqual(expect.stringMatching(/^tournament diversity — candidate solve@2 reuses model claude-sonnet-5-5/));
    // A judge is a verdict role: with floors enforced a standard-tier model cannot take it, and nothing hides the reason.
    const judge = plan.items[2];
    expect(judge).toMatchObject({ id: "solve.judge", blocked_reason: "CAPABILITY_MISMATCH", selection_source: "pool" });
    expect(judge.missing_capabilities?.some((entry) => entry.startsWith("role_floor:"))).toBe(true);
    // Without probe data the delegation state is "unknown"; the point is that it is never reported as exhausted.
    expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "unknown" });
  });

  it("appends extra subtasks that may depend on template nodes and rejects ids that clash with them", () => {
    const plan = buildPlanPreview({ config, workflow: { kind: "two_stage_review" },
      subtasks: [{ id: "docs", title: "Update docs", task_type: "writing", depends_on: ["code_review"] }] });
    expect(plan.waves.at(-1)).toEqual(["docs"]);
    expect(plan.items.at(-1)).toMatchObject({ id: "docs", wave: 4, depends_on: ["code_review"] });
    const clash = planError(() => buildPlanPreview({ config, workflow: { kind: "two_stage_review" },
      subtasks: [{ id: "author", title: "Again", task_type: "review" }] }));
    expect(clash.message).toBe('Duplicate subtask id "author".');
  });

  it("still requires subtasks when no workflow is given", () => {
    const error = planError(() => buildPlanPreview({ config }));
    expect(error.message).toMatch(/at least one subtask/);
  });

  it(`rejects auto_advance when a workflow plus extras expands past ${MAX_AUTO_ADVANCE_SUBTASKS} subtasks`, () => {
    const extras = (count: number): PlanSubtaskInput[] =>
      Array.from({ length: count }, (_unused, index) => ({ id: `extra_${index}`, title: "Extra", task_type: "review" }));
    // spec_driven has 5 nodes: 5 + 11 = 16 is allowed, 5 + 12 = 17 is not.
    expect(buildPlanPreview({ config, auto_advance: true, workflow: { kind: "spec_driven" }, subtasks: extras(11) }))
      .toMatchObject({ auto_advance: true, workflow_kind: "spec_driven" });
    const error = planError(() => buildPlanPreview({ config, auto_advance: true, workflow: { kind: "spec_driven" }, subtasks: extras(12) }));
    expect(error.structured).toMatchObject({ code: "PLAN_REQUIRED", details: { subtask_count: 17, max_subtasks: MAX_AUTO_ADVANCE_SUBTASKS } });
    // A 4-candidate tournament with two judges counts as 6 subtasks.
    expect(buildPlanPreview({ config, auto_advance: true, workflow: { kind: "tournament", candidates: 4, judge_permutations: 2 },
      subtasks: extras(10) }).items).toHaveLength(16);
    expect(() => buildPlanPreview({ config, auto_advance: true, workflow: { kind: "tournament", candidates: 4, judge_permutations: 2 },
      subtasks: extras(11) })).toThrow(/this plan has 17/);
  });

  it("rejects a tournament workflow above the candidate limit through the planner's own validation", () => {
    const error = planError(() => buildPlanPreview({ config, workflow: { kind: "tournament", candidates: 5 } }));
    expect(error.message).toMatch(/candidates must be an integer from 1 to 4/);
  });
});

describe("tournament candidate_routes", () => {
  const config = loadConfig();
  const sol = { model: "gpt-6.2-sol" };
  const astra = { model: "gpt-6.2-astra" };
  const opus = { model: "claude-opus-5-5", effort: "high" };
  const candidates = (...routes: Array<{ model: string; effort?: string }>) =>
    ({ kind: "tournament", candidates: routes.length, candidate_routes: routes }) satisfies WorkflowSpec;
  const solve = (extra: Partial<PlanSubtaskInput>): PlanSubtaskInput =>
    ({ id: "solve", title: "Solve", task_type: "implementation", mode: "write", isolation: "worktree", ...extra });

  it("runs candidate i on route i, each recorded as a route selection, and leaves the judge to the pool", () => {
    const plan = buildPlanPreview({ config, workflow: candidates(sol, opus) });
    const rows = Object.fromEntries(plan.items.map((entry) => [entry.id, entry]));
    expect(rows["solve@1"]).toMatchObject({ harness: "codex", model: "gpt-6.2-sol", selection_source: "route" });
    expect(rows["solve@2"]).toMatchObject({ harness: "claude", model: "claude-opus-5-5", effort: "high", selection_source: "route" });
    expect(rows["solve.judge"].selection_source).toBe("pool");
    expect(plan.launchable).toBe(true);
    // The same routes work on a plain tournament subtask, not only through the workflow template.
    const direct = buildPlanPreview({ config, subtasks: [solve({ candidates: 2, candidate_routes: [sol, opus] })] });
    expect(direct.items.map((entry) => [entry.id, entry.model])).toEqual(plan.items.map((entry) => [entry.id, entry.model]));
  });

  it("validates the diversity the routes must honour: vendor by default, model on request, none for same", () => {
    const sameVendor = [sol, astra];
    const vendorError = planError(() => buildPlanPreview({ config, subtasks: [solve({ candidates: 2, candidate_routes: sameVendor })] }));
    expect(vendorError.structured.code).toBe("INVALID_INPUT");
    expect(vendorError.message).toMatch(/repeat the vendor "openai" but diversity is "vendor"/);
    expect(vendorError.structured.details).toMatchObject({ subtask_id: "solve", field: "candidate_routes", diversity: "vendor", repeated: "openai" });
    for (const diversity of ["model", "same"] as const) {
      const plan = buildPlanPreview({ config, subtasks: [solve({ candidates: 2, diversity, candidate_routes: sameVendor })] });
      expect(plan.items.filter((entry) => entry.id.startsWith("solve@")).map((entry) => entry.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra"]);
    }
    const sameModel = planError(() => buildPlanPreview({ config, subtasks: [solve({ candidates: 2, diversity: "model", candidate_routes: [sol, sol] })] }));
    expect(sameModel.message).toMatch(/repeat the model "gpt-6\.2-sol" but diversity is "model"/);
    expect(buildPlanPreview({ config, subtasks: [solve({ candidates: 2, diversity: "same", candidate_routes: [sol, sol] })] }).launchable).toBe(true);
  });

  it("needs exactly one route per candidate and refuses them outside a tournament", () => {
    const length = planError(() => buildPlanPreview({ config, subtasks: [solve({ candidates: 2, candidate_routes: [sol] })] }));
    expect(length.structured.code).toBe("INVALID_INPUT");
    expect(length.structured.details).toMatchObject({ field: "candidate_routes", candidate_routes_length: 1, candidates: 2 });
    expect(planError(() => buildPlanPreview({ config, subtasks: [solve({ candidate_routes: [sol, opus] })] })).message).toMatch(/require a tournament/);
    expect(planError(() => buildPlanPreview({ config, subtasks: [solve({ candidates: 2, candidate_routes: "gpt-6.2-sol" as never })] })).message)
      .toMatch(/must be a list/);
    const notTournament = planError(() => buildPlanPreview({ config, workflow: { ...spec("two_stage_review"), candidate_routes: [sol, opus] } }));
    expect(notTournament.structured.code).toBe("INVALID_INPUT");
    expect(notTournament.structured.details).toMatchObject({ field: "workflow.candidate_routes", kind: "two_stage_review" });
    expect(planError(() => buildPlanPreview({ config, workflow: { kind: "tournament", candidates: 3, candidate_routes: [sol, opus] } })).message)
      .toMatch(/length \(2\) must match the candidate count \(3\)/);
  });

  it("refuses an unknown candidate model and a route that competes with the subtask's own model", () => {
    const unknown = planError(() => buildPlanPreview({ config, subtasks: [solve({ candidates: 2, candidate_routes: [sol, { model: "no-such-model-9" }] })] }));
    expect(unknown.structured.code).toBe("MODEL_UNSUPPORTED");
    expect(unknown.structured.details).toMatchObject({ subtask_id: "solve", field: "candidate_routes", candidate_index: 2 });
    for (const named of [{ model: "gpt-6.2-sol" }, { harness: "codex" }, { override: { model: "gpt-6.2-sol" } }] satisfies Array<Partial<PlanSubtaskInput>>) {
      expect(planError(() => buildPlanPreview({ config, subtasks: [solve({ candidates: 2, candidate_routes: [sol, opus], ...named })] })).message)
        .toMatch(/cannot be combined with a harness or model/);
    }
  });
});
