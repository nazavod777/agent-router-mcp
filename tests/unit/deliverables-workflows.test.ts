import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import {
  MAX_AUTO_ADVANCE_SUBTASKS, PlanPreviewError, buildPlanPreview, type BuildPlanPreviewInput, type PlanPreviewResult, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import { expandWorkflow, type WorkflowDeliverable, type WorkflowSpec } from "../../src/planner/workflows.js";
import type { RuntimeDegradation } from "../../src/runtime/runner.js";
import { inferVendorFamily, resolveRoleId } from "../../src/roles/registry.js";
import { buildPersistedPlanRecord } from "../../src/runtime/plan-ledger.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");

function loadConfig(): ConfigSnapshot {
  return new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load();
}

const config = loadConfig();

function preview(input: Omit<BuildPlanPreviewInput, "config">): PlanPreviewResult {
  return buildPlanPreview({ config, ...input });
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

function vendorOf(model: string): string {
  const card = config.models[model];
  const harness = config.harnesses[card.harness];
  return inferVendorFamily(card, harness.driver, harness.default_upstream_provider);
}

/** What the model pool alone picks for one role on the default catalog (no routes, no overrides). */
function poolPick(role: string): { harness: string; model: string; effort?: string } {
  const [picked] = preview({ subtasks: [{ id: "probe", title: "Probe", task_type: role }] }).items;
  expect(picked.selection_source).toBe("pool");
  return picked;
}

const item = (plan: PlanPreviewResult, id: string) => {
  const found = plan.items.find((entry) => entry.id === id);
  expect(found, `item ${id}`).toBeDefined();
  return found!;
};
const peerWarnings = (plan: PlanPreviewResult): string[] => plan.warnings.filter((warning) => /^peer_/.test(warning));

const MONITORS: WorkflowDeliverable[] = [
  { id: "m1", title: "ASUS #1", prompt: "Tune the first ASUS monitor.", acceptance: ["m1 calibrated"] },
  { id: "m2", title: "ARDOR", prompt: "Tune the ARDOR monitor." },
  { id: "m3", title: "ASUS #2", prompt: "Tune the second ASUS monitor." },
];
const TEMPLATES: WorkflowDeliverable[] = [
  { id: "t1", title: "Landing template", scope: ["site/t1/**", "site/shared/theme.css"] },
  { id: "t2", title: "Blog template", scope: ["site/t2/**", "site/shared/theme.css"] },
  { id: "t3", title: "Shop template", scope: ["site/t3/**"] },
];

/** Production failure #1: three monitors dealt across models (one by override), then one Codex fan-in, no per-monitor review. */
const MONITOR_FIXTURE: PlanSubtaskInput[] = [
  { id: "asus_1", title: "Optimize ASUS #1", task_type: "architecture", mode: "readonly", prompt: "Optimize ASUS #1 settings." },
  { id: "ardor", title: "Optimize ARDOR", task_type: "architecture", mode: "readonly", prompt: "Optimize ARDOR settings.",
    override: { model: "pi-glm-5.3" } },
  { id: "asus_2", title: "Optimize ASUS #2", task_type: "architecture", mode: "readonly", prompt: "Optimize ASUS #2 settings." },
  { id: "wave_2", title: "Merge monitor settings", task_type: "review", mode: "readonly", override: { harness: "codex" },
    depends_on: ["asus_1", "ardor", "asus_2"] },
];

/** Production failure #2: three website templates dealt one per vendor by override, with no review at all. */
const WEBSITE_FIXTURE: PlanSubtaskInput[] = [
  { id: "template_1", title: "Template 1", task_type: "ui_design", override: { harness: "claude" } },
  { id: "template_2", title: "Template 2", task_type: "ui_design", override: { harness: "codex" } },
  { id: "template_3", title: "Template 3", task_type: "ui_design", override: { model: "gemini-cli-4-argon" } },
];

describe("peer diagnostics reproduce the production failures", () => {
  it.each(["en", "ru"] as const)("3 monitors dealt across models into one fan-in: peer_route_skew and peer_single_pass (%s)", (locale) => {
    const plan = preview({ subtasks: MONITOR_FIXTURE, locale });
    expect(item(plan, "asus_1").model).toBe("claude-opus-5-5");
    expect(item(plan, "ardor")).toMatchObject({ model: "pi-glm-5.3", selection_source: "override" });
    const warnings = peerWarnings(plan);
    expect(warnings).toHaveLength(2);
    const [skew, singlePass] = warnings;
    expect(skew).toMatch(/^peer_route_skew — /);
    expect(skew).toContain("asus_1, ardor, asus_2");
    expect(skew).toContain("ardor: pi/pi-glm-5.3");
    expect(singlePass).toMatch(/^peer_single_pass — 3 /);
    expect(singlePass).toContain("wave_2");
    expect(singlePass).toContain("workflow.deliverables");
    if (locale === "ru") {
      expect(skew).toContain("параллельные подзадачи роли architecture");
      expect(singlePass).toContain("без собственного ревью");
    } else {
      expect(skew).toContain("keep one role on one model across peer deliverables");
      expect(singlePass).toContain('layout "per_deliverable"');
    }
    // The markdown table tags the affected rows too, so the warning stays visible next to them.
    const asusRow = plan.markdown_table.split("\n").find((row) => row.includes("Optimize ASUS #1"))!;
    expect(asusRow).toContain("⚠ peer_route_skew");
    expect(asusRow).toContain("⚠ peer_single_pass");
    expect(plan.markdown_table.split("\n").find((row) => row.includes("Merge monitor settings"))).not.toContain("peer_");
    expect(plan.launchable).toBe(true);
  });

  it("3 website templates dealt one per vendor with no review: peer_route_skew and peer_single_pass", () => {
    const plan = preview({ subtasks: WEBSITE_FIXTURE });
    expect(new Set(plan.items.map((entry) => vendorOf(entry.model))).size).toBe(3);
    const warnings = peerWarnings(plan);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^peer_route_skew — concurrent ui_design subtasks template_1, template_2, template_3 /);
    expect(warnings[1]).toMatch(/^peer_single_pass — 3 parallel ui_design subtasks \(template_1, template_2, template_3\) .* nothing reviews them/);
  });
});

describe("peer diagnostics raise no false positives", () => {
  const cases: Array<[string, Omit<BuildPlanPreviewInput, "config">]> = [
    ["tournament", { workflow: { kind: "tournament", candidates: 4, judge_permutations: 2 } }],
    ["design_consult", { workflow: { kind: "design_consult", title: "Pick a queue" } }],
    ["hand-written design consultation with overrides", { intent: "design_consult", subtasks: [
      { id: "a", title: "A", task_type: "architecture", override: { harness: "claude" } },
      { id: "b", title: "B", task_type: "architecture", override: { harness: "codex" } },
      { id: "c", title: "C", task_type: "architecture", override: { model: "pi-kimi-k3.1-pro" } },
    ] }],
    ["ultraplan", { workflow: { kind: "ultraplan", explorers: 3, title: "Plan" } }],
    ["ultraplan with explorer_roles", { workflow: { kind: "ultraplan", explorer_roles: ["research", "architecture", "root_cause"] } }],
    ["two_stage_review", { workflow: { kind: "two_stage_review", title: "Fix" } }],
    ["spec_driven", { workflow: { kind: "spec_driven", title: "Fix" } }],
    ["research_review", { workflow: { kind: "research_review", title: "Facts" } }],
    ["research_review deliverables", { workflow: { kind: "research_review", deliverables: MONITORS } }],
    ["two_stage_review deliverables", { workflow: { kind: "two_stage_review", author_task_type: "ui_design", deliverables: TEMPLATES } }],
    ["unified deliverables", { workflow: { kind: "spec_driven", layout: "unified", deliverables: TEMPLATES } }],
    ["heterogeneous specialists", { subtasks: [
      { id: "api", title: "API", task_type: "backend", override: { harness: "claude" } },
      { id: "web", title: "Web", task_type: "frontend", override: { harness: "codex" } },
      { id: "ops", title: "Ops", task_type: "devops", override: { model: "gemini-cli-4-argon" } },
    ] }],
    ["capability-driven routing", { cwd: "/tmp", subtasks: [
      { id: "logs", title: "Read logs", task_type: "research", requires: { shell: "readonly" } },
      { id: "docs", title: "Read docs", task_type: "research" },
      { id: "spec", title: "Read spec", task_type: "research" },
    ] }],
    ["peers with a review each before the fan-in", { subtasks: [
      ...WEBSITE_FIXTURE.map(({ override: _override, ...rest }) => rest),
      ...WEBSITE_FIXTURE.map(({ id }) => ({ id: `${id}_review`, title: "Review", task_type: "review", cwd_from: id })),
      { id: "merge", title: "Merge", task_type: "second_opinion", depends_on: WEBSITE_FIXTURE.map(({ id }) => `${id}_review`) },
    ] }],
    ["sharded write", { subtasks: [{ id: "bulk", title: "Bulk edit", task_type: "implementation", shards: 4 }] }],
    ["parallel writers on one model without review", { subtasks: ["a", "b", "c", "d"].map((id) => ({
      id, title: id, task_type: "implementation", isolation: "worktree" as const,
    })) }],
    ["same-model overrides", { subtasks: WEBSITE_FIXTURE.map((entry) => ({ ...entry, override: { model: "claude-fable-5-2" } })).slice(0, 2) }],
  ];

  it.each(cases)("%s", (_name, input) => {
    expect(peerWarnings(preview(input))).toEqual([]);
  });

  it("capability routing really moves the requires row to another model without counting as skew", () => {
    const plan = preview(cases.find(([name]) => name === "capability-driven routing")![1]);
    expect(item(plan, "logs").model).not.toBe(item(plan, "docs").model);
    expect(item(plan, "logs").selection_source).not.toBe("override");
  });

  it("a session-cooldown failover is not an override and never counts as skew", () => {
    const degradation: RuntimeDegradation = {
      harness: "claude", scope: "harness", code: "RATE_LIMITED", raw_error: "429", expires_at: new Date(Date.now() + 60_000).toISOString(),
    } as RuntimeDegradation;
    const plan = preview({ runtimeDegradations: [degradation], subtasks: [
      { id: "a", title: "A", task_type: "architecture" },
      { id: "b", title: "B", task_type: "architecture" },
    ] });
    expect(plan.items.every((entry) => entry.selection_source === "pool" && entry.harness !== "claude")).toBe(true);
    expect(peerWarnings(plan)).toEqual([]);
  });
});

describe("workflow.deliverables with research_review", () => {
  const workflow: WorkflowSpec = {
    kind: "research_review", title: "Optimize monitors", prompt: "Find the best picture settings.", deliverables: MONITORS,
    acceptance: ["cite the manual"],
  };

  it("expands 3 monitors into namespaced readonly research -> verify pipelines plus one coherence tail", () => {
    const plan = preview({ workflow, auto_advance: true });
    expect(plan.items.map((entry) => entry.id)).toEqual(["m1.research", "m1.verify", "m2.research", "m2.verify", "m3.research", "m3.verify", "coherence"]);
    expect(plan.waves).toEqual([["m1.research", "m2.research", "m3.research"], ["m1.verify", "m2.verify", "m3.verify"], ["coherence"]]);
    expect(plan.items.every((entry) => entry.mode === "readonly")).toBe(true);
    expect(plan.parallel_write_detected).toBe(false);
    const researchers = plan.items.filter((entry) => entry.id.endsWith(".research"));
    expect(new Set(researchers.map((entry) => `${entry.harness}/${entry.model}`)).size).toBe(1);
    for (const id of ["m1", "m2", "m3"]) {
      const research = item(plan, `${id}.research`);
      const verify = item(plan, `${id}.verify`);
      expect(research).toMatchObject({ task_type: "research", output: "plan" });
      expect(verify).toMatchObject({
        task_type: "second_opinion", output: "verdict", depends_on: [`${id}.research`], inputs: [{ from: `${id}.research`, part: "structured" }],
      });
      expect(vendorOf(verify.model)).not.toBe(vendorOf(research.model));
      expect(verify.warnings.join("\n")).not.toMatch(/self-review|independence unverified/);
      expect(research.prompt).toContain(`Deliverable ${id} (`);
      expect(verify.prompt).toMatch(/^Independently verify the research result produced for this task\./);
      expect(verify.prompt).toContain("contradictions");
    }
    expect(item(plan, "m1.research").prompt).toContain("Find the best picture settings.\n\nDeliverable m1 (1 of 3): ASUS #1\n\nTune the first ASUS monitor.");
    expect(item(plan, "m1.verify").acceptance).toEqual(["cite the manual", "m1 calibrated"]);
    expect(item(plan, "m2.verify").acceptance).toEqual(["cite the manual"]);
    const coherence = item(plan, "coherence");
    expect(coherence).toMatchObject({
      task_type: "second_opinion", mode: "readonly", output: "verdict",
      depends_on: ["m1.verify", "m2.verify", "m3.verify", "m1.research", "m2.research", "m3.research"],
      inputs: [
        ...["m1.research", "m2.research", "m3.research"].map((from) => ({ from, part: "structured" })),
        ...["m1.verify", "m2.verify", "m3.verify"].map((from) => ({ from, part: "structured" })),
      ],
      acceptance: ["cite the manual"],
    });
    expect(coherence.prompt).toContain("- m1: ASUS #1\n- m2: ARDOR\n- m3: ASUS #2");
    expect(coherence.prompt).toContain("consistent with each other");
    expect(coherence.warnings.join("\n")).not.toMatch(/self-review/);
    for (const entry of plan.items) expect(entry.prompt?.trim(), `${entry.id} prompt`).toBeTruthy();
    expect(peerWarnings(plan)).toEqual([]);
  });

  it("coherence: false drops the tail and forwards workflow.requires to every researcher only", () => {
    const { subtasks } = expandWorkflow({ ...workflow, coherence: false, requires: { shell: "readonly" } });
    expect(subtasks.map((subtask) => subtask.id)).toEqual(["m1.research", "m1.verify", "m2.research", "m2.verify", "m3.research", "m3.verify"]);
    for (const subtask of subtasks) {
      if (subtask.id.endsWith(".research")) expect(subtask.requires).toEqual({ shell: "readonly" });
      else expect(subtask).not.toHaveProperty("requires");
    }
  });

  it("single research_review has a stored verify prompt only when a task is known", () => {
    const [research, verify] = expandWorkflow({ kind: "research_review", title: "Check facts", requires: { read_scope: "host_readable" } }).subtasks;
    expect(research).toMatchObject({ id: "research", mode: "readonly", output: "plan", requires: { read_scope: "host_readable" } });
    expect(verify).toMatchObject({ id: "verify", depends_on: ["research"], prompt: expect.stringContaining("Task: Check facts") });
    expect(expandWorkflow({ kind: "research_review" }).subtasks[1]).not.toHaveProperty("prompt");
  });
});

describe("workflow.deliverables with two_stage_review and visual review", () => {
  const workflow: WorkflowSpec = {
    kind: "two_stage_review", author_task_type: "ui_design", title: "Website templates", prompt: "Build three templates.",
    deliverables: TEMPLATES, acceptance: ["passes lint"],
  };

  it("routes every author to one model in its own worktree and reviews each template separately", () => {
    const plan = preview({ workflow, auto_advance: true });
    expect(plan.items).toHaveLength(3 * 4 + 1);
    const authors = ["t1", "t2", "t3"].map((id) => item(plan, `${id}.author`));
    expect(new Set(authors.map((entry) => `${entry.harness}/${entry.model}`)).size).toBe(1);
    for (const author of authors) expect(author).toMatchObject({ mode: "write", isolation: "worktree", task_type: "ui_design" });
    for (const id of ["t1", "t2", "t3"]) {
      const author = `${id}.author`;
      expect(item(plan, `${id}.spec_review`)).toMatchObject({ cwd_from: author, depends_on: [author] });
      expect(item(plan, `${id}.code_review`)).toMatchObject({ cwd_from: author, depends_on: [`${id}.spec_review`, author] });
      const visual = item(plan, `${id}.ui_review`);
      expect(visual).toMatchObject({
        task_type: "ui_review", mode: "readonly", output: "verdict", cwd_from: author, depends_on: [`${id}.spec_review`, author],
        inputs: [{ from: author, part: "diff" }],
      });
      expect(visual.prompt).toMatch(/^Review the user interface produced for this task/);
    }
    expect(item(plan, "t1.author").scope).toEqual(["site/t1/**", "site/shared/theme.css"]);
    const terminals = ["t1", "t2", "t3"].flatMap((id) => [`${id}.code_review`, `${id}.ui_review`]);
    const authorIds = ["t1.author", "t2.author", "t3.author"];
    expect(item(plan, "coherence")).toMatchObject({
      depends_on: [...terminals, ...authorIds],
      inputs: [
        ...authorIds.flatMap((from) => [{ from, part: "diff" }, { from, part: "structured" }]),
        ...terminals.map((from) => ({ from, part: "structured" })),
      ],
    });
    // Overlapping scopes across deliverables are caught; a disjoint deliverable is not.
    const overlaps = plan.warnings.filter((warning) => warning.startsWith("scope_overlap"));
    expect(overlaps).toEqual([expect.stringMatching(/^scope_overlap \(t1\.author\/t2\.author\)/)]);
    expect(peerWarnings(plan)).toEqual([]);
  });

  it("visual_review is implied by a UI author, explicit elsewhere, and false opts out", () => {
    const ids = (spec: WorkflowSpec) => expandWorkflow(spec).subtasks.map((subtask) => subtask.id);
    expect(ids({ kind: "two_stage_review", author_task_type: "frontend" })).toEqual(["author", "spec_review", "code_review", "ui_review"]);
    expect(ids({ kind: "two_stage_review", author_task_type: "ui", visual_review: false })).toEqual(["author", "spec_review", "code_review"]);
    expect(ids({ kind: "two_stage_review" })).toEqual(["author", "spec_review", "code_review"]);
    expect(ids({ kind: "spec_driven", visual_review: true })).toEqual(["spec", "spec_critic", "implement", "spec_review", "code_review", "ui_review"]);
    expect(expandWorkflow({ kind: "spec_driven", visual_review: true }).subtasks.at(-1)).toMatchObject({
      cwd_from: "implement", depends_on: ["spec_review"], inputs: [{ from: "implement", part: "diff" }],
    });
    expect(expandWorkflow({ kind: "spec_driven", visual_review: true }).subtasks.at(-1)).not.toHaveProperty("prompt");
  });
});

describe("workflow.deliverables with layout unified", () => {
  it("renders every deliverable into one multi-stage pipeline", () => {
    const plan = preview({ workflow: {
      kind: "two_stage_review", layout: "unified", title: "Website templates", prompt: "Build three templates.",
      deliverables: [...TEMPLATES.slice(0, 2).map((entry) => ({ ...entry, acceptance: [`${entry.id} renders`] })), TEMPLATES[2]],
      acceptance: ["passes lint"],
    } });
    expect(plan.items.map((entry) => entry.id)).toEqual(["author", "spec_review", "code_review"]);
    const author = item(plan, "author");
    expect(author.title).toBe("Author: Website templates [t1, t2, t3]");
    expect(author.scope).toEqual(["site/t1/**", "site/shared/theme.css", "site/t2/**", "site/t3/**"]);
    expect(author.acceptance).toEqual(["passes lint", "[t1] t1 renders", "[t2] t2 renders"]);
    for (const entry of TEMPLATES) expect(author.prompt).toContain(`## Deliverable ${entry.id}: ${entry.title}`);
    expect(author.prompt).toMatch(/^Build three templates\.\n\nProduce all 3 deliverables below as one cohesive result/);
    // Stage prompts list the shared criteria once and each deliverable's own only inside its section.
    const specReview = item(plan, "spec_review").prompt!;
    expect(specReview).toContain("Acceptance criteria:\n- passes lint\nAlso verify each deliverable's Acceptance criteria listed above.");
    expect(specReview.split("t2 renders")).toHaveLength(2);
    expect(specReview).toContain("Acceptance:\n- t2 renders");
    expect(specReview).not.toContain("[t2] t2 renders");
    expect(plan.warnings.filter((warning) => warning.startsWith("scope_overlap"))).toEqual([]);
  });

  it("leaves the pipeline unconfined when a deliverable has no scope and the workflow none either", () => {
    const [author] = expandWorkflow({ kind: "two_stage_review", layout: "unified", deliverables: [TEMPLATES[0], { id: "x", title: "X" }] }).subtasks;
    expect(author).not.toHaveProperty("scope");
    expect(author.title).toBe("Author: Deliverables t1, x");
  });
});

describe("ultraplan explorer_roles", () => {
  it("replaces the default explorers so a non-coding plan has no codebase_qa", () => {
    const plan = preview({ workflow: { kind: "ultraplan", explorer_roles: ["research", "architecture"], title: "Monitors" } });
    expect(plan.items.map((entry) => [entry.id, entry.task_type, entry.title])).toEqual([
      ["explore_1", "research", "Research explorer: Monitors"],
      ["explore_2", "architecture", "Architecture explorer: Monitors"],
      ["critic_synthesis", "second_opinion", "Critic synthesis: Monitors"],
    ]);
    expect(expandWorkflow({ kind: "ultraplan", explorer_roles: ["root_cause", "performance", "planning"] }).subtasks
      .map((subtask) => subtask.title)).toEqual(["Root cause explorer", "Performance explorer", "Architecture explorer", "Critic synthesis"]);
  });

  it.each([
    [{ explorer_roles: ["research", "implementation"] }, /"implementation" is not a readonly role/],
    [{ explorer_roles: ["research", "nope"] }, /"nope" is not a readonly role/],
    [{ explorer_roles: ["research"] }, /must list 2\.\.3 readonly role names/],
    [{ explorer_roles: ["research", "architecture", "root_cause", "performance"] }, /must list 2\.\.3/],
    [{ explorer_roles: ["research", "research"] }, /twice/],
    [{ explorer_roles: ["research", "architecture"], explorers: 3 }, /disagrees/],
  ])("rejects %j", (fields, message) => {
    const error = planError(() => preview({ workflow: { kind: "ultraplan", ...fields } as WorkflowSpec }));
    expect(error.structured.code).toBe("INVALID_INPUT");
    expect(error.message).toMatch(message);
  });
});

describe("workflow.deliverables validation", () => {
  const two = MONITORS.slice(0, 2);
  const deliverables = (count: number): WorkflowDeliverable[] => Array.from({ length: count }, (_unused, index) => ({ id: `d${index + 1}`, title: `D${index + 1}` }));

  it.each([
    [{ kind: "research_review", deliverables: deliverables(1) }, /must list 2\.\.6 deliverables/],
    [{ kind: "research_review", deliverables: deliverables(7) }, /must list 2\.\.6 deliverables/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], id: "m1" }] }, /Duplicate deliverable id "m1"/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], id: "m.2" }] }, /id must be 1\.\.32 letters/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], id: "m 2" }] }, /id must be 1\.\.32 letters/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], id: "coherence" }] }, /reserved/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], title: " " }] }, /title must be a non-empty string/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], override: { model: "pi-glm-5.3" } }] }, /share one role routing/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], harness: "codex" }] }, /sets harness/],
    [{ kind: "research_review", deliverables: [two[0], { ...two[1], model: "x", effort: "high" }] }, /sets model, effort/],
    [{ kind: "tournament", deliverables: two }, /compares competing attempts at ONE deliverable/],
    [{ kind: "two_stage_review", layout: "unified" }, /workflow\.layout applies only together with workflow\.deliverables/],
    [{ kind: "two_stage_review", coherence: true }, /workflow\.coherence applies only together/],
    [{ kind: "two_stage_review", deliverables: two, layout: "stacked" }, /workflow\.layout must be one of per_deliverable, unified/],
    [{ kind: "research_review", visual_review: true }, /visual_review applies only to two_stage_review and spec_driven/],
    [{ kind: "two_stage_review", explorer_roles: ["research", "architecture"] }, /explorer_roles applies only to ultraplan/],
    [{ kind: "two_stage_review", requires: { shell: "readonly" } }, /researcher of research_review/],
  ])("rejects %j with INVALID_INPUT", (workflow, message) => {
    const error = planError(() => preview({ workflow: workflow as unknown as WorkflowSpec }));
    expect(error.structured.code).toBe("INVALID_INPUT");
    expect(error.message).toMatch(message);
  });

  it(`3x spec_driven + coherence is exactly ${MAX_AUTO_ADVANCE_SUBTASKS} nodes; 4x fails with an actionable PLAN_REQUIRED`, () => {
    const three = preview({ auto_advance: true, workflow: { kind: "spec_driven", title: "Fix", deliverables: deliverables(3) } });
    expect(three.items).toHaveLength(MAX_AUTO_ADVANCE_SUBTASKS);
    expect(three.items.at(-1)).toMatchObject({
      id: "coherence", depends_on: ["d1.code_review", "d2.code_review", "d3.code_review", "d1.implement", "d2.implement", "d3.implement"],
    });
    // One extra subtask on top of the same 16 nodes crosses the limit by exactly one.
    const seventeen = planError(() => preview({ auto_advance: true, workflow: { kind: "spec_driven", title: "Fix", deliverables: deliverables(3) },
      subtasks: [{ id: "report", title: "Report", task_type: "writing", mode: "readonly", depends_on: ["coherence"] }] }));
    expect(seventeen.structured).toMatchObject({ code: "PLAN_REQUIRED", details: { subtask_count: 17, max_subtasks: MAX_AUTO_ADVANCE_SUBTASKS } });
    expect(seventeen.message).toMatch(/layout: "unified"/);
    const error = planError(() => preview({ auto_advance: true, workflow: { kind: "spec_driven", deliverables: deliverables(4) } }));
    expect(error.structured).toMatchObject({ code: "PLAN_REQUIRED", details: { subtask_count: 21, max_subtasks: MAX_AUTO_ADVANCE_SUBTASKS } });
    expect(error.message).toMatch(/layout: "unified"/);
    expect(error.message).toMatch(/two_stage_review or research_review/);
    expect(error.message).toMatch(/auto_advance: false/);
    // Without auto_advance the same plan is fine.
    expect(preview({ workflow: { kind: "spec_driven", deliverables: deliverables(4) } }).items).toHaveLength(21);
  });

  it("extra subtasks may depend on namespaced nodes; a workflow without deliverables keeps its exact node ids", () => {
    const plan = preview({ workflow: { kind: "research_review", deliverables: two },
      subtasks: [{ id: "report", title: "Report", task_type: "writing", mode: "readonly", depends_on: ["coherence"] }] });
    expect(plan.items.at(-1)).toMatchObject({ id: "report", depends_on: ["coherence"] });
    expect(expandWorkflow({ kind: "two_stage_review" }).generatedIds).toEqual(["author", "spec_review", "code_review"]);
    expect(expandWorkflow({ kind: "two_stage_review" })).not.toHaveProperty("deliverables");
  });
});

describe("per-edge review independence", () => {
  it("checks a readonly reviewer against its own readonly producer and flags a forced same-vendor verify", () => {
    const plan = preview({ workflow: { kind: "research_review", title: "Facts" } });
    expect(item(plan, "verify").warnings.join("\n")).not.toMatch(/self-review/);
    const forced = preview({ subtasks: [
      { id: "research", title: "Research", task_type: "research", override: { model: "pi-gemini-4-argon" } },
      { id: "verify", title: "Verify", task_type: "second_opinion", depends_on: ["research"], override: { model: "gemini-cli-4-argon" } },
    ] });
    expect(item(forced, "verify").warnings).toContainEqual(expect.stringMatching(/^self-review — same vendor \(google\)/));
  });

  it("never blames a reviewer for an unrelated writer of another deliverable that shares its vendor", () => {
    const plan = preview({ subtasks: [
      { id: "a", title: "A", task_type: "implementation", override: { model: "claude-sonnet-5-5" }, isolation: "worktree" },
      { id: "b", title: "B", task_type: "implementation", override: { model: "gpt-6.2-sol" }, isolation: "worktree" },
      { id: "a_review", title: "Review A", task_type: "review", cwd_from: "a", override: { model: "gpt-6.2-sol" } },
    ] });
    expect(item(plan, "a_review").warnings.join("\n")).not.toMatch(/self-review|independence unverified/);
    // A standalone review keeps comparing against every writer in the plan.
    const flat = preview({ subtasks: [
      { id: "b", title: "B", task_type: "implementation", override: { model: "gpt-6.2-sol" } },
      { id: "review", title: "Review", task_type: "review", override: { model: "gpt-6.2-sol" } },
    ] });
    expect(item(flat, "review").warnings).toContainEqual(expect.stringMatching(/^self-review — same vendor \(openai\)/));
  });

  it("looks through an upstream review to the author, so a code review after a spec review is not flagged against the spec reviewer", () => {
    const plan = preview({ workflow: { kind: "two_stage_review", title: "Fix" } });
    const [author, specReview, codeReview] = plan.items;
    expect(vendorOf(specReview.model)).toBe(vendorOf(codeReview.model));
    expect(vendorOf(author.model)).not.toBe(vendorOf(codeReview.model));
    expect(codeReview.warnings.join("\n")).not.toMatch(/self-review/);
  });

  it("routes a generated deliverables review away from its producer's vendor even when the pool would pick the same one", () => {
    // The pool's own second_opinion pick is the model the research routes pin, so only the generated per-edge independence can separate them.
    const producer = poolPick("second_opinion");
    const researchRoute = { research: { harness: producer.harness, model: producer.model, effort: "high" } };
    const plan = buildPlanPreview({ config, routes: researchRoute, workflow: { kind: "research_review", deliverables: MONITORS.slice(0, 2) } });
    for (const id of ["m1", "m2"]) {
      const research = item(plan, `${id}.research`);
      const verify = item(plan, `${id}.verify`);
      expect(research).toMatchObject({ model: producer.model, selection_source: "route" });
      expect(verify.selection_source).toBe("pool");
      expect(vendorOf(verify.model)).not.toBe(vendorOf(producer.model));
      expect(verify.warnings.join("\n")).not.toMatch(/self-review/);
    }
    expect(vendorOf(item(plan, "coherence").model)).not.toBe(vendorOf(producer.model));
    // Two explicit routes on one vendor are honored, and the plain workflow flags the self-review instead of rerouting.
    const bothRoutes = { ...researchRoute, second_opinion: { ...researchRoute.research } };
    const plain = buildPlanPreview({ config, routes: bothRoutes, workflow: { kind: "research_review" } });
    expect(item(plain, "verify")).toMatchObject({ model: producer.model, selection_source: "route" });
    expect(item(plain, "verify").warnings).toContainEqual(expect.stringMatching(/^self-review — same vendor \(/));
  });
});

describe("role aliases", () => {
  it("maps coherence and synthesis onto second_opinion", () => {
    expect(resolveRoleId("coherence")).toBe("second_opinion");
    expect(resolveRoleId("Synthesis")).toBe("second_opinion");
    const plan = preview({ subtasks: [{ id: "c", title: "C", task_type: "coherence" }] });
    expect(plan.items[0].model).toBe(poolPick("second_opinion").model);
  });
});

describe("stage-1 review fixes", () => {
  const configWithVendors = (vendors: readonly string[]): ConfigSnapshot => {
    const restricted = loadConfig();
    for (const [id, card] of Object.entries(restricted.models)) {
      if (!vendors.includes(vendorOf(id))) card.enabled = false;
    }
    return restricted;
  };

  it("M1: unified + coherence: true appends a cross-vendor coherence tail over the unified pipeline's terminals", () => {
    const plan = preview({ workflow: {
      kind: "two_stage_review", layout: "unified", coherence: true, title: "Website templates", prompt: "Build three templates.",
      deliverables: TEMPLATES,
    } });
    expect(plan.items.map((entry) => entry.id)).toEqual(["author", "spec_review", "code_review", "coherence"]);
    const coherence = item(plan, "coherence");
    expect(coherence).toMatchObject({
      task_type: "second_opinion", mode: "readonly", output: "verdict",
      depends_on: ["code_review", "author"],
      inputs: [{ from: "author", part: "diff" }, { from: "author", part: "structured" }, { from: "code_review", part: "structured" }],
    });
    expect(coherence.prompt).toMatch(/^Review the deliverables below together, as one set, after the unified pipeline/);
    for (const entry of TEMPLATES) expect(coherence.prompt).toContain(`## Deliverable ${entry.id}: ${entry.title}\nScope: ${entry.scope!.join(", ")}`);
    expect(coherence.prompt).toContain("consistent with each other");
    const upstreamVendors = new Set(["author", "spec_review", "code_review"].map((id) => vendorOf(item(plan, id).model)));
    expect(upstreamVendors.has(vendorOf(coherence.model))).toBe(false);
    expect(coherence.warnings.join("\n")).not.toMatch(/self-review/);
    // The unified default stays without a coherence node; coherence: false is accepted too.
    expect(expandWorkflow({ kind: "two_stage_review", layout: "unified", deliverables: TEMPLATES }).generatedIds).not.toContain("coherence");
    expect(expandWorkflow({ kind: "research_review", layout: "unified", coherence: false, deliverables: MONITORS }).generatedIds)
      .toEqual(["research", "verify"]);
    expect(expandWorkflow({ kind: "research_review", layout: "unified", coherence: true, deliverables: MONITORS }).subtasks.at(-1))
      .toMatchObject({ id: "coherence", depends_on: ["verify"] });
  });

  it("M2: the coherence node avoids the terminal verifiers' vendor and the researchers' vendor", () => {
    const plan = preview({ workflow: { kind: "research_review", title: "Optimize monitors", deliverables: MONITORS } });
    const coherence = item(plan, "coherence");
    const verifierVendors = new Set(["m1", "m2", "m3"].map((id) => vendorOf(item(plan, `${id}.verify`).model)));
    const researcherVendors = new Set(["m1", "m2", "m3"].map((id) => vendorOf(item(plan, `${id}.research`).model)));
    // The pool sends second_opinion (verify and coherence) to one model, so un-nudged routing would put coherence on the verifiers' vendor.
    expect(item(plan, "m1.verify").model).toBe(poolPick("second_opinion").model);
    expect(verifierVendors.has(vendorOf(coherence.model))).toBe(false);
    expect(researcherVendors.has(vendorOf(coherence.model))).toBe(false);
    expect(coherence.warnings.join("\n")).not.toMatch(/self-review|independence unverified/);
  });

  it("M2: with only two vendors the coherence node still avoids the verifiers and flags the shared researcher vendor", () => {
    const twoVendors = configWithVendors(["google", "moonshot"]);
    const plan = buildPlanPreview({ config: twoVendors, workflow: { kind: "research_review", title: "Optimize monitors", deliverables: MONITORS } });
    const verifierVendor = vendorOf(item(plan, "m1.verify").model);
    const researcherVendor = vendorOf(item(plan, "m1.research").model);
    expect(verifierVendor).not.toBe(researcherVendor);
    const coherence = item(plan, "coherence");
    expect(vendorOf(coherence.model)).not.toBe(verifierVendor);
    expect(vendorOf(coherence.model)).toBe(researcherVendor);
    expect(coherence.warnings).toContainEqual(expect.stringMatching(new RegExp(`^self-review — same vendor \\(${researcherVendor}\\)`)));
  });

  it("M3: a 5,000-character shared prompt never clips any deliverable's details out of unified stage prompts", () => {
    const shared = "Shared narrative. ".repeat(300);
    expect(shared.length).toBeGreaterThan(5_000);
    const deliverables: WorkflowDeliverable[] = TEMPLATES.map((entry) => ({
      ...entry, prompt: `Unique request for ${entry.id}.`, acceptance: [`${entry.id} renders on mobile`],
    }));
    const plan = preview({ workflow: {
      kind: "two_stage_review", layout: "unified", title: "Templates", prompt: shared, deliverables, coherence: true,
    } });
    for (const id of ["spec_review", "code_review", "coherence"]) {
      const prompt = item(plan, id).prompt!;
      expect(prompt, id).toContain("[... cut; the entry subtask's stored prompt has the full request]");
      for (const entry of deliverables) {
        expect(prompt, `${id} / ${entry.id}`).toContain(`## Deliverable ${entry.id}: ${entry.title}`);
        expect(prompt, `${id} / ${entry.id}`).toContain(`Unique request for ${entry.id}.`);
        expect(prompt, `${id} / ${entry.id}`).toContain(`Scope: ${entry.scope!.join(", ")}`);
        expect(prompt, `${id} / ${entry.id}`).toContain(`- ${entry.id} renders on mobile`);
      }
    }
    // The entry node keeps the whole request.
    expect(item(plan, "author").prompt).toContain(shared.trim());
    // A per-deliverable stage prompt keeps its own deliverable after a clipped shared request too.
    const perItem = preview({ workflow: { kind: "research_review", prompt: shared, deliverables: MONITORS } });
    expect(item(perItem, "m2.verify").prompt).toContain("Deliverable m2 (2 of 3): ARDOR\n\nTune the ARDOR monitor.");
  });

  it("M3: a unified ultraplan stores a synthesis prompt covering every deliverable; a plain ultraplan keeps none", () => {
    const plan = preview({ workflow: { kind: "ultraplan", layout: "unified", title: "Monitors", deliverables: MONITORS } });
    expect(plan.items.map((entry) => entry.id)).toEqual(["explore_1", "explore_2", "critic_synthesis"]);
    const synthesis = item(plan, "critic_synthesis").prompt!;
    expect(synthesis).toMatch(/^Critique and synthesize the explorers' findings/);
    for (const entry of MONITORS) expect(synthesis).toContain(`## Deliverable ${entry.id}: ${entry.title}\n${entry.prompt}`);
    expect(synthesis.split("m1 calibrated")).toHaveLength(2);
    expect(synthesis).toContain("Acceptance:\n- m1 calibrated");
    expect(synthesis).toContain("Acceptance criteria: each deliverable's Acceptance criteria listed above.");
    expect(expandWorkflow({ kind: "ultraplan", title: "Plan", prompt: "Plan it." }).subtasks.at(-1)).not.toHaveProperty("prompt");
  });

  describe("M4: peer_route_skew only when the override caused the split", () => {
    const researchPick = poolPick("research");
    const researchModel = researchPick.model;
    const otherEffort = config.models[researchModel].efforts.find((effort) => effort !== researchPick.effort)!;
    const peers = (override: PlanSubtaskInput["override"]): PlanSubtaskInput[] => [
      { id: "logs", title: "Read logs", task_type: "research", requires: { shell: "readonly" } },
      { id: "docs", title: "Read docs", task_type: "research", override },
      { id: "spec", title: "Read spec", task_type: "research" },
    ];
    const skew = (plan: PlanPreviewResult) => peerWarnings(plan).filter((warning) => warning.startsWith("peer_route_skew"));

    it.each([
      ["effort-only override", { effort: otherEffort }],
      ["redundant pin of the pool's model", { model: researchModel }],
    ])("%s next to a requires-driven split raises nothing", (_name, override) => {
      const plan = preview({ cwd: "/tmp", subtasks: peers(override) });
      expect(item(plan, "docs").selection_source).toBe("override");
      expect(item(plan, "docs").model).toBe(researchModel);
      expect(item(plan, "logs").model).not.toBe(item(plan, "docs").model);
      expect(skew(plan)).toEqual([]);
    });

    it("an override that really moves a peer still raises it", () => {
      const plan = preview({ cwd: "/tmp", subtasks: peers({ model: "claude-opus-5-5" }) });
      expect(skew(plan)).toEqual([expect.stringMatching(/^peer_route_skew — concurrent research subtasks docs, spec /)]);
    });
  });

  it.each<[string, Omit<BuildPlanPreviewInput, "config">]>([
    ["M5: support rows of an explicit design consultation", { intent: "design_consult", subtasks: [
      { id: "recon_a", title: "Recon A", task_type: "repo_recon", override: { harness: "claude" } },
      { id: "recon_b", title: "Recon B", task_type: "repo_recon", override: { harness: "codex" } },
      { id: "recon_c", title: "Recon C", task_type: "repo_recon", override: { model: "pi-glm-5.3" } },
      { id: "advisor", title: "Advisor", task_type: "architecture", depends_on: ["recon_a", "recon_b", "recon_c"] },
    ] }],
    ["M5: support rows of an inferred design consultation", { subtasks: [
      { id: "recon_a", title: "Recon A", task_type: "repo_recon", override: { harness: "claude" } },
      { id: "recon_b", title: "Recon B", task_type: "repo_recon", override: { harness: "codex" } },
      { id: "arch", title: "Arch advisor", task_type: "architecture", mode: "readonly", depends_on: ["recon_a", "recon_b"] },
      { id: "second", title: "Second opinion", task_type: "second_opinion", mode: "readonly", depends_on: ["recon_a", "recon_b"] },
    ] }],
    ["M5: two multi-shard writers on different models", { subtasks: [
      { id: "bulk_a", title: "Bulk A", task_type: "implementation", shards: 2, override: { harness: "claude" } },
      { id: "bulk_b", title: "Bulk B", task_type: "implementation", shards: 2, override: { harness: "codex" } },
    ] }],
  ])("%s raise no peer warnings", (_name, input) => {
    const plan = preview(input);
    expect(new Set(plan.items.map((entry) => entry.model)).size).toBeGreaterThan(1);
    expect(peerWarnings(plan)).toEqual([]);
  });

  describe("M6: peer_single_pass judged on the peers actually involved", () => {
    const singlePass = (plan: PlanPreviewResult) => peerWarnings(plan).filter((warning) => warning.startsWith("peer_single_pass"));

    it("an unrelated 4th peer that does not feed the fan-in does not hide it", () => {
      const plan = preview({ subtasks: [
        ...MONITOR_FIXTURE, { id: "dell", title: "Optimize Dell", task_type: "architecture", mode: "readonly", prompt: "Optimize Dell." },
      ] });
      expect(singlePass(plan)).toEqual([expect.stringMatching(/^peer_single_pass — 3 parallel architecture subtasks \(asus_1, ardor, asus_2\) .* all feed wave_2/)]);
    });

    it("a review of an unrelated subtask elsewhere in the plan does not hide unreviewed dealt writers", () => {
      const plan = preview({ subtasks: [
        ...WEBSITE_FIXTURE,
        { id: "api", title: "API", task_type: "backend", isolation: "worktree" },
        { id: "api_review", title: "Review API", task_type: "review", cwd_from: "api" },
      ] });
      expect(singlePass(plan)).toEqual([expect.stringMatching(/^peer_single_pass — 3 parallel ui_design subtasks \(template_1, template_2, template_3\) .* nothing reviews them/)]);
    });

    it("a shared preparation step before the writers does not hide them", () => {
      const plan = preview({ subtasks: [
        { id: "brief", title: "Brand brief", task_type: "research", mode: "readonly" },
        ...WEBSITE_FIXTURE.map((entry) => ({ ...entry, depends_on: ["brief"] })),
      ] });
      expect(singlePass(plan)).toEqual([expect.stringMatching(/^peer_single_pass — 3 parallel ui_design subtasks \(template_1, template_2, template_3\)/)]);
    });

    it("a dedicated ui_review per peer counts as that peer's own review", () => {
      const plan = preview({ subtasks: [
        ...WEBSITE_FIXTURE,
        ...WEBSITE_FIXTURE.map(({ id }) => ({ id: `${id}_ui`, title: "UI review", task_type: "ui_review", cwd_from: id })),
      ] });
      expect(singlePass(plan)).toEqual([]);
      // The route skew of the overrides is still reported: the review fixes the single pass, not the dealing.
      expect(peerWarnings(plan)).toEqual([expect.stringMatching(/^peer_route_skew/)]);
    });

    it("M6a: a reviewer inspecting an unrelated downstream backend task does not hide unreviewed UI writers", () => {
      const plan = preview({ subtasks: [
        ...WEBSITE_FIXTURE,
        { id: "backend_api", title: "Backend API", task_type: "implementation", isolation: "worktree", depends_on: ["template_1"] },
        { id: "backend_review", title: "Review API", task_type: "review", cwd_from: "backend_api" },
      ] });
      expect(singlePass(plan)).toEqual([expect.stringMatching(/^peer_single_pass — 3 parallel ui_design subtasks \(template_1, template_2, template_3\)/)]);
    });

    it("M6b: a same-role prep task declared first does not hide three mutually concurrent peers", () => {
      const plan = preview({ subtasks: [
        { id: "prep", title: "Shared UI foundation", task_type: "ui_design", isolation: "worktree" },
        ...WEBSITE_FIXTURE.map((entry) => ({ ...entry, depends_on: ["prep"] })),
      ] });
      expect(singlePass(plan)).toEqual([expect.stringMatching(/^peer_single_pass — 3 parallel ui_design subtasks \(template_1, template_2, template_3\)/)]);
    });
  });

  it("M7: a readonly second_opinion producer is checked against a same-vendor downstream reviewer", () => {
    const plan = preview({ subtasks: [
      { id: "plan", title: "Plan", task_type: "second_opinion", output: "plan", override: { model: "gpt-6.2-sol" } },
      { id: "check", title: "Check plan", task_type: "review", inputs: [{ from: "plan", part: "structured" }], override: { model: "gpt-6.2-sol" } },
    ] });
    expect(item(plan, "check").warnings).toContainEqual(expect.stringMatching(/^self-review — same vendor \(openai\)/));
    // Another vendor downstream is independent.
    const independent = preview({ subtasks: [
      { id: "plan", title: "Plan", task_type: "second_opinion", output: "plan", override: { model: "gpt-6.2-sol" } },
      { id: "check", title: "Check plan", task_type: "review", inputs: [{ from: "plan", part: "structured" }], override: { model: "claude-opus-5-5" } },
    ] });
    expect(item(independent, "check").warnings.join("\n")).not.toMatch(/self-review|independence unverified/);
  });

  it("M8: a ui_review on its cwd_from author's vendor is flagged as a self-review", () => {
    const plan = preview({ subtasks: [
      { id: "page", title: "Page", task_type: "ui_design", override: { model: "claude-fable-5-2" }, isolation: "worktree" },
      { id: "page_ui", title: "UI review", task_type: "ui_review", cwd_from: "page", override: { model: "claude-opus-5-5" } },
    ] });
    expect(item(plan, "page_ui").warnings).toContainEqual(expect.stringMatching(/^self-review — same vendor \(anthropic\)/));
    // A deliverables ui_review routes away from its author's vendor on its own.
    const deliverables = preview({ workflow: { kind: "two_stage_review", author_task_type: "ui_design", deliverables: TEMPLATES } });
    for (const id of ["t1", "t2", "t3"]) {
      const visual = item(deliverables, `${id}.ui_review`);
      expect(vendorOf(visual.model)).not.toBe(vendorOf(item(deliverables, `${id}.author`).model));
      expect(visual.warnings.join("\n")).not.toMatch(/self-review/);
    }
  });
});

describe("stage-2 review fixes", () => {
  describe("M6: every unified stage prompt fits the stored-prompt cap with full deliverable sections", () => {
    const STORED_PROMPT_CAP = 65_536;
    const DELIVERABLE_PROMPT_BYTES = 31_000;
    const CUT_NOTE = "[... cut; the entry subtask's stored prompt has the full request]";
    /** The note when the entry subtask's own stored prompt was cut too, so no stored prompt holds the full request. */
    const LIMIT_CUT_NOTE = "[... cut to fit the stored-prompt size limit]";
    const bigPrompt = (tag: string): string => `${tag} `.padEnd(DELIVERABLE_PROMPT_BYTES, "x");
    const nearLimit: WorkflowDeliverable[] = [
      { id: "d1", title: "First deliverable", prompt: bigPrompt("D1-DETAILS") },
      { id: "d2", title: "Second deliverable", prompt: bigPrompt("D2-DETAILS") },
    ];
    // Multi-byte shared narrative of exactly 65,536 UTF-8 bytes ("Общий контекст. " is 30 bytes; pad with ASCII).
    const sharedUnit = "Общий контекст. ";
    const sharedRepeated = sharedUnit.repeat(Math.floor(STORED_PROMPT_CAP / Buffer.byteLength(sharedUnit, "utf8")));
    const shared = sharedRepeated.padEnd(sharedRepeated.length + STORED_PROMPT_CAP - Buffer.byteLength(sharedRepeated, "utf8"), "z");

    it("the fixture is near the limit: 2 x 31,000-byte deliverables and a 65,536-byte shared prompt", () => {
      expect(nearLimit.map((entry) => Buffer.byteLength(entry.prompt!, "utf8"))).toEqual([DELIVERABLE_PROMPT_BYTES, DELIVERABLE_PROMPT_BYTES]);
      expect(Buffer.byteLength(shared, "utf8")).toBe(STORED_PROMPT_CAP);
    });

    it.each<[string, WorkflowSpec, string[]]>([
      ["research_review", { kind: "research_review", layout: "unified", coherence: true, title: "Near limit", prompt: shared, deliverables: nearLimit },
        ["research", "verify", "coherence"]],
      ["two_stage_review with visual_review", {
        kind: "two_stage_review", layout: "unified", coherence: true, visual_review: true, title: "Near limit", prompt: shared,
        deliverables: nearLimit, acceptance: ["Both deliverables agree"],
      }, ["author", "spec_review", "code_review", "ui_review", "coherence"]],
      ["spec_driven with visual_review", {
        kind: "spec_driven", layout: "unified", coherence: true, visual_review: true, title: "Near limit", prompt: shared,
        deliverables: nearLimit, scope: ["src/**"],
      }, ["spec", "spec_critic", "implement", "spec_review", "code_review", "ui_review", "coherence"]],
      ["ultraplan", { kind: "ultraplan", layout: "unified", coherence: true, title: "Near limit", prompt: shared, deliverables: nearLimit },
        ["explore_1", "explore_2", "critic_synthesis", "coherence"]],
    ])("unified %s", (_name, workflow, ids) => {
      const expansion = expandWorkflow(workflow);
      expect(expansion.generatedIds).toEqual(ids);
      const plan = preview({ workflow });
      expect(plan.items.map((entry) => entry.id)).toEqual(ids);
      for (const id of ids) {
        const prompt = item(plan, id).prompt!;
        expect(prompt, id).toBeDefined();
        expect(Buffer.byteLength(prompt, "utf8"), id).toBeLessThanOrEqual(STORED_PROMPT_CAP);
        for (const entry of nearLimit) expect(prompt, `${id} / ${entry.id}`).toContain(`## Deliverable ${entry.id}: ${entry.title}\n${entry.prompt}`);
        // A later stage still carries the start of the shared request; the entry was cut too, so the note never
        // claims that the entry subtask holds the full request.
        if (!["research", "author", "spec", "explore_1", "explore_2"].includes(id)) {
          expect(prompt, id).toContain(`Original request:\n${sharedUnit}`);
          expect(prompt, id).toContain(LIMIT_CUT_NOTE);
          expect(prompt, id).not.toContain(CUT_NOTE);
        }
        expect(prompt, id).not.toContain("�");
      }
    });

    it("drops the Original request block cleanly when the deliverables leave no room for it", () => {
      const spec = (deliverables: WorkflowDeliverable[], prompt?: string): WorkflowSpec =>
        ({ kind: "research_review", layout: "unified", title: "Full", prompt, deliverables });
      const verifyOf = (workflow: WorkflowSpec): string => expandWorkflow(workflow).subtasks.find((node) => node.id === "verify")!.prompt!;
      // Size the deliverables so the verify framing leaves 40 bytes: too few for the request heading and the cut note.
      const LEFTOVER_BYTES = 40;
      const probe = [{ id: "d1", title: "First deliverable", prompt: "a" }, { id: "d2", title: "Second deliverable", prompt: "b".repeat(32_000) }];
      const pad = STORED_PROMPT_CAP - Buffer.byteLength(verifyOf(spec(probe)), "utf8") - LEFTOVER_BYTES;
      const fullDeliverables: WorkflowDeliverable[] = [{ ...probe[0], prompt: "a".repeat(1 + pad) }, probe[1]];
      expect(Buffer.byteLength(verifyOf(spec(fullDeliverables)), "utf8")).toBe(STORED_PROMPT_CAP - LEFTOVER_BYTES);
      const plan = preview({ workflow: spec(fullDeliverables, shared) });
      const verify = item(plan, "verify").prompt!;
      expect(Buffer.byteLength(verify, "utf8")).toBeLessThanOrEqual(STORED_PROMPT_CAP);
      expect(verify).not.toContain("Original request:");
      for (const entry of fullDeliverables) expect(verify).toContain(`## Deliverable ${entry.id}: ${entry.title}\n${entry.prompt}`);
    });

    it("keeps a short shared request verbatim when everything fits", () => {
      const plan = preview({ workflow: { kind: "research_review", layout: "unified", coherence: true, title: "Short", prompt: "Shared ask.", deliverables: MONITORS } });
      for (const id of ["verify", "coherence"]) {
        expect(item(plan, id).prompt, id).toContain("\nOriginal request:\nShared ask.\n\n");
        expect(item(plan, id).prompt, id).not.toContain(CUT_NOTE);
      }
    });
  });

  describe("M5/M7: peer diagnostics use an exact polynomial antichain and cover every qualifying row", () => {
    const FAST_PREVIEW_MS = 500;
    const skewGroups = (plan: PlanPreviewResult): string[][] => peerWarnings(plan).flatMap((warning) => {
      const match = /^peer_route_skew — concurrent \S+ subtasks (.+?) run on different models/.exec(warning);
      return match ? [match[1].split(", ")] : [];
    });
    const singlePassGroups = (plan: PlanPreviewResult): string[][] => peerWarnings(plan).flatMap((warning) => {
      const match = /^peer_single_pass — \d+ parallel \S+ subtasks \((.+?)\)/.exec(warning);
      return match ? [match[1].split(", ")] : [];
    });
    /** Every reported group is pairwise concurrent: no member depends (transitively) on another member. */
    const expectPairwiseConcurrent = (plan: PlanPreviewResult, groups: string[][]): void => {
      const dependsOn = (later: string, earlier: string, seen = new Set<string>()): boolean =>
        (item(plan, later).depends_on ?? []).some((dep) => dep === earlier || (!seen.has(dep) && (seen.add(dep), dependsOn(dep, earlier, seen))));
      for (const group of groups) {
        for (const first of group) {
          for (const second of group) {
            if (first !== second) expect(dependsOn(first, second), `${group.join(",")}: ${first} after ${second}`).toBe(false);
          }
        }
      }
    };
    const timed = (input: Omit<BuildPlanPreviewInput, "config">): { plan: PlanPreviewResult; elapsed: number } => {
      const started = performance.now();
      const plan = preview(input);
      return { plan, elapsed: performance.now() - started };
    };

    it("24 independent same-model writers preview instantly with no peer_single_pass", () => {
      const subtasks: PlanSubtaskInput[] = Array.from({ length: 24 }, (_, index) => ({
        id: `w${String(index + 1).padStart(2, "0")}`, title: `Writer ${index + 1}`, task_type: "implementation", isolation: "worktree" as const,
      }));
      const { plan, elapsed } = timed({ subtasks });
      expect(new Set(plan.items.map((entry) => entry.model)).size).toBe(1);
      expect(singlePassGroups(plan)).toEqual([]);
      expect(elapsed).toBeLessThan(FAST_PREVIEW_MS);
    });

    it("12 parallel two-step writer chains across 2 models preview instantly and cover all 24 writers", () => {
      const subtasks: PlanSubtaskInput[] = Array.from({ length: 12 }, (_, index): PlanSubtaskInput[] => [
        { id: `a${String(index + 1).padStart(2, "0")}`, title: `Step A ${index + 1}`, task_type: "implementation", isolation: "worktree" },
        { id: `b${String(index + 1).padStart(2, "0")}`, title: `Step B ${index + 1}`, task_type: "implementation", isolation: "worktree",
          depends_on: [`a${String(index + 1).padStart(2, "0")}`], override: { harness: "codex" } },
      ]).flat();
      const { plan, elapsed } = timed({ subtasks });
      expect(new Set(plan.items.map((entry) => entry.model)).size).toBe(2);
      expect(elapsed).toBeLessThan(FAST_PREVIEW_MS);
      for (const groups of [singlePassGroups(plan), skewGroups(plan)]) {
        expect(groups.length).toBeGreaterThan(0);
        expectPairwiseConcurrent(plan, groups);
        expect(new Set(groups.flat())).toEqual(new Set(subtasks.map((entry) => entry.id)));
        // A chain contributes at most one step to a concurrent group, so the largest group holds one step of each chain.
        expect(Math.max(...groups.map((group) => group.length))).toBe(12);
      }
    });

    it("(i) peer_route_skew covers a, b, c, d when a -> c overlaps independent b and d", () => {
      const plan = preview({ subtasks: [
        { id: "a", title: "A", task_type: "architecture", mode: "readonly", override: { harness: "codex" } },
        { id: "b", title: "B", task_type: "architecture", mode: "readonly" },
        { id: "c", title: "C", task_type: "architecture", mode: "readonly", depends_on: ["a"], override: { harness: "codex" } },
        { id: "d", title: "D", task_type: "architecture", mode: "readonly" },
      ] });
      const groups = skewGroups(plan);
      expect(groups).toEqual([["a", "b", "d"], ["b", "c", "d"]]);
      expectPairwiseConcurrent(plan, groups);
    });

    it("(ii) peer_single_pass fan-in covers a, b, c, d when a -> c overlaps independent b and d; all-concurrent peers give one group", () => {
      const peers = (cDependsOnA: boolean): PlanSubtaskInput[] => [
        { id: "a", title: "A", task_type: "architecture", mode: "readonly" },
        { id: "b", title: "B", task_type: "architecture", mode: "readonly" },
        { id: "c", title: "C", task_type: "architecture", mode: "readonly", ...(cDependsOnA ? { depends_on: ["a"] } : {}) },
        { id: "d", title: "D", task_type: "architecture", mode: "readonly" },
        { id: "merge", title: "Merge", task_type: "second_opinion", mode: "readonly", depends_on: ["a", "b", "c", "d"] },
      ];
      const overlapping = preview({ subtasks: peers(true) });
      const groups = singlePassGroups(overlapping);
      expect(groups).toEqual([["a", "b", "d"], ["b", "c", "d"]]);
      expectPairwiseConcurrent(overlapping, groups);
      expect(peerWarnings(overlapping).every((warning) => warning.includes("all feed merge"))).toBe(true);
      expect(singlePassGroups(preview({ subtasks: peers(false) }))).toEqual([["a", "b", "c", "d"]]);
    });

    it("(iii) peer_single_pass mixed-route writers cover a, b, c, d when a -> c overlaps independent b and d", () => {
      const plan = preview({ subtasks: [
        { id: "a", title: "A", task_type: "implementation", isolation: "worktree" },
        { id: "b", title: "B", task_type: "implementation", isolation: "worktree", override: { harness: "codex" } },
        { id: "c", title: "C", task_type: "implementation", isolation: "worktree", depends_on: ["a"] },
        { id: "d", title: "D", task_type: "implementation", isolation: "worktree" },
      ] });
      const groups = singlePassGroups(plan);
      expect(groups).toEqual([["a", "b", "d"], ["b", "c", "d"]]);
      expectPairwiseConcurrent(plan, groups);
      expect(peerWarnings(plan).filter((warning) => warning.startsWith("peer_single_pass")).every((warning) => warning.includes("nothing reviews them")))
        .toBe(true);
    });
  });
});

describe("stage-3 review fixes: peer diagnostics scale, share one baseline and render each tag once", () => {
  const FAST_PREVIEW_MS = 500;
  const ROW_COUNT = 192;
  const pad = (index: number): string => String(index + 1).padStart(3, "0");
  const groupsOf = (plan: PlanPreviewResult, tag: "peer_route_skew" | "peer_single_pass"): string[][] => peerWarnings(plan).flatMap((warning) => {
    const match = tag === "peer_route_skew"
      ? /^peer_route_skew — concurrent \S+ subtasks (.+?) run on different models/.exec(warning)
      : /^peer_single_pass — \d+ parallel \S+ subtasks \((.+?)\)/.exec(warning);
    return match ? [match[1].split(", ")] : [];
  });
  const timed = (input: Omit<BuildPlanPreviewInput, "config">): { plan: PlanPreviewResult; elapsed: number } => {
    const started = performance.now();
    const plan = preview(input);
    return { plan, elapsed: performance.now() - started };
  };
  const writer = (id: string, overridden: boolean, extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput => ({
    id, title: `Writer ${id}`, task_type: "implementation", isolation: "worktree", ...(overridden ? { override: { harness: "codex" } } : {}), ...extra,
  });

  it(`${ROW_COUNT} independent mixed-route writers preview well under ${FAST_PREVIEW_MS}ms as one group per diagnostic`, () => {
    const subtasks = Array.from({ length: ROW_COUNT }, (_, index) => writer(`w${pad(index)}`, index % 2 === 1));
    const { plan, elapsed } = timed({ subtasks });
    expect(new Set(plan.items.map((entry) => entry.model)).size).toBe(2);
    expect(elapsed).toBeLessThan(FAST_PREVIEW_MS);
    const ids = subtasks.map((entry) => entry.id);
    expect(groupsOf(plan, "peer_single_pass")).toEqual([ids]);
    expect(groupsOf(plan, "peer_route_skew")).toEqual([ids]);
  });

  it(`${ROW_COUNT / 2} parallel two-step mixed-route writer chains preview well under ${FAST_PREVIEW_MS}ms and cover every row in 2 groups`, () => {
    const chains = ROW_COUNT / 2;
    const subtasks = Array.from({ length: chains }, (_, index) => [
      writer(`a${pad(index)}`, false), writer(`b${pad(index)}`, true, { depends_on: [`a${pad(index)}`] }),
    ]).flat();
    const { plan, elapsed } = timed({ subtasks });
    expect(elapsed).toBeLessThan(FAST_PREVIEW_MS);
    const allIds = new Set(subtasks.map((entry) => entry.id));
    for (const tag of ["peer_single_pass", "peer_route_skew"] as const) {
      const groups = groupsOf(plan, tag);
      expect(groups, tag).toHaveLength(2);
      expect(new Set(groups.flat()), tag).toEqual(allIds);
      // A chain contributes one step to a concurrent group, so each group holds exactly one step of every chain.
      for (const group of groups) {
        expect(group, tag).toHaveLength(chains);
        expect(new Set(group.map((id) => id.slice(1))).size, tag).toBe(chains);
      }
    }
  });

  it("peer_route_skew reports one warning per unpinned baseline, never one warning merging two baselines", () => {
    const researchModel = poolPick("research").model;
    const plan = preview({ cwd: "/tmp", subtasks: [
      { id: "logs_a", title: "Read logs A", task_type: "research", requires: { shell: "readonly" }, override: { model: "claude-opus-5-5" } },
      { id: "logs_b", title: "Read logs B", task_type: "research", requires: { shell: "readonly" } },
      { id: "docs_a", title: "Read docs A", task_type: "research", override: { model: "claude-opus-5-5" } },
      { id: "docs_b", title: "Read docs B", task_type: "research" },
    ] });
    // Two baselines: the requires rows route away from the pool's plain pick, the plain rows stay on it.
    expect(item(plan, "docs_b").model).toBe(researchModel);
    expect(item(plan, "logs_b").model).not.toBe(researchModel);
    expect(item(plan, "logs_b").model).not.toBe("claude-opus-5-5");
    expect(groupsOf(plan, "peer_route_skew")).toEqual([["logs_a", "logs_b"], ["docs_a", "docs_b"]]);
  });

  it("reversing the declaration order of two equivalent fan-ins names the same canonical fan-in", () => {
    const peers: PlanSubtaskInput[] = ["p1", "p2", "p3"].map((id) => ({ id, title: `Peer ${id}`, task_type: "architecture", mode: "readonly" }));
    const fanIn = (id: string): PlanSubtaskInput => ({ id, title: `Merge ${id}`, task_type: "review", mode: "readonly", depends_on: ["p1", "p2", "p3"] });
    const singlePass = (fanIns: PlanSubtaskInput[]): string[] =>
      peerWarnings(preview({ subtasks: [...peers, ...fanIns] })).filter((warning) => warning.startsWith("peer_single_pass"));
    const forward = singlePass([fanIn("merge_a"), fanIn("merge_b")]);
    const reversed = singlePass([fanIn("merge_b"), fanIn("merge_a")]);
    expect(forward).toEqual([expect.stringMatching(/^peer_single_pass — 3 parallel architecture subtasks \(p1, p2, p3\) .* all feed merge_a;/)]);
    expect(reversed).toEqual(forward);
    // Distinct Unicode IDs that collate equally under localeCompare still get a total, declaration-order-independent order.
    const nfd = "cafe\u0301";
    const nfc = "caf\u00e9";
    expect(nfd).not.toBe(nfc);
    expect(nfd.localeCompare(nfc)).toBe(0);
    const unicodeForward = singlePass([fanIn(nfd), fanIn(nfc)]);
    const unicodeReversed = singlePass([fanIn(nfc), fanIn(nfd)]);
    expect(unicodeForward).toEqual([expect.stringMatching(new RegExp(`all feed ${nfd};`))]);
    expect(unicodeReversed).toEqual(unicodeForward);
  });

  it("overlapping groups (a -> c next to independent b and d) render each peer tag once per markdown_table row", () => {
    const plan = preview({ subtasks: [
      writer("a", false), writer("b", true), writer("c", false, { depends_on: ["a"] }), writer("d", false),
    ] });
    expect(groupsOf(plan, "peer_route_skew")).toEqual([["a", "b", "d"], ["b", "c", "d"]]);
    expect(groupsOf(plan, "peer_single_pass")).toEqual([["a", "b", "d"], ["b", "c", "d"]]);
    for (const id of ["a", "b", "c", "d"]) {
      const row = plan.markdown_table.split("\n").find((line) => line.includes(`Writer ${id} |`))!;
      expect(row, id).toBeDefined();
      for (const tag of ["peer_route_skew", "peer_single_pass"]) expect(row.split(`⚠ ${tag}`).length - 1, `${id} ${tag}`).toBe(1);
    }
  });
});

describe("stage-3 review fixes: unified stage prompts list each acceptance criterion once and cut the request truthfully", () => {
  const STORED_PROMPT_CAP = 65_536;
  const DELIVERABLE_PROMPT_BYTES = 31_000;
  const CRITERIA_PER_DELIVERABLE = 4;
  const CRITERION_BYTES = 300;
  const ENTRY_HAS_FULL_REQUEST = "the entry subtask's stored prompt has the full request";
  const LIMIT_CUT_NOTE = "[... cut to fit the stored-prompt size limit]";
  const criteria = (id: string): string[] => Array.from({ length: CRITERIA_PER_DELIVERABLE }, (_unused, index) =>
    `${id}-criterion-${index + 1} `.padEnd(CRITERION_BYTES, "c"));
  const deliverables: WorkflowDeliverable[] = ["d1", "d2"].map((id) => ({
    id, title: `Deliverable ${id}`, prompt: `${id.toUpperCase()}-DETAILS `.padEnd(DELIVERABLE_PROMPT_BYTES, "x"), acceptance: criteria(id),
  }));
  const shared = "Shared research context. ".padEnd(STORED_PROMPT_CAP, "s");
  const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  it("the reviewer's fixture: 2 x 31,000-byte deliverables with 1,200 bytes of criteria each and a 65,536-byte shared prompt", () => {
    expect(deliverables.map((entry) => Buffer.byteLength(entry.prompt!, "utf8"))).toEqual([DELIVERABLE_PROMPT_BYTES, DELIVERABLE_PROMPT_BYTES]);
    expect(deliverables.map((entry) => Buffer.byteLength(entry.acceptance!.join(""), "utf8"))).toEqual([1_200, 1_200]);
    expect(Buffer.byteLength(shared, "utf8")).toBe(STORED_PROMPT_CAP);
  });

  it("unified research_review with coherence fits every stage under the cap, lists each criterion once, and never claims the cut entry is full", () => {
    const plan = preview({ workflow: {
      kind: "research_review", layout: "unified", coherence: true, title: "Near limit", prompt: shared, deliverables,
    } });
    expect(plan.items.map((entry) => entry.id)).toEqual(["research", "verify", "coherence"]);
    for (const id of ["research", "verify", "coherence"]) {
      const prompt = item(plan, id).prompt!;
      expect(Buffer.byteLength(prompt, "utf8"), id).toBeLessThanOrEqual(STORED_PROMPT_CAP);
      for (const entry of deliverables) {
        expect(prompt, `${id} / ${entry.id}`).toContain(`## Deliverable ${entry.id}: ${entry.title}\n${entry.prompt}`);
        for (const criterion of entry.acceptance!) expect(occurrences(prompt, criterion), `${id} / ${criterion.slice(0, 16)}`).toBe(1);
      }
      expect(prompt, id).not.toContain(ENTRY_HAS_FULL_REQUEST);
    }
    // The entry itself had to cut the shared prompt, so later stages say the request was cut to the limit.
    expect(item(plan, "research").prompt).toContain("… [truncated]");
    for (const id of ["verify", "coherence"]) {
      const prompt = item(plan, id).prompt!;
      expect(prompt, id).toContain("Acceptance criteria: each deliverable's Acceptance criteria listed above.");
      if (prompt.includes("Original request:")) expect(prompt, id).toContain(LIMIT_CUT_NOTE);
    }
  });

  it("keeps the pointer to the entry's full request when only the stage excerpt was cut", () => {
    const plan = preview({ workflow: {
      kind: "research_review", layout: "unified", coherence: true, title: "Fits", prompt: "Shared ask. ".padEnd(5_000, "s"), deliverables: MONITORS,
    } });
    for (const id of ["verify", "coherence"]) {
      expect(item(plan, id).prompt, id).toContain(`[... cut; ${ENTRY_HAS_FULL_REQUEST}]`);
      expect(item(plan, id).prompt, id).not.toContain(LIMIT_CUT_NOTE);
    }
  });
});

describe("peer parity across deliverables", () => {
  const stages = (plan: PlanPreviewResult, stage: "research" | "verify") =>
    plan.items.filter((entry) => entry.id.endsWith(`.${stage}`));
  const routeOf = (entry: { harness: string; model: string; effort: string }) => `${entry.harness}/${entry.model}@${entry.effort}`;

  it("routes every peer deliverable's stage through one pool pick and persists the shared peer_group", () => {
    const plan = preview({ workflow: { kind: "research_review", deliverables: MONITORS } });
    for (const stage of ["research", "verify"] as const) {
      const rows = stages(plan, stage);
      expect(rows).toHaveLength(MONITORS.length);
      expect(new Set(rows.map(routeOf)).size, stage).toBe(1);
      expect(rows.every((entry) => entry.selection_source === "pool" && entry.peer_group === stage), stage).toBe(true);
    }
    expect(item(plan, "coherence").peer_group).toBeUndefined();
    expect(peerWarnings(plan)).toEqual([]);
    const record = buildPersistedPlanRecord(plan);
    expect(Object.values(record.nodes).map((node) => [node.id, node.peer_group])).toEqual(plan.items.map((entry) => [entry.id, entry.peer_group]));
  });

  it("holds the same parity when routes[role] pins the stages, recorded as route selections", () => {
    const routes = { research: { model: "claude-opus-5-5", effort: "high" }, second_opinion: { model: "gpt-6.2-sol" } };
    const plan = preview({ routes, workflow: { kind: "research_review", deliverables: MONITORS } });
    for (const [stage, model] of [["research", "claude-opus-5-5"], ["verify", "gpt-6.2-sol"]] as const) {
      const rows = stages(plan, stage);
      expect(new Set(rows.map(routeOf)).size, stage).toBe(1);
      expect(rows.every((entry) => entry.model === model && entry.selection_source === "route" && entry.peer_group === stage), stage).toBe(true);
    }
    expect(peerWarnings(plan)).toEqual([]);
  });

  it("still refuses a per-deliverable harness, model, effort or override, whatever routes say", () => {
    const routes = { research: { model: "claude-opus-5-5" } };
    for (const key of ["harness", "model", "effort", "override"] as const) {
      const value = key === "override" ? { model: "gpt-6.2-sol" } : key === "effort" ? "low" : key === "harness" ? "codex" : "gpt-6.2-sol";
      const error = planError(() => preview({ routes, workflow: { kind: "research_review", deliverables: [{ ...MONITORS[0], [key]: value }, MONITORS[1]] } }));
      expect(error.structured.code, key).toBe("INVALID_INPUT");
      expect(error.message, key).toMatch(/share one role routing/);
      expect(error.structured.details, key).toMatchObject({ field: `workflow.deliverables[0].${key}` });
    }
  });
});
