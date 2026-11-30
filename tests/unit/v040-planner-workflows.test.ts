import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import { inferVendorFamily } from "../../src/roles/registry.js";
import {
  COMPLEXITY_EXEMPT_ROLES, DEFAULT_MODEL_LATENCY, PlanPreviewError, buildPlanPreview, matchesScope, scopesOverlap, pickStrictIndependentAlternatives, suggestRuntimeAlternatives,
  type PlanPreviewItem, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import {
  WorkflowSpecError, buildDeltaReviewSubtasks, computeWorkflowFloor, expandWorkflow, type WorkflowSpec,
} from "../../src/planner/workflows.js";
import type { HarnessHealth } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");

function loadConfig(): ConfigSnapshot {
  return structuredClone(new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load());
}

function onlyModels(...enabled: string[]): ConfigSnapshot {
  const config = loadConfig();
  for (const [id, model] of Object.entries(config.models)) model.enabled = enabled.includes(id);
  return config;
}

function health(harness: string, fields: Partial<HarnessHealth> = {}): HarnessHealth {
  return {
    harness, driver: harness as HarnessHealth["driver"], enabled: true, installed: true, auth_status: "ready",
    security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: FRESH_DATE.toISOString(), ...fields,
  };
}

function planError(run: () => unknown): PlanPreviewError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlanPreviewError);
    return error as PlanPreviewError;
  }
  throw new Error("expected the call to throw");
}

const item = (plan: { items: PlanPreviewItem[] }, id: string): PlanPreviewItem => {
  const found = plan.items.find((entry) => entry.id === id);
  if (!found) throw new Error(`no item ${id}`);
  return found;
};

const SMALL = { title: "Add retries", prompt: "Retry failed uploads", scope: ["src/net/upload.ts"], acceptance: ["retries 3 times"] } as const;
const spec = (kind: WorkflowSpec["kind"], fields: Partial<WorkflowSpec> = {}): WorkflowSpec =>
  ({ kind, ...SMALL, scope: [...SMALL.scope], acceptance: [...SMALL.acceptance], ...fields });

describe("workflow review_mode and tier: backward compatibility", () => {
  it("expands two_stage_review and spec_driven without tier or review_mode exactly as sequential, with no policy", () => {
    for (const kind of ["two_stage_review", "spec_driven"] as const) {
      const plain = expandWorkflow(spec(kind));
      const sequential = expandWorkflow(spec(kind, { review_mode: "sequential", tier: "high_stakes" }));
      expect(plain.policy).toBeUndefined();
      expect(Object.hasOwn(plain, "policy")).toBe(false);
      expect(JSON.stringify(sequential.subtasks)).toBe(JSON.stringify(plain.subtasks));
    }
    const nodes = expandWorkflow(spec("two_stage_review")).subtasks;
    expect(nodes.map((node) => [node.id, node.depends_on, node.inputs])).toEqual([
      ["author", undefined, undefined],
      ["spec_review", ["author"], [{ from: "author", part: "diff" }]],
      ["code_review", ["spec_review"], [{ from: "author", part: "diff" }, { from: "spec_review", part: "structured" }]],
    ]);
  });

  it("keeps the sequential ui_review behind the spec review", () => {
    const nodes = expandWorkflow(spec("two_stage_review", { author_task_type: "ui" })).subtasks;
    expect(nodes.find((node) => node.id === "ui_review")?.depends_on).toEqual(["spec_review"]);
  });
});

describe("workflow review_mode", () => {
  it("parallel: spec_review and code_review both depend only on the author and read its diff", () => {
    const { subtasks, policy } = expandWorkflow(spec("two_stage_review", { tier: "standard", review_mode: "parallel" }));
    const byId = new Map(subtasks.map((node) => [node.id, node]));
    for (const id of ["spec_review", "code_review"]) {
      expect(byId.get(id)).toMatchObject({ depends_on: ["author"], cwd_from: "author", inputs: [{ from: "author", part: "diff" }], mode: "readonly", output: "verdict" });
    }
    expect(byId.get("code_review")?.prompt).toContain("A separate reviewer checks spec compliance at the same time");
    expect(byId.get("code_review")?.prompt).not.toContain("spec compliance review's verdict");
    expect(policy).toMatchObject({ tier: "standard", review_mode: "parallel", repair_allowance: 2 });
  });

  it("parallel puts the reviewers (and a ui_review) in one wave after the author", () => {
    const plan = buildPlanPreview({
      config: loadConfig(), workflow: spec("two_stage_review", { author_task_type: "ui", tier: "standard" }),
    });
    expect(plan.waves).toEqual([["author"], ["spec_review", "code_review", "ui_review"]]);
  });

  it("unified: one cross-vendor review node covers spec and code in a single pass", () => {
    const { subtasks, policy } = expandWorkflow(spec("spec_driven", { review_mode: "unified" }));
    expect(subtasks.map((node) => node.id)).toEqual(["spec", "spec_critic", "implement", "unified_review"]);
    expect(subtasks[3]).toMatchObject({
      task_type: "review", mode: "readonly", output: "verdict", depends_on: ["implement"], cwd_from: "implement",
      inputs: [{ from: "implement", part: "diff" }], acceptance: ["retries 3 times"],
    });
    expect(subtasks[3].prompt).toContain("spec compliance");
    expect(subtasks[3].prompt).toContain("code quality");
    expect(policy).toMatchObject({ tier: "fast", floor: "fast", review_mode: "unified", repair_allowance: 1 });
  });

  it("namespaces the parallel reviewers of each deliverable", () => {
    const { subtasks } = expandWorkflow(spec("two_stage_review", {
      tier: "standard", review_mode: "parallel", coherence: false,
      deliverables: [{ id: "a", title: "Part A" }, { id: "b", title: "Part B" }],
    }));
    expect(subtasks.find((node) => node.id === "a.code_review")).toMatchObject({ depends_on: ["a.author"], cwd_from: "a.author" });
    expect(subtasks.find((node) => node.id === "b.spec_review")).toMatchObject({ depends_on: ["b.author"], cwd_from: "b.author" });
  });
});

describe("workflow tier floor", () => {
  it.each([
    ["src/config/schema.ts", "high_stakes"],
    ["src/runtime/guard.ts", "high_stakes"],
    ["src/adapters/mcp-policy.ts", "high_stakes"],
    ["src/runtime/integrate.ts", "high_stakes"],
    ["src/mcp/tools.ts", "high_stakes"],
    ["src/mcp/server.ts", "high_stakes"],
    ["src/mcp/handlers/jobs.ts", "high_stakes"],
    ["src/*/server.ts", "high_stakes"],
    ["src/*/tools.ts", "high_stakes"],
    ["src/m*/tools.ts", "high_stakes"],
    ["src/{cli,mcp}/*.ts", "high_stakes"],
    ["**/server.ts", "high_stakes"],
    ["src/**/input.ts", "high_stakes"],
    ["src/*/*.ts", "high_stakes"],
    ["src/*/worktree.ts", "high_stakes"],
    ["src/*/guard.ts", "high_stakes"],
    ["src/*/mcp-policy.ts", "high_stakes"],
    // A new file below a protected directory is as protected as an existing one: the glob can create src/mcp/nothing-here.ts.
    ["src/*/nothing-here.ts", "high_stakes"],
    ["src/net*/nothing-here.ts", "standard"],
    // Case-sensitive like matchesScope: [!M] excludes "M" only, so it still matches the real, lowercase src/mcp.
    ["src/[!M]cp/server.ts", "high_stakes"],
    ["src/[^M]cp/server.ts", "high_stakes"],
    ["src/[!m]cp/server.ts", "standard"],
    ["src/m*/preview-budget.ts", "high_stakes"],
    ["src/m?p/preview-budget.ts", "high_stakes"],
    ["src/{m,x}cp/preview-budget.ts", "high_stakes"],
    ["src/[a-z]*/brand-new.ts", "high_stakes"],
    ["**/preview-budget.ts", "high_stakes"],
    ["src/m*", "high_stakes"],
    ["src/config/sch*.json", "high_stakes"],
    ["src/runtime/worktree-*.ts", "high_stakes"],
    ["src/mcp/**", "high_stakes"],
    ["src/mcp", "high_stakes"],
    ["src/types.ts", "high_stakes"],
    ["src/runtime/runner.ts", "high_stakes"],
    ["src/runtime/*", "high_stakes"],
    ["src/runtime/**/*.ts", "high_stakes"],
    ["src/runtime", "high_stakes"],
    ["src/**", "high_stakes"],
    ["src", "high_stakes"],
    [".", "high_stakes"],
    ["src/config/*.ts", "high_stakes"],
    ["src/{runtime,net}/**", "high_stakes"],
    ["src/auth/**", "high_stakes"],
    ["src/planner/*.ts", "standard"],
    ["src/**/*.test.ts", "high_stakes"],
    ["src/planner/**/*.test.ts", "standard"],
    ["tests/**", "standard"],
    ["src/auth/session.ts", "high_stakes"],
    ["db/migrations/001_init.sql", "high_stakes"],
    ["src/security/policy.ts", "high_stakes"],
    ["tests/unit/auth.test.ts", "fast"],
    ["docs/security.md", "fast"],
    ["src/net/upload.ts", "fast"],
    ["src/net/**", "standard"],
    ["src/net", "standard"],
  ])("scope %s needs at least %s", (path, floor) => {
    expect(computeWorkflowFloor({ kind: "two_stage_review", scope: [path] }).floor).toBe(floor);
  });

  it("computes the floor from the subject, the author role and the number of scope paths", () => {
    expect(computeWorkflowFloor({ kind: "two_stage_review", title: "Harden the sandbox" })).toMatchObject({ floor: "high_stakes" });
    expect(computeWorkflowFloor({ kind: "two_stage_review", title: "Add a database migration" }).floor).toBe("high_stakes");
    expect(computeWorkflowFloor({ kind: "two_stage_review", title: "Rewrite the author bio" }).floor).toBe("fast");
    expect(computeWorkflowFloor({ kind: "two_stage_review", author_task_type: "security" }).floor).toBe("high_stakes");
    expect(computeWorkflowFloor({ kind: "two_stage_review", author_task_type: "deep_refactor" }).floor).toBe("standard");
    expect(computeWorkflowFloor({ kind: "two_stage_review", scope: ["a.ts", "b.ts", "c.ts"] })).toMatchObject({ floor: "standard" });
    expect(computeWorkflowFloor({ kind: "two_stage_review", scope: ["a.ts", "b.ts"] }).floor).toBe("fast");
  });

  it("ignores the prompt text: only scope, subject and author role decide", () => {
    expect(computeWorkflowFloor({ kind: "two_stage_review", prompt: "rework the sandbox and auth migration", scope: ["src/a.ts"] }).floor).toBe("fast");
  });

  it("refuses a tier below the floor with INVALID_INPUT naming the floor and the reason", () => {
    const error = planError(() => buildPlanPreview({
      config: loadConfig(), workflow: spec("two_stage_review", { scope: ["src/config/schema.ts"], tier: "fast" }),
    }));
    expect(error.structured.code).toBe("INVALID_INPUT");
    expect(error.message).toContain('"high_stakes"');
    expect(error.message).toContain("src/config/schema.ts");
    expect(error.structured.details).toMatchObject({ field: "workflow.tier", tier: "fast", floor: "high_stakes" });
    expect(() => expandWorkflow(spec("spec_driven", { scope: ["a.ts", "b.ts", "c.ts"], tier: "fast" }))).toThrow(WorkflowSpecError);
    expect(() => expandWorkflow(spec("spec_driven", { scope: ["a.ts", "b.ts", "c.ts"], tier: "standard" }))).not.toThrow();
  });

  it.each(["src/types.ts", "src/runtime/runner.ts", "src/mcp/**", "src/mcp/server.ts", "src/*/server.ts", "src/*/tools.ts", "src/**", "src/config/schema.ts",
    "src/[!M]cp/server.ts", "src/m*/preview-budget.ts"])(
    "refuses a fast or standard tier on the contract/runtime scope %s with INVALID_INPUT", (scope) => {
      for (const tier of ["fast", "standard"] as const) {
        const error = planError(() => buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { scope: [scope], tier }) }));
        expect(error.structured.code, `${scope}/${tier}`).toBe("INVALID_INPUT");
        expect(error.structured.details).toMatchObject({ field: "workflow.tier", tier, floor: "high_stakes" });
      }
    });

  it.each(["src/[!M]cp/server.ts", "src/m*/preview-budget.ts"])(
    "refuses a standard tier with a parallel review on %s: it reaches the protected src/mcp subtree", (scope) => {
      const error = planError(() => buildPlanPreview({
        config: loadConfig(), workflow: spec("two_stage_review", { scope: [scope], tier: "standard", review_mode: "parallel" }),
      }));
      expect(error.structured.code).toBe("INVALID_INPUT");
      expect(error.structured.details).toMatchObject({ field: "workflow.tier", tier: "standard", floor: "high_stakes" });
      expect(() => expandWorkflow(spec("two_stage_review", { scope: [scope], tier: "high_stakes", review_mode: "sequential" }))).not.toThrow();
    });

  it("refuses a unified review when the tier is not fast, and names the floor when that is why", () => {
    const error = planError(() => buildPlanPreview({
      config: loadConfig(), workflow: spec("two_stage_review", { scope: ["src/runtime/integrate.ts"], review_mode: "unified" }),
    }));
    expect(error.structured.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("fast tier only");
    expect(error.message).toContain('"high_stakes"');
    expect(() => expandWorkflow(spec("two_stage_review", { tier: "standard", review_mode: "unified" }))).toThrow(/fast tier only/);
  });

  it.each([
    ["fast", "unified", 1, ["author", "unified_review"]],
    ["standard", "parallel", 2, ["author", "spec_review", "code_review"]],
    ["high_stakes", "sequential", 2, ["author", "spec_review", "code_review"]],
  ] as const)("tier %s defaults to review_mode %s with %i repair(s)", (tier, mode, repairs, ids) => {
    const expansion = expandWorkflow(spec("two_stage_review", { tier }));
    expect(expansion.policy).toMatchObject({ tier, review_mode: mode, repair_allowance: repairs });
    expect(expansion.subtasks.map((node) => node.id)).toEqual(ids);
  });

  it("uses the floor as the tier when only review_mode is given, and records the floor reasons", () => {
    const { policy } = expandWorkflow(spec("two_stage_review", { scope: ["src/runtime/guard.ts"], review_mode: "sequential" }));
    expect(policy).toMatchObject({ tier: "high_stakes", floor: "high_stakes", review_mode: "sequential", repair_allowance: 2 });
    expect(policy?.floor_reasons.join(" ")).toContain("src/runtime/guard.ts");
  });

  it("keeps the spec approval gate on high_stakes: parallel and unified reviews are refused with INVALID_INPUT", () => {
    for (const reviewMode of ["parallel", "unified"] as const) {
      for (const fields of [{ tier: "high_stakes" as const }, { scope: ["src/runtime/guard.ts"] }]) {
        const error = planError(() => buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { ...fields, review_mode: reviewMode }) }));
        expect(error.structured.code, `${reviewMode} ${JSON.stringify(fields)}`).toBe("INVALID_INPUT");
        expect(error.structured.details).toMatchObject({ field: "workflow.review_mode", review_mode: reviewMode, tier: "high_stakes" });
      }
    }
    const sequential = expandWorkflow(spec("two_stage_review", { tier: "high_stakes", review_mode: "sequential" }));
    expect(sequential.subtasks.find((node) => node.id === "code_review")?.depends_on).toEqual(["spec_review"]);
  });

  it("advertises repair allowances that fit defaults.max_review_rounds (1 initial review + repairs <= 3 rounds)", () => {
    const rounds = loadConfig().defaults.max_review_rounds ?? 3;
    for (const tier of ["fast", "standard", "high_stakes"] as const) {
      const allowance = expandWorkflow(spec("two_stage_review", { tier, review_mode: tier === "high_stakes" ? "sequential" : undefined })).policy!.repair_allowance;
      expect(1 + allowance, tier).toBeLessThanOrEqual(rounds);
    }
    expect(expandWorkflow(spec("two_stage_review", { tier: "high_stakes" })).policy!.repair_allowance).toBe(2);
  });

  it("routes the unified reviewer to a vendor independent of its author", () => {
    const config = loadConfig();
    const plan = buildPlanPreview({ config, workflow: spec("two_stage_review", { author_task_type: "frontend", tier: "fast" }) });
    const vendor = (id: string): string => config.models[item(plan, id).model].vendor_family ?? item(plan, id).harness;
    expect(item(plan, "unified_review").model).toBeDefined();
    expect(vendor("unified_review")).not.toBe(vendor("author"));
    expect(item(plan, "unified_review").warnings.some((warning) => /same vendor|self-review/i.test(warning))).toBe(false);
  });

  it("surfaces the policy on the preview result only when a tier or review_mode was asked for", () => {
    const config = loadConfig();
    expect(buildPlanPreview({ config, workflow: spec("two_stage_review") }).workflow_policy).toBeUndefined();
    expect(buildPlanPreview({ config, workflow: spec("two_stage_review", { tier: "fast" }) }).workflow_policy)
      .toMatchObject({ tier: "fast", floor: "fast", review_mode: "unified", repair_allowance: 1 });
  });

  it("validates the enums and the workflow kinds that take them", () => {
    expect(() => expandWorkflow(spec("two_stage_review", { tier: "huge" as never }))).toThrow(/workflow\.tier must be one of/);
    expect(() => expandWorkflow(spec("two_stage_review", { review_mode: "serial" as never }))).toThrow(/workflow\.review_mode must be one of/);
    for (const kind of ["tournament", "design_consult", "ultraplan", "research_review"] as const) {
      expect(() => expandWorkflow(spec(kind, { tier: "fast" }))).toThrow(/applies only to two_stage_review and spec_driven/);
      expect(() => expandWorkflow(spec(kind, { review_mode: "parallel" }))).toThrow(/applies only to two_stage_review and spec_driven/);
    }
  });
});

describe("delta review helper", () => {
  it("builds a spec and a code delta review that carry the prior verdicts and the repair diff", () => {
    const nodes = buildDeltaReviewSubtasks({
      repair_id: "author", prior_review_ids: ["spec_review", "code_review"], round: 2, repair_scope: ["src/net/upload.ts"], title: "Add retries",
    });
    expect(nodes.map((node) => node.id)).toEqual(["spec_review_r2", "code_review_r2"]);
    expect(nodes[0]).toMatchObject({
      task_type: "spec_review", mode: "readonly", output: "verdict", depends_on: ["author"], cwd_from: "author", scope: ["src/net/upload.ts"],
      inputs: [{ from: "author", part: "diff" }, { from: "spec_review", part: "structured" }, { from: "code_review", part: "structured" }],
    });
    expect(nodes[0].title).toBe("Spec delta review (round 2): Add retries");
    expect(nodes[0].prompt).toContain("delta re-review");
    expect(nodes[0].prompt).toContain("src/net/upload.ts");
    expect(nodes[1]).toMatchObject({ task_type: "review", depends_on: ["spec_review_r2"] });
    expect(nodes[1].inputs).toContainEqual({ from: "spec_review_r2", part: "structured" });
  });

  it("mirrors the first round's review_mode", () => {
    const parallel = buildDeltaReviewSubtasks({ repair_id: "r", prior_review_ids: ["p"], round: 3, review_mode: "parallel" });
    expect(parallel.map((node) => node.depends_on)).toEqual([["r"], ["r"]]);
    const unified = buildDeltaReviewSubtasks({ repair_id: "r", prior_review_ids: ["p"], round: 2, review_mode: "unified", id_prefix: "d1" });
    expect(unified.map((node) => node.id)).toEqual(["d1.unified_review_r2"]);
    expect(unified[0]).toMatchObject({ task_type: "review", output: "verdict" });
  });

  it("rejects malformed input with INVALID_INPUT", () => {
    for (const bad of [
      { repair_id: "", prior_review_ids: ["p"], round: 2 },
      { repair_id: "r", prior_review_ids: [], round: 2 },
      { repair_id: "r", prior_review_ids: ["p"], round: 1 },
      { repair_id: "r", prior_review_ids: ["p"], round: 2, review_mode: "x" as never },
    ]) {
      try {
        buildDeltaReviewSubtasks(bad);
        throw new Error("expected a throw");
      } catch (error) {
        expect(error).toBeInstanceOf(WorkflowSpecError);
        expect((error as WorkflowSpecError).code).toBe("INVALID_INPUT");
      }
    }
  });

  it("produces nodes the planner accepts as extra subtasks of a repaired plan", () => {
    const config = loadConfig();
    const delta = buildDeltaReviewSubtasks({ repair_id: "author", prior_review_ids: ["spec_review", "code_review"], round: 2 });
    const plan = buildPlanPreview({ config, workflow: spec("two_stage_review", { tier: "high_stakes" }), subtasks: delta });
    expect(plan.items.map((entry) => entry.id)).toContain("code_review_r2");
    expect(item(plan, "spec_review_r2").cwd_from).toBe("author");
  });
});

describe("subtask complexity", () => {
  const config = loadConfig();
  const subtask = (task_type: string, extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput => ({ id: "t", title: "t", task_type, ...extra });
  const route = (input: PlanSubtaskInput, cfg = config) => item(buildPlanPreview({ config: cfg, subtasks: [input] }), input.id);

  it("standard (or omitted) routes byte-identically to today", () => {
    for (const role of Object.keys(config.presets.balanced.roles)) {
      const plain = JSON.stringify(route(subtask(role)));
      expect(JSON.stringify(route(subtask(role, { complexity: "standard" })))).toBe(plain);
    }
  });

  it("rejects an unknown complexity", () => {
    expect(planError(() => route(subtask("implementation", { complexity: "huge" as never }))).message).toMatch(/complexity must be one of fast, standard, deep/);
  });

  it("uses the preset's effort_tiers route for fast and deep, recorded as a preset selection", () => {
    const tiered = loadConfig();
    tiered.presets.balanced.effort_tiers = {
      implementation: { fast: { model: "claude-haiku-5-5", effort: "low" }, deep: { effort: "xhigh" } },
    };
    expect(route(subtask("implementation", { complexity: "fast" }), tiered)).toMatchObject({
      model: "claude-haiku-5-5", effort: "low", selection_source: "preset",
    });
    expect(route(subtask("implementation", { complexity: "deep" }), tiered)).toMatchObject({
      model: "claude-sonnet-5-5", effort: "xhigh", selection_source: "preset",
    });
    expect(route(subtask("implementation"), tiered)).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", selection_source: "preset" });
  });

  it("falls back to a built-in effort shift without effort_tiers: fast never raises, deep never lowers", () => {
    expect(route(subtask("implementation", { complexity: "fast" }))).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium", selection_source: "fallback" });
    expect(route(subtask("codebase_qa", { complexity: "deep" }))).toMatchObject({ model: "claude-opus-5-5", effort: "high", selection_source: "fallback" });
    expect(route(subtask("codebase_qa", { complexity: "fast" }))).toMatchObject({ effort: "medium", selection_source: "preset" });
    expect(route(subtask("implementation", { complexity: "deep" }))).toMatchObject({ effort: "high", selection_source: "preset" });
    expect(route(subtask("repo_recon", { complexity: "fast" }))).toMatchObject({ effort: "low", selection_source: "preset" });
  });

  it("never down-tiers review, spec_review, security or judge, even with an effort_tiers entry", () => {
    expect([...COMPLEXITY_EXEMPT_ROLES].sort()).toEqual(["judge", "review", "security", "spec_review"]);
    const tiered = loadConfig();
    tiered.presets.balanced.effort_tiers = Object.fromEntries(
      [...COMPLEXITY_EXEMPT_ROLES].map((role) => [role, { fast: { effort: "low" }, deep: { effort: "low" } }]),
    );
    for (const role of [...COMPLEXITY_EXEMPT_ROLES, "security_review", "spec_compliance", "blind_judge"]) {
      for (const complexity of ["fast", "deep"] as const) {
        const plain = route(subtask(role), tiered);
        expect(route(subtask(role, { complexity }), tiered), `${role}/${complexity}`).toMatchObject({
          model: plain.model, effort: plain.effort, selection_source: plain.selection_source,
        });
      }
    }
  });

  it("lets an explicit override.model or override.effort win over complexity", () => {
    expect(route(subtask("implementation", { complexity: "fast", override: { model: "claude-opus-5-5" } }))).toMatchObject({
      model: "claude-opus-5-5", selection_source: "override",
    });
    expect(route(subtask("implementation", { complexity: "fast", override: { effort: "xhigh" } }))).toMatchObject({
      model: "claude-sonnet-5-5", effort: "xhigh", selection_source: "override",
    });
  });

  it("uses the standard route and says so when a tier route cannot be used", () => {
    const broken = loadConfig();
    broken.presets.balanced.effort_tiers = { implementation: { fast: { model: "claude-haiku-5-5", effort: "xhigh" } } };
    const row = route(subtask("implementation", { complexity: "fast" }), broken);
    expect(row).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", selection_source: "preset" });
    expect(row.warnings.join(" ")).toContain("Complexity fast route of role implementation");
  });
});

describe("complexity routing under effort overrides and unavailable routes", () => {
  const route = (config: ConfigSnapshot, subtask: PlanSubtaskInput, extra: Partial<Parameters<typeof buildPlanPreview>[0]> = {}) =>
    item(buildPlanPreview({ config, subtasks: [subtask], ...extra }), subtask.id);
  const impl = (extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput => ({ id: "t", title: "t", task_type: "implementation", ...extra });
  const tieredConfig = (): ConfigSnapshot => {
    const config = loadConfig();
    config.presets.balanced.effort_tiers = { implementation: { fast: { model: "claude-haiku-5-5", effort: "low" } } };
    return config;
  };

  it("honors an effort-only override by keeping the standard model when the fast tier model cannot support that effort", () => {
    const config = tieredConfig();
    expect(config.models["claude-haiku-5-5"].efforts).not.toContain("xhigh");
    const row = route(config, impl({ complexity: "fast", override: { effort: "xhigh" } }));
    expect(row).toMatchObject({ model: "claude-sonnet-5-5", effort: "xhigh", selection_source: "override" });
    // The same override that the tier model does support still takes the lighter route.
    expect(route(config, impl({ complexity: "fast", override: { effort: "low" } }))).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
  });

  it("falls back to the standard route (with its effort) when the tier model is uninstalled, never leaking the tier effort", () => {
    const config = tieredConfig();
    const row = route(config, impl({ complexity: "fast" }), { healthByHarness: { claude: health("claude"), codex: health("codex") } });
    expect(row).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
    const modelHarness = config.models["claude-haiku-5-5"].harness;
    config.models["claude-haiku-5-5"].harness = "codex";
    const moved = route(config, impl({ complexity: "fast" }), {
      healthByHarness: { claude: health("claude"), codex: health("codex", { installed: false }) },
    });
    config.models["claude-haiku-5-5"].harness = modelHarness;
    expect(moved.model).toBe("claude-sonnet-5-5");
    expect(moved.effort).toBe("high");
    expect(moved.selection_source).toBe("preset");
  });

  it("falls back to the standard route when the tier model is excluded or disabled", () => {
    const excluded = route(tieredConfig(), impl({ complexity: "fast" }), { excludeModels: ["claude-haiku-5-5"] });
    expect(excluded).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", selection_source: "preset" });
    const disabled = tieredConfig();
    disabled.models["claude-haiku-5-5"].enabled = false;
    expect(route(disabled, impl({ complexity: "fast" }))).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", selection_source: "preset" });
  });

  it("keeps the preset role's high effort when a disabled or excluded Sonnet falls back to a catalog replacement", () => {
    const disabled = loadConfig();
    disabled.models["claude-sonnet-5-5"].enabled = false;
    const excluded = loadConfig();
    for (const [config, extra] of [[disabled, {}], [excluded, { excludeModels: ["claude-sonnet-5-5"] }]] as const) {
      const row = route(config, impl(), extra);
      expect(row.model, "replacement").not.toBe("claude-sonnet-5-5");
      expect(row.selection_source).toBe("catalog_match");
      expect(config.models[row.model].efforts).toContain("high");
      expect(row.effort).toBe("high");
    }
  });

  it("does not carry the preset effort onto a replacement that cannot support it", () => {
    const config = loadConfig();
    config.models["claude-sonnet-5-5"].enabled = false;
    for (const [id, model] of Object.entries(config.models)) if (id !== "gpt-6.2-sol") model.enabled = id === "gpt-6.2-sol";
    config.models["gpt-6.2-sol"].efforts = ["low", "medium"];
    config.models["gpt-6.2-sol"].default_effort = "medium";
    expect(route(config, impl())).toMatchObject({ model: "gpt-6.2-sol", effort: "medium", selection_source: "catalog_match" });
  });

  it("checks availability before the built-in complexity shift: an offline primary's replacement keeps the preset effort", () => {
    const config = onlyModels("claude-sonnet-5-5", "gpt-6.2-sol");
    expect(config.presets.balanced.effort_tiers).toBeUndefined();
    expect(config.models["gpt-6.2-sol"].efforts).toContain("high");
    const offline = { claude: health("claude", { installed: false }), codex: health("codex") };
    const standard = route(config, impl(), { healthByHarness: offline });
    expect(standard).toMatchObject({ model: "gpt-6.2-sol", effort: "high", selection_source: "catalog_match" });
    // Fast on the unavailable Sonnet route must not leak the shifted medium onto Sol.
    expect(route(config, impl({ complexity: "fast" }), { healthByHarness: offline })).toMatchObject({ model: "gpt-6.2-sol", effort: "high", selection_source: "catalog_match" });
    expect(route(config, impl({ complexity: "fast" }), { healthByHarness: { ...offline, claude: health("claude", { auth_status: "unauthenticated" }) } }))
      .toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
    expect(route(config, impl({ complexity: "fast" }), { excludeModels: ["claude-sonnet-5-5"] })).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
    // Control: with the primary available the same request still takes the shifted route.
    expect(route(config, impl({ complexity: "fast" }), { healthByHarness: { claude: health("claude"), codex: health("codex") } }))
      .toMatchObject({ model: "claude-sonnet-5-5", effort: "medium", selection_source: "fallback" });
  });

  it("warns about a short prompt on a deep model for an exempt role whose complexity: deep was ignored", () => {
    const config = loadConfig();
    const short = (task_type: string, complexity?: "deep") =>
      route(config, { id: "w", title: "w", task_type, mode: "write", prompt: "Fix it.", ...(complexity ? { complexity } : {}) });
    const plain = short("security");
    expect(config.models[plain.model].tier).toBe("deep");
    expect(plain.warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(true);
    // complexity: "deep" is ignored for security, so it must not silence the warning.
    expect(short("security", "deep").warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(true);
    // A non-exempt role that really routed as deep stays silent.
    expect(short("deep_refactor", "deep").warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(false);
  });
});

describe("selection source and fallback effort", () => {
  it("keeps the preset role's effort when the replacement model supports it", () => {
    const config = loadConfig();
    const plan = buildPlanPreview({
      config, healthByHarness: { claude: health("claude", { installed: false }), codex: health("codex") },
      subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
    });
    const row = item(plan, "a");
    expect(row).toMatchObject({ harness: "codex", selection_source: "catalog_match" });
    expect(config.models[row.model].efforts).toContain(row.effort);
    expect(row.effort).toBe(config.presets.balanced.roles.architecture.effort);
  });

  it("drops to the model default when the replacement does not support the role's effort", () => {
    const config = onlyModels("claude-haiku-5-5", "gpt-6.2-sol");
    config.models["gpt-6.2-sol"].efforts = ["low", "medium"];
    config.models["gpt-6.2-sol"].default_effort = "medium";
    const row = item(buildPlanPreview({
      config, healthByHarness: { claude: health("claude", { installed: false }), codex: health("codex") },
      subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
    }), "a");
    expect(row).toMatchObject({ model: "gpt-6.2-sol", effort: "medium", selection_source: "catalog_match" });
  });

  describe("a ready preset model that cannot honour the requested effort", () => {
    const review = (config: ConfigSnapshot, effort: string, droid: HarnessHealth = health("droid")) => buildPlanPreview({
      config, healthByHarness: { gemini: health("gemini"), droid },
      subtasks: [{ id: "a", title: "Review", task_type: "review", override: { effort } }],
    });
    const geminiReviewConfig = (): ConfigSnapshot => {
      const config = onlyModels("gemini-cli-4-argon", "droid-default");
      config.presets.balanced.roles.review = { harness: "gemini", model: "gemini-cli-4-argon", effort: "default" };
      return config;
    };

    it("keeps searching for a ready model that supports the effort instead of failing with MODEL_UNSUPPORTED", () => {
      const config = geminiReviewConfig();
      expect(config.models["gemini-cli-4-argon"].efforts).toEqual(["default"]);
      const row = item(review(config, "high"), "a");
      expect(row).toMatchObject({ harness: "droid", model: "droid-default", effort: "high", selection_source: "override" });
      expect(row.warnings.join(" ")).toContain("gemini-cli-4-argon");
    });

    it("still keeps the preset model when it supports the effort", () => {
      expect(item(review(geminiReviewConfig(), "default"), "a")).toMatchObject({ model: "gemini-cli-4-argon", effort: "default" });
    });

    it("still reports the unsupported effort when no ready model can honour it", () => {
      const error = planError(() => review(geminiReviewConfig(), "high", health("droid", { installed: false })));
      expect(error.structured.code).toBe("MODEL_UNSUPPORTED");
      expect(error.structured.details).toMatchObject({ model: "gemini-cli-4-argon", effort: "high" });
    });
  });

  it("records a selection_source on every planned item", () => {
    const plan = buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { tier: "high_stakes" }) });
    expect(plan.items.every((entry) => ["override", "preset", "catalog_match", "fallback"].includes(entry.selection_source))).toBe(true);
  });
});

describe("Option B strict independent alternatives (CONTENT_REFUSAL)", () => {
  const strict = (config: ConfigSnapshot, authorVendors: string[] = []) => pickStrictIndependentAlternatives({
    config, refusedModel: "claude-opus-5-5", role: "review", mode: "readonly", authorVendors,
  });
  const vendorOf = (config: ConfigSnapshot, id: string) => config.models[id].vendor_family ?? config.models[id].harness;

  it("excludes the refuser's vendor and every author vendor, and never falls back to them", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol", "gpt-6.2-astra", "pi-gemini-4-argon");
    const picks = strict(config, ["openai"]).map((entry) => entry.model);
    expect(picks).toEqual(["pi-gemini-4-argon"]);
    expect(picks).not.toContain("claude-sonnet-5-5");
    expect(picks.some((id) => vendorOf(config, id) === "openai")).toBe(false);
  });

  it("returns nothing when only same-vendor or author-vendor models remain", () => {
    expect(strict(onlyModels("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol"), ["openai"])).toEqual([]);
    expect(strict(onlyModels("claude-opus-5-5", "claude-sonnet-5-5"))).toEqual([]);
  });

  it("never treats an unknown vendor as independent, and an unknown author vendor disqualifies everyone", () => {
    const config = onlyModels("claude-opus-5-5", "gpt-6.2-sol");
    config.models["gpt-6.2-sol"].vendor_family = undefined;
    config.models["gpt-6.2-sol"].cli_model = "mystery-1";
    config.harnesses.codex.driver = "pi";
    config.harnesses.codex.default_upstream_provider = "openrouter";
    expect(strict(config)).toEqual([]);
    expect(strict(onlyModels("claude-opus-5-5", "pi-gemini-4-argon"), ["unknown"])).toEqual([]);
  });

  it("applies the same rule to runtime reroutes of a CONTENT_REFUSAL and keeps other errors on the soft preference", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol", "pi-gemini-4-argon");
    const healthByHarness = Object.fromEntries(["claude", "codex", "pi"].map((id) => [id, health(id)]));
    const common = { config, healthByHarness, failedHarness: "claude", failedModel: "claude-opus-5-5", role: "review", mode: "readonly" as const, failureScope: "job" as const };
    const refusal = suggestRuntimeAlternatives({ ...common, errorCode: "CONTENT_REFUSAL", avoidVendors: ["openai"] });
    expect(refusal.map((entry) => entry.model)).toEqual(["pi-gemini-4-argon"]);
    expect(suggestRuntimeAlternatives({ ...common, errorCode: "CONTENT_REFUSAL" }).map((entry) => entry.model).sort())
      .toEqual(["gpt-6.2-sol", "pi-gemini-4-argon"]);
    expect(suggestRuntimeAlternatives({ ...common, errorCode: "NON_ZERO_EXIT" }).map((entry) => entry.model)).toContain("claude-sonnet-5-5");
  });

  it("fails closed when the refusing model is missing from the catalog or its vendor is unknown", () => {
    const config = onlyModels("claude-opus-5-5", "gpt-6.2-sol", "pi-gemini-4-argon");
    const common = { config, role: "review", mode: "readonly" as const };
    expect(pickStrictIndependentAlternatives({ ...common, refusedModel: "no-such-model" })).toEqual([]);
    const unknown = structuredClone(config);
    unknown.models["claude-opus-5-5"].vendor_family = undefined;
    unknown.models["claude-opus-5-5"].cli_model = "mystery-1";
    unknown.harnesses.claude.driver = "pi";
    unknown.harnesses.claude.default_upstream_provider = "openrouter";
    expect(pickStrictIndependentAlternatives({ ...common, config: unknown, refusedModel: "claude-opus-5-5" })).toEqual([]);
    const healthByHarness = Object.fromEntries(["claude", "codex", "pi"].map((id) => [id, health(id)]));
    const runtime = { healthByHarness, failedHarness: "claude", role: "review", mode: "readonly" as const, failureScope: "job" as const, errorCode: "CONTENT_REFUSAL" as const };
    expect(suggestRuntimeAlternatives({ ...runtime, config, failedModel: "no-such-model" })).toEqual([]);
    expect(suggestRuntimeAlternatives({ ...runtime, config })).toEqual([]);
    expect(suggestRuntimeAlternatives({ ...runtime, config: unknown, failedModel: "claude-opus-5-5" })).toEqual([]);
    // Other errors keep offering replacements for the same unknown refuser.
    expect(suggestRuntimeAlternatives({ ...runtime, config: unknown, failedModel: "claude-opus-5-5", errorCode: "NON_ZERO_EXIT" }).length).toBeGreaterThan(0);
  });

  it("fails closed on a stale binding: the recorded refusing harness no longer matches the model's catalog binding", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol", "pi-gemini-4-argon");
    // The refusal was recorded on the Claude route; the catalog has since bound that model id to Codex under another vendor.
    const rebound = structuredClone(config);
    Object.assign(rebound.models["claude-opus-5-5"], { harness: "codex", cli_model: "gpt-x", vendor_family: "openai" });
    const base = { role: "review", mode: "readonly" as const };
    // Control: without the recorded harness the rebound model reads as OpenAI, so Anthropic's Sonnet would be offered as independent.
    expect(pickStrictIndependentAlternatives({ ...base, config: rebound, refusedModel: "claude-opus-5-5" }).map((entry) => entry.model))
      .toContain("claude-sonnet-5-5");
    expect(pickStrictIndependentAlternatives({ ...base, config: rebound, refusedModel: "claude-opus-5-5", refusedHarness: "claude" })).toEqual([]);
    // A recorded harness that still matches the binding changes nothing.
    expect(pickStrictIndependentAlternatives({ ...base, config, refusedModel: "claude-opus-5-5", refusedHarness: "claude" }).map((entry) => entry.model).sort())
      .toEqual(pickStrictIndependentAlternatives({ ...base, config, refusedModel: "claude-opus-5-5" }).map((entry) => entry.model).sort());
    const healthByHarness = Object.fromEntries(["claude", "codex", "pi"].map((id) => [id, health(id)]));
    const runtime = { ...base, healthByHarness, failedHarness: "claude", failedModel: "claude-opus-5-5", failureScope: "job" as const, errorCode: "CONTENT_REFUSAL" as const };
    expect(suggestRuntimeAlternatives({ ...runtime, config: rebound })).toEqual([]);
    expect(suggestRuntimeAlternatives({ ...runtime, config }).length).toBeGreaterThan(0);
    // Only a refusal is held to this: other errors keep their ordinary reroutes.
    expect(suggestRuntimeAlternatives({ ...runtime, config: rebound, errorCode: "NON_ZERO_EXIT" }).length).toBeGreaterThan(0);
  });

  it("normalizes author vendor labels (case and whitespace) before comparing", () => {
    const config = onlyModels("claude-opus-5-5", "gpt-6.2-sol", "pi-gemini-4-argon");
    expect(strict(config, ["  OpenAI "]).map((entry) => entry.model)).toEqual(["pi-gemini-4-argon"]);
    expect(strict(config, [" UNKNOWN"])).toEqual([]);
    expect(strict(config, [""])).toEqual([]);
    const healthByHarness = Object.fromEntries(["claude", "codex", "pi"].map((id) => [id, health(id)]));
    const runtime = suggestRuntimeAlternatives({
      config, healthByHarness, failedHarness: "claude", failedModel: "claude-opus-5-5", role: "review", mode: "readonly", failureScope: "job",
      errorCode: "CONTENT_REFUSAL", avoidVendors: [" OpenAI"],
    });
    expect(runtime.map((entry) => entry.model)).toEqual(["pi-gemini-4-argon"]);
  });

  it("offers only ready harnesses when health is known, and nothing when no independent ready model exists", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol", "pi-gemini-4-argon");
    const base = { config, refusedModel: "claude-opus-5-5", role: "review", mode: "readonly" as const };
    const ready = Object.fromEntries(["claude", "codex", "pi"].map((id) => [id, health(id)]));
    expect(pickStrictIndependentAlternatives({ ...base, healthByHarness: ready }).map((entry) => entry.model).sort())
      .toEqual(["gpt-6.2-sol", "pi-gemini-4-argon"]);
    const notInstalled = { ...ready, codex: health("codex", { installed: false }) };
    expect(pickStrictIndependentAlternatives({ ...base, healthByHarness: notInstalled }).map((entry) => entry.model)).toEqual(["pi-gemini-4-argon"]);
    const loggedOut = { ...ready, codex: health("codex", { auth_status: "unauthenticated" }) };
    expect(pickStrictIndependentAlternatives({ ...base, healthByHarness: loggedOut }).map((entry) => entry.model)).toEqual(["pi-gemini-4-argon"]);
    const missingProbe = { claude: ready.claude, codex: ready.codex };
    expect(pickStrictIndependentAlternatives({ ...base, healthByHarness: missingProbe }).map((entry) => entry.model)).toEqual(["gpt-6.2-sol"]);
    // The only independent model is not ready: nothing is offered, and no same-vendor model (Sonnet) fills the list.
    const onlyOpenAiDown = { ...ready, codex: health("codex", { installed: false }), pi: health("pi", { installed: false }) };
    expect(pickStrictIndependentAlternatives({ ...base, healthByHarness: onlyOpenAiDown })).toEqual([]);
  });

  it("leaves the ordinary review alternatives (non-strict) as they were", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol");
    const plan = buildPlanPreview({
      config, subtasks: [{ id: "w", title: "w", task_type: "implementation", mode: "write", override: { model: "gpt-6.2-sol" } },
        { id: "r", title: "r", task_type: "review", depends_on: ["w"], override: { model: "gpt-6.2-sol" } }],
    });
    expect(item(plan, "r").alternatives.length).toBeGreaterThan(0);
  });
});

describe("prospective review slicing advisory", () => {
  const review = (scope: string[], extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput =>
    ({ id: "rev", title: "Review", task_type: "review", mode: "readonly", scope, ...extra });
  const run = (subtask: PlanSubtaskInput, config = loadConfig()) => item(buildPlanPreview({ config, subtasks: [subtask] }), "rev");

  it("slices a review of 3+ paths across 2+ subsystems into disjoint slices plus an invariants node, without blocking", () => {
    const scope = ["src/planner/preview.ts", "src/planner/workflows.ts", "src/runtime/guard.ts", "tests/unit/a.test.ts"];
    const plan = buildPlanPreview({ config: loadConfig(), subtasks: [review(scope)] });
    const row = item(plan, "rev");
    expect(plan.launchable).toBe(true);
    expect(row.warnings.some((warning) => warning.startsWith("review_slicing — "))).toBe(true);
    const slicing = row.suggested_slicing!;
    expect(slicing.slices.length).toBeGreaterThanOrEqual(2);
    expect(slicing.slices.length).toBeLessThanOrEqual(3);
    const covered = slicing.slices.flatMap((slice) => slice.scope);
    expect([...covered].sort()).toEqual([...scope].sort());
    expect(new Set(covered).size).toBe(covered.length);
    expect(slicing.slices.map((slice) => slice.id)).toEqual(slicing.slices.map((_slice, index) => `rev.slice${index + 1}`));
    expect(slicing.invariants_node).toEqual({
      id: "rev.invariants", depends_on: slicing.slices.map((slice) => slice.id), task_type: "review", output: "verdict",
    });
    expect(plan.markdown_table).toContain("review_slicing");
  });

  it("slices more than eight paths even inside one subsystem, into at most three balanced slices", () => {
    const scope = Array.from({ length: 10 }, (_unused, index) => `src/planner/file${index}.ts`);
    const slicing = run(review(scope)).suggested_slicing!;
    expect(slicing.slices).toHaveLength(3);
    const sizes = slicing.slices.map((slice) => slice.scope.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(10);
  });

  it("balances many subsystems into three slices", () => {
    const scope = ["src/a/1.ts", "src/b/1.ts", "src/c/1.ts", "src/d/1.ts", "src/e/1.ts", "src/f/1.ts"];
    const slicing = run(review(scope)).suggested_slicing!;
    expect(slicing.slices.map((slice) => slice.scope.length)).toEqual([2, 2, 2]);
  });

  it("never lets two slices cover the same file: overlapping patterns share a slice, and a single remaining slice is omitted", () => {
    expect(run(review(["src/**", "src/planner/a.ts", "src/runtime/b.ts"])).suggested_slicing).toBeUndefined();
    const row = run(review(["src/**", "src/planner/a.ts", "src/runtime/b.ts", "tests/unit/c.test.ts", "docs/d.md"]));
    const slices = row.suggested_slicing!.slices;
    expect(slices.length).toBeGreaterThanOrEqual(2);
    const covered = slices.flatMap((slice) => slice.scope);
    expect(new Set(covered).size).toBe(covered.length);
    expect([...covered].sort()).toEqual(["docs/d.md", "src/**", "src/planner/a.ts", "src/runtime/b.ts", "tests/unit/c.test.ts"]);
    const owner = slices.find((slice) => slice.scope.includes("src/**"))!;
    expect(owner.scope).toEqual(expect.arrayContaining(["src/planner/a.ts", "src/runtime/b.ts"]));
    // Every pair of slices is disjoint under the planner's own overlap check.
    for (const [index, first] of slices.entries()) {
      for (const second of slices.slice(index + 1)) expect(scopesOverlap(first.scope, second.scope), `${first.id}/${second.id}`).toBe(false);
    }
  });

  it("keeps a wide glob whole when slicing more than eight paths", () => {
    const scope = ["src/planner/**", ...Array.from({ length: 9 }, (_unused, index) => `src/planner/file${index}.ts`), "src/runtime/x.ts"];
    const slices = run(review(scope)).suggested_slicing?.slices ?? [];
    const covered = slices.flatMap((slice) => slice.scope);
    expect(new Set(covered).size).toBe(covered.length);
    for (const [index, first] of slices.entries()) {
      for (const second of slices.slice(index + 1)) expect(scopesOverlap(first.scope, second.scope)).toBe(false);
    }
  });

  it("does nothing below the thresholds, for writers, and for other readonly roles", () => {
    expect(run(review(["src/planner/a.ts", "src/runtime/b.ts"])).suggested_slicing).toBeUndefined();
    expect(run(review(["src/planner/a.ts", "src/planner/b.ts", "src/planner/c.ts"])).suggested_slicing).toBeUndefined();
    expect(run(review(Array.from({ length: 8 }, (_unused, index) => `src/planner/f${index}.ts`))).suggested_slicing).toBeUndefined();
    const many = ["src/planner/a.ts", "src/runtime/b.ts", "tests/c.ts", "docs/d.md"];
    expect(run({ id: "rev", title: "w", task_type: "implementation", mode: "write", scope: many }).suggested_slicing).toBeUndefined();
    expect(run({ id: "rev", title: "q", task_type: "research", scope: many }).suggested_slicing).toBeUndefined();
    expect(run(review(many, { task_type: "security" })).suggested_slicing).toBeDefined();
    expect(run(review(many, { task_type: "audit" })).suggested_slicing).toBeDefined();
    expect(run(review(many, { task_type: "spec_review" })).suggested_slicing).toBeDefined();
  });

  it("is content-agnostic: security keywords in the prompt or title never change the advice", () => {
    const scope = ["src/planner/preview.ts", "src/runtime/guard.ts", "tests/unit/a.test.ts"];
    const plain = run(review(scope));
    const loaded = run(review(scope, { title: "Review exploit and vulnerability handling", prompt: "Check the exploit payload, malware and CVE-2026-0001; the provider refused before" }));
    expect(loaded.suggested_slicing!.slices.map((slice) => slice.scope)).toEqual(plain.suggested_slicing!.slices.map((slice) => slice.scope));
    expect(loaded.suggested_slicing!.invariants_node.depends_on).toEqual(plain.suggested_slicing!.invariants_node.depends_on);
    const small = run(review(["src/planner/a.ts"], { prompt: "exploit vulnerability malware refused" }));
    expect(small.suggested_slicing).toBeUndefined();
  });
});

describe("warn-only preview hints", () => {
  it("warns when an overridden role omits effort and inherits a high or xhigh model default", () => {
    const config = loadConfig();
    const plan = buildPlanPreview({
      config, subtasks: [
        { id: "inherit", title: "x", task_type: "implementation", override: { model: "gpt-6.2-astra" } },
        { id: "pinned", title: "x", task_type: "implementation", override: { model: "gpt-6.2-astra", effort: "high" } },
        { id: "same", title: "x", task_type: "implementation", override: { model: "claude-sonnet-5-5" } },
        { id: "mild", title: "x", task_type: "implementation", override: { model: "gpt-6.2-sol" } },
      ],
    });
    const inherited = item(plan, "inherit");
    expect(inherited.effort).toBe("xhigh");
    expect(inherited.warnings.find((warning) => warning.startsWith("inherited_effort — "))).toContain("preset's high");
    for (const id of ["pinned", "same", "mild"]) {
      expect(item(plan, id).warnings.some((warning) => warning.startsWith("inherited_effort"))).toBe(false);
    }
    expect(plan.launchable).toBe(true);
  });

  it("ships built-in latency baselines for the core models, in code, without touching the catalog or any preset", () => {
    const config = loadConfig();
    expect(config.latency).toBeUndefined();
    for (const id of ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra"]) {
      const hint = DEFAULT_MODEL_LATENCY[id];
      expect(hint, id).toBeDefined();
      expect(hint.readonly_p50_sec).toBeLessThanOrEqual(hint.readonly_p90_sec!);
      expect(hint.write_p50_sec).toBeLessThanOrEqual(hint.write_p90_sec!);
    }
    expect(config.presets.balanced.roles.implementation).toEqual({ harness: "claude", model: "claude-sonnet-5-5", effort: "high" });
    expect(config.presets.balanced.roles.review.effort).toBe("high");
  });

  it("reports wave_floor_p50 per wave naming the slowest subtask, and warns when it is 2x the wave median", () => {
    const config = loadConfig();
    const plan = buildPlanPreview({
      config, subtasks: [
        { id: "quick", title: "q", task_type: "codebase_qa", override: { model: "claude-haiku-5-5" } },
        { id: "mid", title: "m", task_type: "codebase_qa", override: { model: "gpt-6.1-terra" } },
        { id: "slow", title: "s", task_type: "codebase_qa", override: { model: "gpt-6.2-astra" } },
        { id: "after", title: "a", task_type: "codebase_qa", override: { model: "claude-haiku-5-5" }, depends_on: ["slow"] },
      ],
    });
    expect(plan.wave_floor_p50).toEqual([
      { wave: 1, p50_sec: DEFAULT_MODEL_LATENCY["gpt-6.2-astra"].readonly_p50_sec, slowest_id: "slow", slowest_model: "gpt-6.2-astra",
        median_sec: DEFAULT_MODEL_LATENCY["gpt-6.1-terra"].readonly_p50_sec },
      { wave: 2, p50_sec: DEFAULT_MODEL_LATENCY["claude-haiku-5-5"].readonly_p50_sec, slowest_id: "after", slowest_model: "claude-haiku-5-5",
        median_sec: DEFAULT_MODEL_LATENCY["claude-haiku-5-5"].readonly_p50_sec },
    ]);
    const warning = plan.warnings.find((entry) => entry.startsWith("wave_floor_p50 — "));
    expect(warning).toContain("wave 1");
    expect(warning).toContain("slow (gpt-6.2-astra)");
    expect(plan.warnings.filter((entry) => entry.startsWith("wave_floor_p50"))).toHaveLength(1);
    expect(plan.launchable).toBe(true);
  });

  it("uses write latency for write rows, and lets config.latency override, add or disable a model's figures", () => {
    const write = { id: "w", title: "w", task_type: "implementation", mode: "write" } as const;
    const config = loadConfig();
    expect(buildPlanPreview({ config, subtasks: [write] }).wave_floor_p50?.[0].p50_sec).toBe(DEFAULT_MODEL_LATENCY["claude-sonnet-5-5"].write_p50_sec);
    // An explicit empty table adds nothing, so the baselines still apply.
    config.latency = {};
    expect(buildPlanPreview({ config, subtasks: [write] }).wave_floor_p50?.[0].p50_sec).toBe(DEFAULT_MODEL_LATENCY["claude-sonnet-5-5"].write_p50_sec);
    config.latency = { "claude-sonnet-5-5": { write_p50_sec: 1000, write_p90_sec: 2000 } };
    expect(buildPlanPreview({ config, subtasks: [write] }).wave_floor_p50?.[0].p50_sec).toBe(1000);
    // A model with no baseline gets figures from the config alone.
    config.models["pi-gemini-4-argon"].enabled = true;
    config.latency = { "pi-gemini-4-argon": { readonly_p50_sec: 7 } };
    const custom = buildPlanPreview({ config, subtasks: [{ id: "r", title: "r", task_type: "codebase_qa", override: { model: "pi-gemini-4-argon" } }] });
    expect(custom.wave_floor_p50?.[0]).toMatchObject({ p50_sec: 7, slowest_model: "pi-gemini-4-argon" });
    // An empty per-model entry disables that model's baseline; with every baseline disabled the plan is silent.
    config.latency = Object.fromEntries(Object.keys(DEFAULT_MODEL_LATENCY).map((id) => [id, {}]));
    const none = buildPlanPreview({ config, subtasks: [write] });
    expect(none.wave_floor_p50).toBeUndefined();
    expect(none.warnings.some((warning) => warning.startsWith("wave_floor_p50"))).toBe(false);
  });

  it("warns when a deep-tier model takes a write subtask with a short stored prompt, unless complexity is explicitly deep", () => {
    const config = loadConfig();
    const base: PlanSubtaskInput = { id: "w", title: "w", task_type: "deep_refactor", mode: "write", prompt: "Rename the helper." };
    const warned = item(buildPlanPreview({ config, subtasks: [base] }), "w");
    expect(warned.warnings.find((warning) => warning.startsWith("deep_model_short_prompt — "))).toContain("claude-opus-5-5");
    const confirmed = item(buildPlanPreview({ config, subtasks: [{ ...base, complexity: "deep" }] }), "w");
    expect(confirmed.warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(false);
    const long = item(buildPlanPreview({ config, subtasks: [{ ...base, prompt: "x".repeat(1_500) }] }), "w");
    expect(long.warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(false);
    const noPrompt = item(buildPlanPreview({ config, subtasks: [{ ...base, prompt: undefined }] }), "w");
    expect(noPrompt.warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(false);
    const readonly = item(buildPlanPreview({ config, subtasks: [{ ...base, mode: "readonly" }] }), "w");
    expect(readonly.warnings.some((warning) => warning.startsWith("deep_model_short_prompt"))).toBe(false);
  });
});

describe("unified review independence (initial review and its delta re-review)", () => {
  const unifiedWorkflow = (author_task_type: string): WorkflowSpec => spec("two_stage_review", { author_task_type, tier: "fast" });
  const vendorOf = (config: ConfigSnapshot, plan: { items: PlanPreviewItem[] }, id: string): string => {
    const model = config.models[item(plan, id).model];
    const harness = config.harnesses[model.harness];
    return inferVendorFamily(model, harness.driver, harness.default_upstream_provider);
  };

  it("marks the unified review unlaunchable when only the author's vendor is available", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5");
    const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation") });
    const review = item(plan, "unified_review");
    expect(vendorOf(config, plan, "unified_review")).toBe(vendorOf(config, plan, "author"));
    expect(review).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(review.missing_capabilities?.join(" ")).toContain("independent_reviewer");
    expect(review.warnings.some((warning) => warning.startsWith("unified review blocked"))).toBe(true);
    expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(plan.delegation_status).not.toBe("exhausted");
    expect(item(plan, "author").launchable).toBeUndefined();
    // The sequential review keeps its two-stage safety net and only warns about the shared vendor.
    const sequential = buildPlanPreview({ config, workflow: spec("two_stage_review", { tier: "high_stakes" }) });
    expect(sequential.launchable).toBe(true);
  });

  it("marks the delta re-review unlaunchable too when no independent vendor is left", () => {
    const config = onlyModels("claude-opus-5-5", "claude-sonnet-5-5");
    const delta = buildDeltaReviewSubtasks({ repair_id: "author", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks: delta });
    expect(item(plan, "unified_review_r2")).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(plan.launchable).toBe(false);
  });

  it.each(["implementation", "frontend"])("full catalog (author role %s): the review and its delta re-review avoid the author's vendor", (authorRole) => {
    const config = loadConfig();
    const delta = buildDeltaReviewSubtasks({ repair_id: "author", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const plan = buildPlanPreview({ config, workflow: unifiedWorkflow(authorRole), subtasks: delta });
    const author = vendorOf(config, plan, "author");
    for (const id of ["unified_review", "unified_review_r2"]) {
      expect(vendorOf(config, plan, id), id).not.toBe(author);
      expect(item(plan, id).launchable, id).toBeUndefined();
      expect(item(plan, id).warnings.some((warning) => /self-review|unified review blocked/.test(warning)), id).toBe(false);
    }
    expect(plan.launchable).toBe(true);
  });

  it("routes the delta re-review independently of the repair author whichever order subtasks[] declares them in", () => {
    const config = loadConfig();
    // Pinned to the vendor the re-review would otherwise pick first when the repair is not routed yet.
    const repair: PlanSubtaskInput = {
      id: "repair", title: "Repair", task_type: "implementation", mode: "write", depends_on: ["unified_review"], override: { model: "deepseek-v4-pro" },
    };
    const delta = buildDeltaReviewSubtasks({ repair_id: "repair", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const orders: Record<string, PlanSubtaskInput[]> = { "repair first": [repair, ...delta], "review first": [...delta, repair] };
    const picks = Object.entries(orders).map(([label, subtasks]) => {
      const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks });
      const reviewed = new Set([vendorOf(config, plan, "author"), vendorOf(config, plan, "repair")]);
      const reviewVendor = vendorOf(config, plan, "unified_review_r2");
      expect(reviewed.has(reviewVendor), label).toBe(false);
      expect(item(plan, "unified_review_r2").launchable, label).toBeUndefined();
      expect(item(plan, "unified_review_r2").warnings.some((warning) => /self-review|unified review blocked/.test(warning)), label).toBe(false);
      expect(plan.launchable, label).toBe(true);
      expect(plan.items.map((entry) => entry.id), label).toEqual(["author", "unified_review", ...subtasks.map((entry) => entry.id)]);
      return { label, reviewVendor, repairVendor: vendorOf(config, plan, "repair") };
    });
    expect(picks.map((pick) => pick.repairVendor)).toEqual(picks.map((pick) => picks[0].repairVendor));
    expect(picks.map((pick) => pick.reviewVendor)).toEqual(picks.map((pick) => picks[0].reviewVendor));
  });

  it("keeps the independent vendor choice when the review's override names only an effort, whichever order subtasks[] declares them in", () => {
    const config = loadConfig();
    const repair: PlanSubtaskInput = {
      id: "repair", title: "Repair", task_type: "implementation", mode: "write", depends_on: ["unified_review"], override: { model: "gpt-6.2-sol" },
    };
    const delta = buildDeltaReviewSubtasks({ repair_id: "repair", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const withEffort = (nodes: PlanSubtaskInput[]) => nodes.map((node) => node.id === "unified_review_r2" ? { ...node, override: { effort: "high" } } : node);
    const control = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks: [repair, ...delta] });
    const controlReview = item(control, "unified_review_r2");
    expect(controlReview.launchable).toBeUndefined();
    expect(controlReview.effort).toBe("high");
    const orders: Record<string, PlanSubtaskInput[]> = { "repair first": [repair, ...withEffort(delta)], "review first": [...withEffort(delta), repair] };
    for (const [label, subtasks] of Object.entries(orders)) {
      const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks });
      const review = item(plan, "unified_review_r2");
      const reviewed = new Set([vendorOf(config, plan, "author"), vendorOf(config, plan, "repair")]);
      expect(reviewed.has(vendorOf(config, plan, "unified_review_r2")), label).toBe(false);
      expect(review.model, label).toBe(controlReview.model);
      expect(review.effort, label).toBe("high");
      expect(review.launchable, label).toBeUndefined();
      expect(plan.launchable, label).toBe(true);
    }
  });

  it("still holds an override that names a model to the independence check", () => {
    const config = loadConfig();
    const delta = buildDeltaReviewSubtasks({ repair_id: "author", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const pinned = delta.map((node) => node.id === "unified_review_r2" ? { ...node, override: { model: "claude-opus-5-5" } } : node);
    const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks: pinned });
    expect(item(plan, "unified_review_r2")).toMatchObject({ model: "claude-opus-5-5", launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
  });

  it("searches for a ready independent reviewer when the preset model's harness has no health record at all", () => {
    const config = loadConfig();
    const ready = { claude: health("claude"), gemini: health("gemini") };
    // Control: an explicitly uninstalled Codex is skipped and the review lands on a ready independent harness.
    const control = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), healthByHarness: { ...ready, codex: health("codex", { installed: false }) } });
    const controlReview = item(control, "unified_review");
    expect(controlReview.launchable).toBeUndefined();
    expect(controlReview.harness).toBe("gemini");
    // A missing record is just as unavailable as installed: false.
    const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), healthByHarness: ready });
    const review = item(plan, "unified_review");
    expect(review.harness).toBe("gemini");
    expect(review.launchable).toBeUndefined();
    expect(vendorOf(config, plan, "unified_review")).not.toBe(vendorOf(config, plan, "author"));
    expect(plan.launchable).toBe(true);
  });

  it("keeps searching past a ready harness that lacks the requested effort until a compatible independent reviewer is found", () => {
    const config = loadConfig();
    const delta = buildDeltaReviewSubtasks({ repair_id: "author", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const withEffort = delta.map((node) => node.id === "unified_review_r2" ? { ...node, override: { effort: "high" } } : node);
    const droid = { claude: health("claude"), droid: health("droid") };
    // Control: Claude + Droid ready, Codex omitted -> Droid.
    const control = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks: withEffort, healthByHarness: droid });
    expect(item(control, "unified_review_r2")).toMatchObject({ harness: "droid", effort: "high" });
    expect(item(control, "unified_review_r2").launchable).toBeUndefined();
    // Gemini only supports the default effort: it is skipped, not a dead end.
    const plan = buildPlanPreview({
      config, workflow: unifiedWorkflow("implementation"), subtasks: withEffort,
      healthByHarness: { claude: health("claude"), gemini: health("gemini"), droid: health("droid") },
    });
    const review = item(plan, "unified_review_r2");
    expect(review).toMatchObject({ harness: "droid", effort: "high" });
    expect(review.launchable).toBeUndefined();
    expect(vendorOf(config, plan, "unified_review_r2")).not.toBe(vendorOf(config, plan, "author"));
    expect(plan.launchable).toBe(true);
  });

  it("marks a unified review unlaunchable when the full catalog has only Claude installed and no independent ready reviewer exists", () => {
    const config = loadConfig();
    for (const [healthByHarness, expectedReason] of [
      [{ claude: health("claude") }, "reviewer_route: not installed or not authenticated"],
      [{ claude: health("claude"), codex: health("codex", { installed: false }) }, "independent_reviewer: not anthropic"],
    ] as const) {
      const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), healthByHarness });
      const review = item(plan, "unified_review");
      expect(review, JSON.stringify(Object.keys(healthByHarness))).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
      expect(review.missing_capabilities?.join(" ")).toContain(expectedReason);
      expect(review.warnings.some((warning) => warning.startsWith("unified review blocked"))).toBe(true);
      expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
      expect(item(plan, "author").launchable).toBeUndefined();
    }
  });

  it("keeps the delta re-review away from both the repair author and the author it repairs", () => {
    const config = loadConfig();
    const repair: PlanSubtaskInput = {
      id: "repair", title: "Repair", task_type: "implementation", mode: "write", depends_on: ["unified_review"], override: { model: "gpt-6.2-sol" },
    };
    const delta = buildDeltaReviewSubtasks({ repair_id: "repair", prior_review_ids: ["unified_review"], round: 2, review_mode: "unified" });
    const plan = buildPlanPreview({ config, workflow: unifiedWorkflow("implementation"), subtasks: [repair, ...delta] });
    const reviewed = new Set([vendorOf(config, plan, "author"), vendorOf(config, plan, "repair")]);
    expect(reviewed.size).toBe(2);
    expect(reviewed.has(vendorOf(config, plan, "unified_review_r2"))).toBe(false);
    expect(item(plan, "unified_review_r2").launchable).toBeUndefined();
  });
});

describe("review slicing advice inherits the declared workflow scope", () => {
  const SCOPE = ["src/planner/preview.ts", "src/planner/workflows.ts", "src/runtime/guard.ts"];

  it.each(["two_stage_review", "spec_driven"] as const)("%s: generated reviews slice the 3-path, 2-subsystem scope into disjoint files", (kind) => {
    const plan = buildPlanPreview({ config: loadConfig(), workflow: spec(kind, { scope: SCOPE }) });
    const reviews = plan.items.filter((entry) => entry.task_type === "spec_review" || entry.task_type === "review");
    expect(reviews.map((entry) => entry.id).sort()).toEqual(["code_review", "spec_review"]);
    for (const review of reviews) {
      expect(review.scope, review.id).toBeUndefined();
      const slicing = review.suggested_slicing;
      expect(slicing, review.id).toBeDefined();
      expect(review.warnings.some((warning) => warning.startsWith("review_slicing — ")), review.id).toBe(true);
      const covered = slicing!.slices.flatMap((slice) => slice.scope);
      expect([...covered].sort()).toEqual([...SCOPE].sort());
      // Every declared file belongs to exactly one slice.
      for (const file of SCOPE) {
        expect(slicing!.slices.filter((slice) => matchesScope(file, slice.scope)), `${review.id} ${file}`).toHaveLength(1);
      }
      expect(slicing!.invariants_node.depends_on).toEqual(slicing!.slices.map((slice) => slice.id));
    }
  });

  it("uses a deliverable's own scope, and gives no advice when the reviewed work declares none", () => {
    const withScope = buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { scope: undefined, deliverables: [{ id: "a", title: "A", scope: SCOPE }, { id: "b", title: "B", scope: ["src/net/b.ts"] }], coherence: false }) });
    expect(item(withScope, "a.spec_review").suggested_slicing).toBeDefined();
    expect(item(withScope, "b.spec_review").suggested_slicing).toBeUndefined();
    const noScope = buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { scope: undefined }) });
    expect(noScope.items.every((entry) => entry.suggested_slicing === undefined)).toBe(true);
  });
});

describe("evidence-only inputs (planner side)", () => {
  const plain = (id: string, extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput => ({ id, title: id, task_type: "codebase_qa", ...extra });

  it("tracks gating dependencies apart from inputs and keeps depends_on as the effective DAG", () => {
    const plan = buildPlanPreview({
      config: loadConfig(), subtasks: [
        plain("a", { output: "verdict" }), plain("b", { output: "plan" }),
        plain("gated", { depends_on: ["a"], inputs: [{ from: "a", part: "structured" }, { from: "b", part: "structured" }] }),
        plain("viaInputOnly", { inputs: [{ from: "a", part: "structured" }] }),
        plain("viaDependsOnly", { depends_on: ["a"] }),
      ],
    });
    expect(item(plan, "gated")).toMatchObject({ depends_on: ["a", "b"], evidence_only_inputs: ["b"] });
    expect(item(plan, "viaInputOnly")).toMatchObject({ depends_on: ["a"], evidence_only_inputs: ["a"] });
    expect(plan.waves).toEqual([["a", "b"], ["gated", "viaInputOnly", "viaDependsOnly"]]);
    expect(Object.hasOwn(item(plan, "viaDependsOnly"), "evidence_only_inputs")).toBe(false);
    expect(Object.hasOwn(item(plan, "a"), "evidence_only_inputs")).toBe(false);
  });

  it("emits the field only when non-empty: legacy workflow previews carry no evidence_only_inputs", () => {
    for (const kind of ["two_stage_review", "spec_driven"] as const) {
      const plan = buildPlanPreview({ config: loadConfig(), workflow: spec(kind) });
      expect(plan.items.some((entry) => Object.hasOwn(entry, "evidence_only_inputs")), kind).toBe(false);
      expect(JSON.stringify(plan.items)).not.toContain("evidence_only_inputs");
    }
    // A cwd_from producer gates its reader even when it also appears as an input.
    const plan = buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review") });
    expect(item(plan, "code_review").depends_on).toEqual(["spec_review", "author"]);
    expect(item(plan, "code_review").inputs).toContainEqual({ from: "author", part: "diff" });
  });

  it("treats the prior verdicts of a delta re-review as evidence, not as the approval gate", () => {
    const delta = buildDeltaReviewSubtasks({ repair_id: "author", prior_review_ids: ["spec_review", "code_review"], round: 2 });
    const plan = buildPlanPreview({ config: loadConfig(), workflow: spec("two_stage_review", { tier: "high_stakes" }), subtasks: delta });
    expect(item(plan, "spec_review_r2")).toMatchObject({ depends_on: ["author", "spec_review", "code_review"], evidence_only_inputs: ["spec_review", "code_review"] });
    // The sequential code delta review is gated by the spec delta review (and the repair worktree), never by the old verdicts.
    expect(item(plan, "code_review_r2").evidence_only_inputs).toEqual(["spec_review", "code_review"]);
    expect(item(plan, "code_review_r2").depends_on).toEqual(expect.arrayContaining(["spec_review_r2", "author"]));
    expect(item(plan, "code_review_r2").evidence_only_inputs).not.toContain("spec_review_r2");
  });
});
