import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import { DefaultsSchema } from "../../src/config/schema.js";
import {
  MAX_TOURNAMENT_ANGLE_CHARS, PlanPreviewError, buildPlanPreview, type BuildPlanPreviewInput, type PlanPreviewItem, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import { expandWorkflow } from "../../src/planner/workflows.js";
import { isolatedGitEnvironment } from "../../src/runtime/guard.js";
import { applyIntegration, buildBlindJudgeBundle, checkIntegration, stageIntegration, type IntegrationCandidate } from "../../src/runtime/integrate.js";
import {
  PlanLedger, THROTTLE_ERROR_CODES, buildPersistedPlanRecord, computePlanProgress, evaluatePlanBudget, withLedgerFileLock, withPlanEventsLock,
  type PersistedPlanRecord,
} from "../../src/runtime/plan-ledger.js";
import { captureWorktreeArtifact, createWorktree } from "../../src/runtime/worktree.js";
import type { JobRecord, PlanBudgetPolicy, PlanBudgetUsage, VerificationEvidence } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const NOW = Date.parse("2026-11-26T00:00:00Z");
const DAY_MS = 86_400_000;

type Defaults = ConfigSnapshot["defaults"];

function loadConfig(mutate?: (defaults: Defaults) => void): ConfigSnapshot {
  const config = structuredClone(new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => new Date(NOW) }).load());
  mutate?.(config.defaults);
  return config;
}

function previewError(run: () => unknown): PlanPreviewError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlanPreviewError);
    return error as PlanPreviewError;
  }
  throw new Error("Expected the plan preview to be refused.");
}

const SOLVE: PlanSubtaskInput = { id: "solve", title: "Solve it", task_type: "implementation", mode: "write", isolation: "worktree" };
const WORK: PlanSubtaskInput = { id: "work", title: "Do the work", task_type: "implementation", mode: "write", isolation: "worktree" };

function tournament(candidates: number, angles?: unknown, extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput {
  return { ...SOLVE, candidates, diversity: "same", ...(angles !== undefined ? { angles: angles as string[] } : {}), ...extra };
}

function itemById(items: PlanPreviewItem[], id: string): PlanPreviewItem {
  const found = items.find((item) => item.id === id);
  if (!found) throw new Error(`No plan item ${id}`);
  return found;
}

describe("config defaults", () => {
  it("adds backward-compatible swarm-control defaults that leave every control off", () => {
    expect(DefaultsSchema.parse({})).toMatchObject({
      require_verified_apply: false, max_jobs_per_plan: 0, max_wall_clock_sec_per_plan: 0, max_cost_usd_per_plan: 0,
      plan_wind_down_ratio: 0.9, max_consecutive_plan_failures: 0,
    });
    expect(loadConfig().defaults).toMatchObject({
      require_verified_apply: false, max_jobs_per_plan: 0, max_wall_clock_sec_per_plan: 0, max_cost_usd_per_plan: 0,
      plan_wind_down_ratio: 0.9, max_consecutive_plan_failures: 0,
    });
  });

  it("bounds every new default", () => {
    for (const bad of [
      { max_jobs_per_plan: -1 }, { max_jobs_per_plan: 1001 }, { max_jobs_per_plan: 1.5 },
      { max_wall_clock_sec_per_plan: 604801 }, { max_cost_usd_per_plan: -0.01 }, { max_cost_usd_per_plan: 10001 },
      { plan_wind_down_ratio: 0.49 }, { plan_wind_down_ratio: 1 }, { max_consecutive_plan_failures: 51 },
      { max_consecutive_plan_failures: -1 }, { require_verified_apply: "yes" },
    ]) {
      expect(DefaultsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(DefaultsSchema.parse({ max_cost_usd_per_plan: 12.5, plan_wind_down_ratio: 0.5, max_jobs_per_plan: 1000 })).toMatchObject({
      max_cost_usd_per_plan: 12.5, plan_wind_down_ratio: 0.5, max_jobs_per_plan: 1000,
    });
  });
});

describe("tournament starting angles", () => {
  const config = loadConfig();
  const ANGLES = ["minimal diff", "  refactor first  ", "test-driven"];

  it("stores a trimmed angle on every candidate and on no judge (subtasks form)", () => {
    const result = buildPlanPreview({ config, subtasks: [tournament(3, ANGLES, { judge_permutations: 2 })] });
    const candidates = [1, 2, 3].map((index) => itemById(result.items, `solve@${index}`));
    expect(candidates.map((item) => item.approach_angle)).toEqual(["minimal diff", "refactor first", "test-driven"]);
    expect(new Set(candidates.map((item) => item.approach_angle)).size).toBe(3);
    for (const id of ["solve.judge", "solve.judge#2"]) {
      const judge = itemById(result.items, id);
      expect(judge.is_judge).toBe(true);
      expect(judge.approach_angle).toBeUndefined();
      expect("approach_angle" in judge).toBe(false);
    }
  });

  it("forwards workflow.angles onto the generated tournament subtask", () => {
    expect(expandWorkflow({ kind: "tournament", candidates: 2, angles: ["a", "b"] }).subtasks[0]).toMatchObject({ candidates: 2, angles: ["a", "b"] });
    const result = buildPlanPreview({
      config, workflow: { kind: "tournament", candidates: 3, angles: ANGLES, judge_permutations: 2, diversity: "same" },
    });
    expect(result.items.filter((item) => item.candidate_index !== undefined).map((item) => item.approach_angle))
      .toEqual(["minimal diff", "refactor first", "test-driven"]);
    expect(result.items.filter((item) => item.is_judge).map((item) => item.approach_angle)).toEqual([undefined, undefined]);
  });

  it("leaves a tournament without angles untouched", () => {
    const result = buildPlanPreview({ config, subtasks: [tournament(2)] });
    expect(result.items.every((item) => !("approach_angle" in item))).toBe(true);
  });

  it("refuses malformed angles with INVALID_INPUT", () => {
    const refuse = (subtasks: PlanSubtaskInput[], pattern: RegExp) => {
      const error = previewError(() => buildPlanPreview({ config, subtasks }));
      expect(error.structured.code).toBe("INVALID_INPUT");
      expect(error.structured.message).toMatch(pattern);
    };
    refuse([tournament(3, ["a", "b"])], /angles length \(2\) must match candidates \(3\)/);
    refuse([tournament(2, ["a", "b", "c"])], /angles length \(3\) must match candidates \(2\)/);
    refuse([tournament(2, ["a", ""])], /angles\[1\] must not be empty/);
    refuse([tournament(2, ["a", "   \t "])], /angles\[1\] must not be empty/);
    refuse([tournament(2, ["a", "x".repeat(MAX_TOURNAMENT_ANGLE_CHARS + 1)])], /at most 300 characters/);
    refuse([tournament(2, ["a", 7])], /list of strings/);
    refuse([{ ...WORK, angles: ["only"] }], /angles require candidates >= 2/);
    refuse([{ ...WORK, candidates: 1, angles: ["only"] }], /angles require candidates >= 2/);
  });

  it("accepts an angle of exactly 300 characters, counted after trimming", () => {
    const edge = "y".repeat(MAX_TOURNAMENT_ANGLE_CHARS);
    const result = buildPlanPreview({ config, subtasks: [tournament(2, [`  ${edge}  `, "b"])] });
    expect(itemById(result.items, "solve@1").approach_angle).toBe(edge);
    expect(MAX_TOURNAMENT_ANGLE_CHARS).toBe(300);
  });

  it("refuses angles on every non-tournament workflow", () => {
    for (const kind of ["design_consult", "ultraplan", "two_stage_review", "spec_driven", "research_review"] as const) {
      const error = previewError(() => buildPlanPreview({ config, workflow: { kind, angles: ["a", "b"] } }));
      expect(error.structured.code, kind).toBe("INVALID_INPUT");
      expect(error.structured.message).toMatch(/angles are only supported on tournament workflows/);
    }
  });

  it("checks workflow.angles against the effective candidate count", () => {
    const wrongLength = previewError(() => buildPlanPreview({ config, workflow: { kind: "tournament", candidates: 3, angles: ["a", "b"] } }));
    expect(wrongLength.structured).toMatchObject({ code: "INVALID_INPUT" });
    expect(wrongLength.structured.message).toMatch(/angles length \(2\) must match candidates \(3\)/);
    // The default tournament has two candidates.
    expect(buildPlanPreview({ config, workflow: { kind: "tournament", angles: ["a", "b"] } }).items
      .filter((item) => item.candidate_index !== undefined)).toHaveLength(2);
  });

  it("persists approach_angle on candidate nodes only, across a save and reload", async () => {
    const root = await mkdtemp(join(tmpdir(), "orch-swarm-angles-"));
    try {
      const ledger = new PlanLedger(join(root, "plans"));
      const preview = buildPlanPreview({ config, subtasks: [tournament(3, ANGLES, { judge_permutations: 2 })] });
      // A judge must stay blind even if something upstream attached an angle to it.
      itemById(preview.items, "solve.judge").approach_angle = "leaked";
      const record = buildPersistedPlanRecord(preview);
      expect(record.nodes["solve.judge"].approach_angle).toBeUndefined();
      await ledger.savePlan(record);
      const loaded = (await ledger.loadPlan(record.plan_id))!;
      expect([1, 2, 3].map((index) => loaded.nodes[`solve@${index}`].approach_angle)).toEqual(["minimal diff", "refactor first", "test-driven"]);
      expect(loaded.nodes["solve.judge"].approach_angle).toBeUndefined();
      expect(loaded.nodes["solve.judge#2"].approach_angle).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("plan budget and circuit breaker validation", () => {
  const request = (config: ConfigSnapshot, extra: Partial<BuildPlanPreviewInput>) => buildPlanPreview({ config, subtasks: [WORK], ...extra });
  const refusal = (config: ConfigSnapshot, extra: Partial<BuildPlanPreviewInput>) => previewError(() => request(config, extra)).structured;

  it("sets nothing when neither the operator nor the caller asks for a limit", () => {
    const result = request(loadConfig(), {});
    expect(result.budget_policy).toBeUndefined();
    expect(result.kill_after_consecutive_failures).toBeUndefined();
    expect("budget_policy" in result).toBe(false);
  });

  it("resolves a caller budget with the default wind-down ratio and a free token limit", () => {
    const result = request(loadConfig(), {
      budget: { max_jobs: 7, max_wall_clock_sec: 600, max_output_tokens: 5_000_000, max_cost_usd: 2.5 }, kill_after_consecutive_failures: 4,
    });
    expect(result.budget_policy).toEqual({
      max_jobs: 7, max_wall_clock_sec: 600, max_output_tokens: 5_000_000, max_cost_usd: 2.5, wind_down_ratio: 0.9,
    });
    expect(result.kill_after_consecutive_failures).toBe(4);
    expect(request(loadConfig(), { budget: { max_output_tokens: 10, wind_down_ratio: 0.6 } }).budget_policy)
      .toEqual({ max_output_tokens: 10, wind_down_ratio: 0.6 });
  });

  it("inherits the operator's caps when the request omits them", () => {
    const config = loadConfig((defaults) => {
      defaults.max_jobs_per_plan = 20;
      defaults.max_wall_clock_sec_per_plan = 3600;
      defaults.max_cost_usd_per_plan = 5;
      defaults.plan_wind_down_ratio = 0.8;
      defaults.max_consecutive_plan_failures = 5;
    });
    const result = request(config, {});
    expect(result.budget_policy).toEqual({ max_jobs: 20, max_wall_clock_sec: 3600, max_cost_usd: 5, wind_down_ratio: 0.8 });
    expect(result.kill_after_consecutive_failures).toBe(5);
    expect(request(config, { budget: { max_output_tokens: 99 } }).budget_policy)
      .toEqual({ max_jobs: 20, max_wall_clock_sec: 3600, max_output_tokens: 99, max_cost_usd: 5, wind_down_ratio: 0.8 });
  });

  it("allows tightening and an equal value, and refuses widening with SANDBOX_POLICY_VIOLATION", () => {
    const config = loadConfig((defaults) => {
      defaults.max_jobs_per_plan = 20;
      defaults.max_wall_clock_sec_per_plan = 3600;
      defaults.max_cost_usd_per_plan = 5;
      defaults.max_consecutive_plan_failures = 5;
    });
    expect(request(config, { budget: { max_jobs: 10, max_wall_clock_sec: 60, max_cost_usd: 0.5 }, kill_after_consecutive_failures: 2 }))
      .toMatchObject({ budget_policy: { max_jobs: 10, max_wall_clock_sec: 60, max_cost_usd: 0.5 }, kill_after_consecutive_failures: 2 });
    expect(request(config, { budget: { max_jobs: 20, max_wall_clock_sec: 3600, max_cost_usd: 5 }, kill_after_consecutive_failures: 5 }))
      .toMatchObject({ budget_policy: { max_jobs: 20, max_wall_clock_sec: 3600, max_cost_usd: 5 }, kill_after_consecutive_failures: 5 });
    for (const widened of [
      { budget: { max_jobs: 21 } }, { budget: { max_wall_clock_sec: 3601 } }, { budget: { max_cost_usd: 5.01 } },
      { kill_after_consecutive_failures: 6 },
    ] satisfies Partial<BuildPlanPreviewInput>[]) {
      expect(refusal(config, widened), JSON.stringify(widened)).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION" });
    }
  });

  it("always refuses a later wind-down than defaults.plan_wind_down_ratio, with or without an operator cap", () => {
    const capped = loadConfig((defaults) => { defaults.max_jobs_per_plan = 20; });
    expect(refusal(capped, { budget: { wind_down_ratio: 0.95 } })).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION" });
    expect(request(capped, { budget: { wind_down_ratio: 0.9 } }).budget_policy?.wind_down_ratio).toBe(0.9);
    expect(request(capped, { budget: { wind_down_ratio: 0.6 } }).budget_policy?.wind_down_ratio).toBe(0.6);
    const costCapped = loadConfig((defaults) => { defaults.max_cost_usd_per_plan = 1; defaults.plan_wind_down_ratio = 0.7; });
    expect(refusal(costCapped, { budget: { wind_down_ratio: 0.71 } })).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION" });
    // No operator cap is active here (only a caller limit): the operator's ratio still cannot be widened.
    expect(refusal(loadConfig(), { budget: { max_jobs: 5, wind_down_ratio: 0.99 } })).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION" });
    // Even with only max_output_tokens requested and the operator's ratio at 0.7, widening to 0.99 is refused; 0.7 and below pass.
    const ratioOnly = loadConfig((defaults) => { defaults.plan_wind_down_ratio = 0.7; });
    expect(refusal(ratioOnly, { budget: { max_output_tokens: 10, wind_down_ratio: 0.99 } })).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION" });
    expect(request(ratioOnly, { budget: { max_output_tokens: 10, wind_down_ratio: 0.7 } }).budget_policy?.wind_down_ratio).toBe(0.7);
    expect(request(ratioOnly, { budget: { max_output_tokens: 10, wind_down_ratio: 0.5 } }).budget_policy?.wind_down_ratio).toBe(0.5);
  });

  it("rejects out-of-range values with INVALID_INPUT", () => {
    const config = loadConfig();
    for (const bad of [
      { budget: { max_jobs: 0 } }, { budget: { max_jobs: 1001 } }, { budget: { max_jobs: 1.5 } }, { budget: { max_jobs: Number.NaN } },
      { budget: { max_wall_clock_sec: 0 } }, { budget: { max_wall_clock_sec: 604801 } },
      { budget: { max_output_tokens: 0 } }, { budget: { max_output_tokens: 100_000_001 } },
      { budget: { max_cost_usd: 0 } }, { budget: { max_cost_usd: -1 } }, { budget: { max_cost_usd: 10_000.5 } },
      { budget: { max_cost_usd: Number.POSITIVE_INFINITY } },
      { budget: { wind_down_ratio: 0.49 } }, { budget: { wind_down_ratio: 1 } },
      { kill_after_consecutive_failures: 0 }, { kill_after_consecutive_failures: 51 }, { kill_after_consecutive_failures: 2.5 },
      { budget: { max_jobs: "5" } }, { budget: "lots" }, { budget: [] }, { budget: { max_goats: 3 } },
    ] as unknown as Partial<BuildPlanPreviewInput>[]) {
      expect(refusal(config, bad), JSON.stringify(bad)).toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(request(config, { budget: { max_jobs: 1000, max_wall_clock_sec: 604800, max_output_tokens: 100_000_000, max_cost_usd: 10_000 }, kill_after_consecutive_failures: 50 })
      .budget_policy).toMatchObject({ max_jobs: 1000, max_cost_usd: 10_000 });
  });

  it("validates bounds before the tighten-only check", () => {
    const config = loadConfig((defaults) => { defaults.max_jobs_per_plan = 20; });
    expect(refusal(config, { budget: { max_jobs: 5000 } })).toMatchObject({ code: "INVALID_INPUT" });
  });

  it("carries the resolved policy into the persisted plan with empty usage", () => {
    const record = buildPersistedPlanRecord(request(loadConfig(), { budget: { max_jobs: 3 }, kill_after_consecutive_failures: 2 }));
    expect(record.budget_policy).toEqual({ max_jobs: 3, wind_down_ratio: 0.9 });
    expect(record.kill_after_consecutive_failures).toBe(2);
    expect(record.budget_usage).toMatchObject({ admitted_jobs: 0, consecutive_failures: 0, admitted_job_ids: [] });
    const plain = buildPersistedPlanRecord(request(loadConfig(), {}));
    expect(plain.budget_policy).toBeUndefined();
    expect(plain.budget_usage).toBeUndefined();
    expect(plain.halt_state).toBeUndefined();
  });
});

function usage(patch: Partial<PlanBudgetUsage> = {}): PlanBudgetUsage {
  return {
    admitted_jobs: 0, admitted_job_ids: [], counted_job_ids: [], output_tokens: 0, cost_usd: 0, jobs_with_cost: 0,
    jobs_without_cost: 0, consecutive_failures: 0, recent_failure_job_ids: [], ...patch,
  };
}

describe("evaluatePlanBudget", () => {
  const policy = (patch: Partial<PlanBudgetPolicy>): PlanBudgetPolicy => ({ wind_down_ratio: 0.9, ...patch });

  it("is undefined without a policy or an active limit", () => {
    expect(evaluatePlanBudget({})).toBeUndefined();
    expect(evaluatePlanBudget({ budget_policy: policy({}), budget_usage: usage() })).toBeUndefined();
    expect(evaluatePlanBudget({ budget_policy: policy({ max_jobs: 0 }) })).toBeUndefined();
  });

  it("walks ok -> wind_down at 90% -> exhausted at 100% on the jobs limit", () => {
    const at = (admitted: number) => evaluatePlanBudget({ budget_policy: policy({ max_jobs: 10 }), budget_usage: usage({ admitted_jobs: admitted }) })!;
    expect(at(0)).toMatchObject({ state: "ok", max_ratio: 0 });
    expect(at(0).triggering_metric).toBeUndefined();
    expect(at(8)).toMatchObject({ state: "ok", triggering_metric: "jobs", max_ratio: 0.8 });
    expect(at(9)).toMatchObject({ state: "wind_down", triggering_metric: "jobs", max_ratio: 0.9 });
    expect(at(10)).toMatchObject({ state: "exhausted", max_ratio: 1, limits: { max_jobs: 10 }, used: { jobs: 10 } });
    expect(at(12).state).toBe("exhausted");
  });

  it("honors a custom wind-down ratio", () => {
    const at = (admitted: number) =>
      evaluatePlanBudget({ budget_policy: { max_jobs: 10, wind_down_ratio: 0.5 }, budget_usage: usage({ admitted_jobs: admitted }) })!;
    expect(at(4).state).toBe("ok");
    expect(at(5)).toMatchObject({ state: "wind_down", wind_down_ratio: 0.5 });
  });

  it("measures wall clock from the first admission", () => {
    const first = new Date(NOW).toISOString();
    const at = (elapsedMs: number) => evaluatePlanBudget(
      { budget_policy: policy({ max_wall_clock_sec: 100 }), budget_usage: usage({ first_admitted_at: first, admitted_jobs: 1 }) }, NOW + elapsedMs)!;
    expect(at(10_000)).toMatchObject({ state: "ok", used: { wall_clock_sec: 10 } });
    expect(at(90_000)).toMatchObject({ state: "wind_down", triggering_metric: "wall_clock_sec", used: { wall_clock_sec: 90 } });
    expect(at(100_000)).toMatchObject({ state: "exhausted", max_ratio: 1 });
    // A clock behind the first admission never goes negative, and no first admission means no elapsed time.
    expect(at(-5_000).used.wall_clock_sec).toBe(0);
    expect(evaluatePlanBudget({ budget_policy: policy({ max_wall_clock_sec: 100 }), budget_usage: usage() }, NOW + 1e9)!.used.wall_clock_sec).toBe(0);
  });

  it("reports the metric with the highest ratio across all limits", () => {
    const status = evaluatePlanBudget({
      budget_policy: policy({ max_jobs: 100, max_output_tokens: 1000, max_cost_usd: 10 }),
      budget_usage: usage({ admitted_jobs: 10, output_tokens: 950, cost_usd: 2 }),
    })!;
    expect(status).toMatchObject({ state: "wind_down", triggering_metric: "output_tokens", max_ratio: 0.95 });
    expect(status.used).toMatchObject({ jobs: 10, output_tokens: 950, cost_usd: 2 });
    const cost = evaluatePlanBudget({ budget_policy: policy({ max_cost_usd: 1 }), budget_usage: usage({ cost_usd: 1.25 }) })!;
    expect(cost).toMatchObject({ state: "exhausted", triggering_metric: "cost_usd" });
  });

  it("reports cost coverage truthfully", () => {
    const coverage = (withCost: number, withoutCost: number) => evaluatePlanBudget({
      budget_policy: policy({ max_cost_usd: 10 }), budget_usage: usage({ jobs_with_cost: withCost, jobs_without_cost: withoutCost }),
    })!;
    expect(coverage(0, 0)).toMatchObject({ cost_coverage: "complete", jobs_with_cost: 0, jobs_without_cost: 0 });
    expect(coverage(4, 0).cost_coverage).toBe("complete");
    expect(coverage(0, 3)).toMatchObject({ cost_coverage: "none", jobs_without_cost: 3 });
    expect(coverage(2, 1)).toMatchObject({ cost_coverage: "partial", jobs_with_cost: 2, jobs_without_cost: 1 });
  });

  it("reports output-token coverage the same way, and complete for a usage recorded before the counters existed", () => {
    const coverage = (withTokens: number, withoutTokens: number) => evaluatePlanBudget({
      budget_policy: policy({ max_output_tokens: 1_000 }),
      budget_usage: usage({ jobs_with_output_tokens: withTokens, jobs_without_output_tokens: withoutTokens }),
    })!;
    expect(coverage(0, 0)).toMatchObject({ token_coverage: "complete", jobs_with_output_tokens: 0, jobs_without_output_tokens: 0 });
    expect(coverage(3, 0).token_coverage).toBe("complete");
    expect(coverage(0, 2)).toMatchObject({ token_coverage: "none", jobs_without_output_tokens: 2 });
    expect(coverage(1, 1)).toMatchObject({ token_coverage: "partial", jobs_with_output_tokens: 1, jobs_without_output_tokens: 1 });
    const legacy = evaluatePlanBudget({ budget_policy: policy({ max_jobs: 5 }), budget_usage: usage() })!;
    expect(legacy).toMatchObject({ token_coverage: "complete", jobs_with_output_tokens: 0, jobs_without_output_tokens: 0 });
  });
});

describe("PlanLedger budget, halt and verification", () => {
  const config = loadConfig();
  let root: string;
  let dir: string;
  let ledger: PlanLedger;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-swarm-ledger-"));
    dir = join(root, "plans");
    ledger = new PlanLedger(dir);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function savePlan(extra: Partial<BuildPlanPreviewInput> = {}, subtasks: PlanSubtaskInput[] = [WORK]): Promise<string> {
    const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks, ...extra }));
    await ledger.savePlan(record);
    return record.plan_id;
  }
  async function load(planId: string): Promise<PersistedPlanRecord> {
    const plan = await ledger.loadPlan(planId);
    if (!plan) throw new Error("Plan did not load.");
    return plan;
  }

  describe("reservePlanAdmission", () => {
    it("admits without writing anything when the plan has no budget", async () => {
      const planId = await savePlan();
      const before = await load(planId);
      await expect(ledger.reservePlanAdmission(planId, { jobId: "j1" }))
        .resolves.toEqual({ allowed: true, already_counted: false, entered_wind_down: false });
      expect(await load(planId)).toEqual(before);
    });

    it("fails closed on a missing ledger instead of lifting its limits", async () => {
      await expect(ledger.reservePlanAdmission("plan_missing", { jobId: "j1" }))
        .resolves.toEqual({ allowed: false, reason: "plan_missing" });
      await savePlan();
      await expect(ledger.reservePlanAdmission("plan_other", { jobId: "j1" }))
        .resolves.toEqual({ allowed: false, reason: "plan_missing" });
      await expect(ledger.checkPlanAdmissionState("plan_other")).resolves.toEqual({ allowed: false, reason: "plan_missing" });
    });

    it("counts each job once and is idempotent on a repeated job ID", async () => {
      const planId = await savePlan({ budget: { max_jobs: 10 } });
      const first = await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      expect(first).toMatchObject({ allowed: true, already_counted: false, entered_wind_down: false, budget: { state: "ok", used: { jobs: 1 } } });
      const again = await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW + 1000 });
      expect(again).toMatchObject({ allowed: true, already_counted: true, entered_wind_down: false, budget: { used: { jobs: 1 } } });
      const stored = (await load(planId)).budget_usage!;
      expect(stored).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["j1"], first_admitted_at: new Date(NOW).toISOString() });
    });

    it("signals the wind-down crossing once, skips only new nodes, and lets continuations finish", async () => {
      const planId = await savePlan({ budget: { max_jobs: 10 } });
      for (let index = 1; index <= 8; index++) {
        expect(await ledger.reservePlanAdmission(planId, { jobId: `j${index}`, isNewNode: true, respectWindDown: true }))
          .toMatchObject({ allowed: true, entered_wind_down: false });
      }
      const crossing = await ledger.reservePlanAdmission(planId, { jobId: "j9", isNewNode: true, respectWindDown: true });
      expect(crossing).toMatchObject({ allowed: true, entered_wind_down: true, budget: { state: "wind_down" } });

      const skipped = await ledger.reservePlanAdmission(planId, { jobId: "j10", isNewNode: true, respectWindDown: true });
      expect(skipped).toMatchObject({ allowed: false, reason: "budget_wind_down", budget: { state: "wind_down" } });
      expect((await load(planId)).budget_usage!.admitted_jobs).toBe(9);
      expect((await load(planId)).halt_state).toBeUndefined();

      // Neither a continuation, nor a caller that does not respect wind-down, nor a non-new node is refused.
      expect(await ledger.reservePlanAdmission(planId, { jobId: "repair-a", isNewNode: true, isContinuation: true, respectWindDown: true }))
        .toMatchObject({ allowed: true, budget: { state: "exhausted" } });
      const afterReload = await load(planId);
      expect(afterReload.budget_usage!.admitted_jobs).toBe(10);
      expect(afterReload.halt_state).toBeUndefined();
    });

    it("does not skip a new node at wind-down unless the caller respects it", async () => {
      const planId = await savePlan({ budget: { max_jobs: 10 } });
      for (let index = 1; index <= 9; index++) await ledger.reservePlanAdmission(planId, { jobId: `j${index}` });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "free", isNewNode: true })).toMatchObject({ allowed: true });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "kept", isNewNode: false, respectWindDown: true }))
        .toMatchObject({ allowed: false, reason: "budget_exhausted" });
    });

    it("refuses at 100%, halts the plan, pauses auto-advance, and keeps refusing as halted", async () => {
      const planId = await savePlan({ budget: { max_jobs: 2 }, kill_after_consecutive_failures: 3 });
      await ledger.reservePlanAdmission(planId, { jobId: "j1" });
      await ledger.reservePlanAdmission(planId, { jobId: "j2" });
      const refused = await ledger.reservePlanAdmission(planId, { jobId: "j3", nowMs: NOW });
      expect(refused).toMatchObject({
        allowed: false, reason: "budget_exhausted", budget: { state: "exhausted", triggering_metric: "jobs" },
        halt_state: { reason: "budget_exhausted", triggering_metric: "jobs", next_step: "ask_user", halted_at: new Date(NOW).toISOString() },
      });
      const stored = await load(planId);
      expect(stored.auto_advance_paused).toBe(true);
      expect(stored.halt_state).toMatchObject({ reason: "budget_exhausted" });
      expect(stored.budget_usage!.admitted_jobs).toBe(2);

      expect(await ledger.reservePlanAdmission(planId, { jobId: "j4", isContinuation: true }))
        .toMatchObject({ allowed: false, reason: "plan_halted", halt_state: { reason: "budget_exhausted" } });
    });

    it("rolls an admission back cleanly and ignores unknown jobs", async () => {
      const planId = await savePlan({ budget: { max_jobs: 3 } });
      await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      await ledger.reservePlanAdmission(planId, { jobId: "j2", nowMs: NOW });
      await ledger.rollbackPlanAdmission(planId, "j2");
      await ledger.rollbackPlanAdmission(planId, "never-admitted");
      expect((await load(planId)).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["j1"] });
      // The freed slot is usable again, and a repeated rollback cannot go below the real count.
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j2" })).toMatchObject({ allowed: true, already_counted: false });
      await ledger.rollbackPlanAdmission(planId, "j2");
      await ledger.rollbackPlanAdmission(planId, "j2");
      await ledger.rollbackPlanAdmission(planId, "j1");
      const emptied = (await load(planId)).budget_usage!;
      expect(emptied).toMatchObject({ admitted_jobs: 0, admitted_job_ids: [] });
      expect(emptied.first_admitted_at).toBeUndefined();
      await expect(ledger.rollbackPlanAdmission("plan_missing", "j1")).resolves.toEqual({ cleared_halt: false, restored_auto_advance: false });
    });

    it("serializes concurrent admissions so the jobs cap is never overshot", async () => {
      const planId = await savePlan({ budget: { max_jobs: 5 } });
      const results = await Promise.all(Array.from({ length: 12 }, (_unused, index) => ledger.reservePlanAdmission(planId, { jobId: `c${index}` })));
      expect(results.filter((result) => result.allowed)).toHaveLength(5);
      expect((await load(planId)).budget_usage!.admitted_jobs).toBe(5);
    });

    it("refuses on the wall clock without any admission count", async () => {
      const planId = await savePlan({ budget: { max_wall_clock_sec: 100 } });
      await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j2", nowMs: NOW + 91_000, isNewNode: true, respectWindDown: true }))
        .toMatchObject({ allowed: false, reason: "budget_wind_down" });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j2", nowMs: NOW + 100_000 }))
        .toMatchObject({ allowed: false, reason: "budget_exhausted", halt_state: { triggering_metric: "wall_clock_sec" } });
    });
  });

  describe("recordPlanTerminalUsage", () => {
    const fail = (ledgerInstance: PlanLedger, planId: string, jobId: string, extra: { errorCode?: string; status?: "failed" | "timed_out" } = {}) =>
      ledgerInstance.recordPlanTerminalUsage(planId, { jobId, status: extra.status ?? "failed", errorCode: extra.errorCode ?? "NON_ZERO_EXIT" });

    it("does nothing for a plan without a budget or breaker, and for a non-terminal status", async () => {
      const plain = await savePlan();
      const before = await load(plain);
      expect(await ledger.recordPlanTerminalUsage(plain, { jobId: "j1", status: "failed", outputTokens: 5 }))
        .toEqual({ newly_halted: false, entered_wind_down: false });
      expect(await load(plain)).toEqual(before);
      const tracked = await savePlan({ budget: { max_jobs: 5 } });
      expect(await ledger.recordPlanTerminalUsage(tracked, { jobId: "j1", status: "running" })).toMatchObject({ newly_halted: false });
      expect((await load(tracked)).budget_usage!.counted_job_ids).toEqual([]);
      expect(await ledger.recordPlanTerminalUsage("plan_missing", { jobId: "j1", status: "failed" })).toEqual({ newly_halted: false, entered_wind_down: false });
    });

    it("accumulates tokens and cost once per job and tracks cost coverage", async () => {
      const planId = await savePlan({ budget: { max_cost_usd: 10, max_output_tokens: 10_000 } });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "a", status: "completed", outputTokens: 100, costUsd: 0.5 });
      const partial = await ledger.recordPlanTerminalUsage(planId, { jobId: "b", status: "completed", outputTokens: 50 });
      expect(partial.budget).toMatchObject({
        cost_coverage: "partial", jobs_with_cost: 1, jobs_without_cost: 1, used: { output_tokens: 150, cost_usd: 0.5 },
      });
      // A repeat of an already counted job changes nothing.
      const repeated = await ledger.recordPlanTerminalUsage(planId, { jobId: "a", status: "completed", outputTokens: 9_999, costUsd: 9 });
      expect(repeated).toMatchObject({ newly_halted: false, entered_wind_down: false, budget: { used: { output_tokens: 150, cost_usd: 0.5 } } });
      // Garbage usage figures never poison the totals.
      await ledger.recordPlanTerminalUsage(planId, { jobId: "c", status: "completed", outputTokens: Number.NaN, costUsd: -1 });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "d", status: "completed", outputTokens: Number.POSITIVE_INFINITY, costUsd: Number.NaN });
      const stored = (await load(planId)).budget_usage!;
      expect(stored).toMatchObject({
        output_tokens: 150, cost_usd: 0.5, jobs_with_cost: 1, jobs_without_cost: 3, jobs_with_output_tokens: 2, jobs_without_output_tokens: 2,
      });
      expect(stored.counted_job_ids).toEqual(["a", "b", "c", "d"]);
      expect(evaluatePlanBudget(await load(planId))).toMatchObject({ token_coverage: "partial", cost_coverage: "partial" });
    });

    it("reports none-coverage when no job reported a cost", async () => {
      const planId = await savePlan({ budget: { max_cost_usd: 1 } });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "a", status: "completed" });
      expect((await ledger.recordPlanTerminalUsage(planId, { jobId: "b", status: "failed" })).budget)
        .toMatchObject({ cost_coverage: "none", jobs_with_cost: 0, jobs_without_cost: 2 });
    });

    it("signals the 90% wind-down crossing once and halts at 100% of the token limit", async () => {
      const planId = await savePlan({ budget: { max_output_tokens: 1000 } });
      expect(await ledger.recordPlanTerminalUsage(planId, { jobId: "a", status: "completed", outputTokens: 800 }))
        .toMatchObject({ entered_wind_down: false, newly_halted: false, budget: { state: "ok" } });
      expect(await ledger.recordPlanTerminalUsage(planId, { jobId: "b", status: "completed", outputTokens: 100, nowMs: NOW }))
        .toMatchObject({ entered_wind_down: true, newly_halted: false, budget: { state: "wind_down", triggering_metric: "output_tokens" } });
      expect(await ledger.recordPlanTerminalUsage(planId, { jobId: "c", status: "completed", outputTokens: 5 }))
        .toMatchObject({ entered_wind_down: false, newly_halted: false, budget: { state: "wind_down" } });
      const exhausted = await ledger.recordPlanTerminalUsage(planId, { jobId: "d", status: "completed", outputTokens: 95, nowMs: NOW });
      expect(exhausted).toMatchObject({
        newly_halted: true, entered_wind_down: false, budget: { state: "exhausted" },
        halt_state: { reason: "budget_exhausted", triggering_metric: "output_tokens", next_step: "ask_user", halted_at: new Date(NOW).toISOString() },
      });
      const stored = await load(planId);
      expect(stored.auto_advance_paused).toBe(true);
      expect(stored.halt_state).toMatchObject({ reason: "budget_exhausted" });
      // Already halted: further terminal usage is still counted but never re-halts.
      expect(await ledger.recordPlanTerminalUsage(planId, { jobId: "e", status: "completed", outputTokens: 1 }))
        .toMatchObject({ newly_halted: false, halt_state: { reason: "budget_exhausted" } });
    });

    it("trips PLAN_HALTED after N consecutive non-throttle failures and then refuses admission", async () => {
      const planId = await savePlan({ kill_after_consecutive_failures: 3 });
      expect(await fail(ledger, planId, "f1")).toMatchObject({ newly_halted: false });
      expect(await fail(ledger, planId, "f2", { status: "timed_out", errorCode: "TIMEOUT" })).toMatchObject({ newly_halted: false });
      const tripped = await ledger.recordPlanTerminalUsage(planId, { jobId: "f3", status: "failed", nowMs: NOW });
      expect(tripped).toMatchObject({
        newly_halted: true,
        halt_state: {
          reason: "consecutive_failures", threshold: 3, count: 3, failing_job_ids: ["f1", "f2", "f3"], next_step: "ask_user",
          halted_at: new Date(NOW).toISOString(),
        },
      });
      const stored = await load(planId);
      expect(stored.auto_advance_paused).toBe(true);
      expect(stored.budget_usage).toMatchObject({ consecutive_failures: 3 });
      expect(await fail(ledger, planId, "f4")).toMatchObject({ newly_halted: false, halt_state: { count: 3 } });
      // The halt holds even though this plan has no budget, so a reservation reads the halt, not the budget.
      expect(await ledger.reservePlanAdmission(planId, { jobId: "next" }))
        .toMatchObject({ allowed: false, reason: "plan_halted", halt_state: { reason: "consecutive_failures" } });
    });

    it("resets the streak on a completed job", async () => {
      const planId = await savePlan({ kill_after_consecutive_failures: 3 });
      await fail(ledger, planId, "f1");
      await fail(ledger, planId, "f2");
      await ledger.recordPlanTerminalUsage(planId, { jobId: "ok", status: "completed" });
      expect((await load(planId)).budget_usage).toMatchObject({ consecutive_failures: 0, recent_failure_job_ids: [] });
      await fail(ledger, planId, "f3");
      await fail(ledger, planId, "f4");
      expect((await load(planId)).halt_state).toBeUndefined();
      expect(await fail(ledger, planId, "f5")).toMatchObject({ newly_halted: true, halt_state: { failing_job_ids: ["f3", "f4", "f5"] } });
    });

    it("never counts throttling errors or cancellations as failures", async () => {
      expect([...THROTTLE_ERROR_CODES].sort()).toEqual(["PROVIDER_OVERLOADED", "QUOTA_EXCEEDED", "RATE_LIMITED"]);
      const planId = await savePlan({ kill_after_consecutive_failures: 2 });
      await fail(ledger, planId, "f1");
      for (const [index, code] of ["RATE_LIMITED", "PROVIDER_OVERLOADED", "QUOTA_EXCEEDED"].entries()) {
        expect(await fail(ledger, planId, `t${index}`, { errorCode: code })).toMatchObject({ newly_halted: false });
        expect(await fail(ledger, planId, `to${index}`, { errorCode: code, status: "timed_out" })).toMatchObject({ newly_halted: false });
      }
      expect(await ledger.recordPlanTerminalUsage(planId, { jobId: "x1", status: "cancelled" })).toMatchObject({ newly_halted: false });
      expect(await ledger.recordPlanTerminalUsage(planId, { jobId: "x2", status: "cancelled", errorCode: "CANCELLED" })).toMatchObject({ newly_halted: false });
      let stored = await load(planId);
      expect(stored.budget_usage).toMatchObject({ consecutive_failures: 1, recent_failure_job_ids: ["f1"] });
      expect(stored.halt_state).toBeUndefined();
      // A cancellation neither resets nor adds to the streak: the next real failure trips it.
      expect(await fail(ledger, planId, "f2")).toMatchObject({ newly_halted: true, halt_state: { count: 2, failing_job_ids: ["f1", "f2"] } });
      stored = await load(planId);
      expect(stored.budget_usage!.counted_job_ids).toContain("x2");
    });

    it("counts a failure with no error code, and counts a repeated job ID once", async () => {
      const planId = await savePlan({ kill_after_consecutive_failures: 2 });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "same", status: "failed" });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "same", status: "failed" });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "same", status: "timed_out" });
      expect((await load(planId)).budget_usage).toMatchObject({ consecutive_failures: 1, recent_failure_job_ids: ["same"] });
      expect((await load(planId)).halt_state).toBeUndefined();
    });

    it("bounds the remembered failing job IDs", async () => {
      const planId = await savePlan({ kill_after_consecutive_failures: 50 });
      for (let index = 1; index <= 30; index++) await fail(ledger, planId, `f${index}`);
      const { recent_failure_job_ids, consecutive_failures } = (await load(planId)).budget_usage!;
      expect(consecutive_failures).toBe(30);
      expect(recent_failure_job_ids).toHaveLength(20);
      expect(recent_failure_job_ids.at(-1)).toBe("f30");
      expect(recent_failure_job_ids[0]).toBe("f11");
    });
  });

  describe("plan progress", () => {
    it("surfaces budget and halted state, and neither for a legacy plan", async () => {
      const legacy = computePlanProgress(buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [WORK] })));
      expect(legacy.budget).toBeUndefined();
      expect(legacy.halted).toBeUndefined();
      expect("budget" in legacy).toBe(false);
      expect("halted" in legacy).toBe(false);

      const planId = await savePlan({ budget: { max_jobs: 2, max_cost_usd: 1 }, kill_after_consecutive_failures: 1 });
      await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      const running = computePlanProgress(await load(planId), undefined, { nowMs: NOW });
      expect(running.halted).toBeUndefined();
      expect(running.budget).toMatchObject({
        state: "ok", limits: { max_jobs: 2, max_cost_usd: 1 }, used: { jobs: 1, cost_usd: 0 }, max_ratio: 0.5, triggering_metric: "jobs",
        cost_coverage: "complete", wind_down_ratio: 0.9,
      });

      await ledger.recordPlanTerminalUsage(planId, { jobId: "j1", status: "failed", errorCode: "NON_ZERO_EXIT", costUsd: 0.25, nowMs: NOW });
      const halted = computePlanProgress(await load(planId), undefined, { nowMs: NOW });
      expect(halted.halted).toMatchObject({ reason: "consecutive_failures", threshold: 1, count: 1, next_step: "ask_user", failing_job_ids: ["j1"] });
      expect(halted.budget).toMatchObject({ used: { cost_usd: 0.25 }, cost_coverage: "complete", jobs_with_cost: 1 });
    });

    it("keeps a plan saved before these fields existed fully loadable", async () => {
      const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [WORK] }));
      await ledger.savePlan(record);
      const raw = JSON.parse(await readFile(join(dir, `${record.plan_id}.json`), "utf8")) as Record<string, unknown>;
      for (const key of ["budget_policy", "budget_usage", "kill_after_consecutive_failures", "halt_state"]) expect(raw).not.toHaveProperty(key);
      expect(await load(record.plan_id)).toMatchObject({ plan_id: record.plan_id });
      expect(await ledger.recordPlanTerminalUsage(record.plan_id, { jobId: "j", status: "failed" })).toEqual({ newly_halted: false, entered_wind_down: false });
    });

    it("rejects a damaged budget block instead of silently dropping it", async () => {
      const planId = await savePlan({ budget: { max_jobs: 3 } });
      const path = join(dir, `${planId}.json`);
      const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, any>;
      raw.halt_state = { reason: "teapot", message: "x", halted_at: "now", next_step: "ask_user" };
      await writeFile(path, JSON.stringify(raw));
      expect(await ledger.loadPlan(planId)).toBeUndefined();
    });
  });

  describe("verification records", () => {
    const evidence = (patch: Partial<VerificationEvidence> = {}): VerificationEvidence => ({
      status: "passed", source: "host", candidate_sha: "a".repeat(40), artifact_digest: "b".repeat(64), check_id: "npm test", exit_code: 0,
      source_job_id: "verify-job", summary: "all green", recorded_at: new Date(NOW).toISOString(), ...patch,
    });

    it("clears plan_progress.unverified for the recorded write node", async () => {
      const planId = await savePlan({}, [WORK, { ...WORK, id: "other" }]);
      for (const id of ["work", "other"]) await ledger.updateNode(planId, id, { status: "completed", latest_job_id: `job-${id}` });
      expect(computePlanProgress(await load(planId)).unverified.sort()).toEqual(["other", "work"]);

      expect(await ledger.recordNodeVerification(planId, "work", "passed")).toBe(true);
      const progress = computePlanProgress(await load(planId));
      expect(progress.unverified).toEqual(["other"]);
      expect((await load(planId)).nodes.work.state.verification_status).toBe("passed");

      // A failed verification stays unverified; unknown nodes and plans report false and change nothing.
      expect(await ledger.recordNodeVerification(planId, "other", "failed")).toBe(true);
      expect(computePlanProgress(await load(planId)).unverified).toEqual(["other"]);
      expect(await ledger.recordNodeVerification(planId, "ghost", "passed")).toBe(false);
      expect(await ledger.recordNodeVerification(planId, "__proto__", "passed")).toBe(false);
      expect(await ledger.recordNodeVerification("plan_missing", "work", "passed")).toBe(false);
    });

    it("stores integration verification, survives a status update of the same candidate, and resets for another", async () => {
      const planId = await savePlan();
      const sha = "a".repeat(40);
      await ledger.recordIntegration(planId, { integration_id: "int-1", job_ids: ["job-1"], status: "staged", created_at: new Date(NOW).toISOString(), candidate_sha: sha });
      expect(await ledger.recordIntegrationVerification(planId, "int-1", evidence())).toBe(true);
      expect((await load(planId)).integrations![0].verification).toEqual(evidence());

      await ledger.markIntegrated(planId, ["job-1"], { integrationId: "int-1", candidateSha: sha });
      expect((await load(planId)).integrations![0]).toMatchObject({ status: "applied", verification: { status: "passed", exit_code: 0 } });

      await ledger.recordIntegration(planId, { integration_id: "int-1", job_ids: ["job-1"], status: "staged", created_at: new Date(NOW).toISOString(), candidate_sha: "c".repeat(40) });
      expect((await load(planId)).integrations![0].verification).toBeUndefined();

      expect(await ledger.recordIntegrationVerification(planId, "no-such-integration", evidence())).toBe(false);
      expect(await ledger.recordIntegrationVerification("plan_missing", "int-1", evidence())).toBe(false);
    });

    it("redacts secrets in a stored verification summary", async () => {
      const planId = await savePlan();
      await ledger.recordIntegration(planId, { integration_id: "int-1", job_ids: ["job-1"], status: "staged", created_at: new Date(NOW).toISOString() });
      const secret = "local-test-value-for-redaction";
      await ledger.recordIntegrationVerification(planId, "int-1", evidence({ summary: `Authorization: Bearer ${secret}` }));
      expect(await readFile(join(dir, `${planId}.json`), "utf8")).not.toContain(secret);
    });
  });

  describe("pruning", () => {
    it("removes the event log of a pruned plan and keeps the one of a plan that stays", async () => {
      const old = await savePlan();
      const recent = await savePlan();
      const eventsDir = join(dir, "events");
      await mkdir(eventsDir, { recursive: true });
      await writeFile(join(eventsDir, `${old}.jsonl`), "{}\n");
      await writeFile(join(eventsDir, `${recent}.jsonl`), "{}\n");
      const longAgo = new Date(NOW - 30 * DAY_MS);
      await utimes(join(dir, `${old}.json`), longAgo, longAgo);
      const oldRecord = await load(old);
      oldRecord.updated_at = longAgo.toISOString();
      oldRecord.created_at = longAgo.toISOString();
      await ledger.savePlan(oldRecord);
      await utimes(join(dir, `${old}.json`), longAgo, longAgo);

      const result = await ledger.pruneOldPlans({ retentionDays: 7, maxTotalBytes: 0, now: NOW });
      expect(result.removed).toBe(1);
      expect(await ledger.loadPlan(old)).toBeUndefined();
      await expect(readFile(join(eventsDir, `${old}.jsonl`))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(eventsDir, `${recent}.jsonl`), "utf8")).toBe("{}\n");
      expect(await ledger.loadPlan(recent)).toBeDefined();
    });

    it("prunes a plan that never had an event log, and never lists the events directory as a plan", async () => {
      const old = await savePlan();
      await mkdir(join(dir, "events"), { recursive: true });
      const longAgo = new Date(NOW - 30 * DAY_MS);
      const record = await load(old);
      await ledger.savePlan({ ...record, updated_at: longAgo.toISOString(), created_at: longAgo.toISOString() });
      expect((await ledger.listPlans()).map((plan) => plan.plan_id)).toEqual([old]);
      expect((await ledger.pruneOldPlans({ retentionDays: 7, maxTotalBytes: 0, now: NOW })).removed).toBe(1);
    });

    it("counts journal bytes against the byte cap and frees them with the plan", async () => {
      const older = await savePlan();
      const newer = await savePlan();
      const eventsDir = join(dir, "events");
      await mkdir(eventsDir, { recursive: true });
      const journal = "x".repeat(4_000);
      await writeFile(join(eventsDir, `${older}.jsonl`), journal);
      const olderRecord = await load(older);
      const newerRecord = await load(newer);
      await ledger.savePlan({ ...olderRecord, updated_at: new Date(NOW - 2 * DAY_MS).toISOString() });
      await ledger.savePlan({ ...newerRecord, updated_at: new Date(NOW - DAY_MS).toISOString() });
      const planBytes = (await stat(join(dir, `${older}.json`))).size + (await stat(join(dir, `${newer}.json`))).size;
      // The plans alone fit the cap exactly; only the journal pushes the ledger over it, and the oldest plan goes.
      const result = await ledger.pruneOldPlans({ retentionDays: 0, maxTotalBytes: planBytes, now: NOW });
      expect(result.removed).toBe(1);
      expect(result.freedBytes).toBeGreaterThan(journal.length);
      expect(await ledger.loadPlan(older)).toBeUndefined();
      expect(await ledger.loadPlan(newer)).toBeDefined();
      await expect(stat(join(eventsDir, `${older}.jsonl`))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("prunes orphan journals whose plan no longer exists and leaves foreign files alone", async () => {
      const kept = await savePlan();
      const eventsDir = join(dir, "events");
      await mkdir(eventsDir, { recursive: true });
      await writeFile(join(eventsDir, `${kept}.jsonl`), "{}\n");
      await writeFile(join(eventsDir, "plan_gone.jsonl"), "{}\n");
      await writeFile(join(eventsDir, "notes.txt"), "keep me");
      await mkdir(join(eventsDir, "dir.jsonl"));
      const result = await ledger.pruneOldPlans({ retentionDays: 0, maxTotalBytes: 0, now: NOW });
      expect(result.removed).toBe(0);
      expect(result.freedBytes).toBeGreaterThanOrEqual(3);
      await expect(stat(join(eventsDir, "plan_gone.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(eventsDir, `${kept}.jsonl`), "utf8")).toBe("{}\n");
      expect(await readFile(join(eventsDir, "notes.txt"), "utf8")).toBe("keep me");
      expect((await stat(join(eventsDir, "dir.jsonl"))).isDirectory()).toBe(true);
    });

    it("revalidates the events directory after the journal lock: one swapped to a symlink while waiting is never unlinked through", async () => {
      const gone = await savePlan();
      const eventsDir = join(dir, "events");
      await mkdir(eventsDir, { recursive: true });
      await writeFile(join(eventsDir, `${gone}.jsonl`), "{}\n");
      const outside = join(root, "outside-swap");
      await mkdir(outside);
      await writeFile(join(outside, `${gone}.jsonl`), "precious");
      const record = await load(gone);
      const longAgo = new Date(NOW - 30 * DAY_MS).toISOString();
      await ledger.savePlan({ ...record, updated_at: longAgo, created_at: longAgo });

      let release!: () => void;
      const held = new Promise<void>((resolveHeld) => { release = resolveHeld; });
      let acquired!: () => void;
      const holding = new Promise<void>((resolveHolding) => { acquired = resolveHolding; });
      const holder = withPlanEventsLock(dir, gone, 5_000, async () => { acquired(); await held; });
      await holding;
      // The prune passes its pre-lock check against the real directory, then waits for the journal lock held above.
      const pruning = ledger.pruneOldPlans({ retentionDays: 7, maxTotalBytes: 0, now: NOW });
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
      await rename(eventsDir, `${eventsDir}-real`);
      await symlink(outside, eventsDir, "dir");
      release();
      await holder;
      expect((await pruning).removed).toBe(1);
      expect(await readFile(join(outside, `${gone}.jsonl`), "utf8")).toBe("precious");
      expect(await readFile(join(`${eventsDir}-real`, `${gone}.jsonl`), "utf8")).toBe("{}\n");
    });

    it("never follows a symlinked events directory when pruning", async () => {
      const gone = await savePlan();
      const outside = join(root, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "plan_orphan.jsonl"), "precious");
      await writeFile(join(outside, `${gone}.jsonl`), "precious");
      await symlink(outside, join(dir, "events"), "dir");
      const record = await load(gone);
      const longAgo = new Date(NOW - 30 * DAY_MS).toISOString();
      await ledger.savePlan({ ...record, updated_at: longAgo, created_at: longAgo });
      expect((await ledger.pruneOldPlans({ retentionDays: 7, maxTotalBytes: 0, now: NOW })).removed).toBe(1);
      expect(await readFile(join(outside, "plan_orphan.jsonl"), "utf8")).toBe("precious");
      expect(await readFile(join(outside, `${gone}.jsonl`), "utf8")).toBe("precious");
    });
  });

  describe("exact cost arithmetic", () => {
    it("sums ten jobs of $0.10 to exactly $1 and exhausts a $1 cap", async () => {
      const planId = await savePlan({ budget: { max_cost_usd: 1 } });
      let last;
      for (let index = 0; index < 10; index += 1) {
        last = await ledger.recordPlanTerminalUsage(planId, { jobId: `c${index}`, status: "completed", costUsd: 0.1, nowMs: NOW });
      }
      // Plain floating point gives 0.9999999999999999 here (and a wind-down instead of the exhaustion).
      expect(Array.from({ length: 10 }, () => 0.1).reduce((sum, cost) => sum + cost, 0)).not.toBe(1);
      expect((await load(planId)).budget_usage!.cost_usd).toBe(1);
      expect(last).toMatchObject({ newly_halted: true, budget: { state: "exhausted", used: { cost_usd: 1 }, max_ratio: 1 } });
      expect((await load(planId)).halt_state).toMatchObject({ reason: "budget_exhausted", triggering_metric: "cost_usd" });
    });

    it("reads an older float-drifted total as the exact amount it was meant to be", () => {
      const status = evaluatePlanBudget({
        budget_policy: { max_cost_usd: 1, wind_down_ratio: 0.9 }, budget_usage: usage({ cost_usd: 0.9999999999999999 }),
      })!;
      expect(status).toMatchObject({ state: "exhausted", max_ratio: 1, used: { cost_usd: 1 } });
    });

    it("clamps absurd aggregates instead of letting them overflow", async () => {
      const planId = await savePlan({ budget: { max_cost_usd: 10_000, max_output_tokens: 1_000 } });
      await ledger.recordPlanTerminalUsage(planId, { jobId: "huge", status: "completed", costUsd: 1e30, outputTokens: 1e300 });
      const stored = (await load(planId)).budget_usage!;
      expect(stored.cost_usd).toBe(1e9);
      expect(stored.output_tokens).toBe(1e12);
    });
  });

  describe("admission clock, rollback and request deduplication", () => {
    it("samples the clock inside the ledger lock, after waiting for another process's lock", async () => {
      const planId = await savePlan({ budget: { max_jobs: 5 } });
      const lockPath = join(dir, ".locks", `${planId}.lock`);
      const spy = vi.spyOn(Date, "now").mockReturnValue(NOW);
      try {
        let release!: () => void;
        const held = new Promise<void>((resolveHeld) => { release = resolveHeld; });
        let acquired!: () => void;
        const holding = new Promise<void>((resolveHolding) => { acquired = resolveHolding; });
        const holder = withLedgerFileLock(lockPath, 5_000, "test lock", async () => { acquired(); await held; });
        await holding;
        const pending = ledger.reservePlanAdmission(planId, { jobId: "late" });
        // Time passes while the reservation waits for the lock; its stamp must be the time it actually got the lock.
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        spy.mockReturnValue(NOW + 60_000);
        release();
        await holder;
        await pending;
        expect((await load(planId)).budget_usage!.first_admitted_at).toBe(new Date(NOW + 60_000).toISOString());
      } finally {
        spy.mockRestore();
      }
    });

    it("moves the wall-clock start to the earliest remaining admission when the first job is given back", async () => {
      const planId = await savePlan({ budget: { max_jobs: 5 } });
      await ledger.reservePlanAdmission(planId, { jobId: "a", nowMs: NOW });
      await ledger.reservePlanAdmission(planId, { jobId: "b", nowMs: NOW + 5_000 });
      await ledger.reservePlanAdmission(planId, { jobId: "c", nowMs: NOW + 9_000 });
      expect((await load(planId)).budget_usage).toMatchObject({ first_admitted_at: new Date(NOW).toISOString(), first_admitted_job_id: "a" });
      await ledger.rollbackPlanAdmission(planId, "b");
      expect((await load(planId)).budget_usage).toMatchObject({ first_admitted_at: new Date(NOW).toISOString(), first_admitted_job_id: "a" });
      await ledger.rollbackPlanAdmission(planId, "a");
      expect((await load(planId)).budget_usage).toMatchObject({ first_admitted_at: new Date(NOW + 9_000).toISOString(), first_admitted_job_id: "c" });
      await ledger.rollbackPlanAdmission(planId, "c");
      const emptied = (await load(planId)).budget_usage!;
      expect(emptied.first_admitted_at).toBeUndefined();
      expect(emptied.first_admitted_job_id).toBeUndefined();
      expect(emptied.admitted_timestamps).toEqual({});
    });

    it("clears a budget_exhausted halt that only the given-back admission caused", async () => {
      const planId = await savePlan({ budget: { max_jobs: 2 } });
      await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      await ledger.reservePlanAdmission(planId, { jobId: "j2", nowMs: NOW + 1_000 });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j3", nowMs: NOW + 2_000 })).toMatchObject({ allowed: false, reason: "budget_exhausted" });
      expect((await load(planId)).halt_state).toBeDefined();
      expect((await load(planId)).auto_advance_paused).toBe(true);

      await ledger.rollbackPlanAdmission(planId, "j2");
      const cleared = await load(planId);
      expect(cleared.halt_state).toBeUndefined();
      expect(cleared.auto_advance_paused).toBe(false);
      expect(cleared.budget_usage).toMatchObject({ admitted_jobs: 1, first_admitted_at: new Date(NOW).toISOString() });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j4", nowMs: NOW + 3_000 })).toMatchObject({ allowed: true, already_counted: false });
    });

    it("keeps a halt it did not cause: a circuit-breaker halt, and a budget halt that still stands", async () => {
      const failing = await savePlan({ budget: { max_jobs: 3 }, kill_after_consecutive_failures: 1 });
      await ledger.reservePlanAdmission(failing, { jobId: "f1", nowMs: NOW });
      await ledger.recordPlanTerminalUsage(failing, { jobId: "f1", status: "failed", nowMs: NOW });
      await ledger.rollbackPlanAdmission(failing, "f1");
      expect((await load(failing)).halt_state).toMatchObject({ reason: "consecutive_failures" });

      const walled = await savePlan({ budget: { max_jobs: 2, max_wall_clock_sec: 10 } });
      await ledger.reservePlanAdmission(walled, { jobId: "w1", nowMs: NOW });
      await ledger.reservePlanAdmission(walled, { jobId: "w2", nowMs: NOW });
      await ledger.reservePlanAdmission(walled, { jobId: "w3", nowMs: NOW });
      const halted = await load(walled);
      expect(halted.halt_state).toMatchObject({ reason: "budget_exhausted", triggering_metric: "jobs" });
      // Rolling back w2 frees a job slot, but the wall clock (since w1) ran out long ago: the plan stays halted.
      const lateEdit = JSON.parse(JSON.stringify(halted)) as PersistedPlanRecord;
      lateEdit.budget_usage!.first_admitted_at = new Date(Date.now() - 3_600_000).toISOString();
      await ledger.savePlan(lateEdit);
      await ledger.rollbackPlanAdmission(walled, "w2");
      expect((await load(walled)).halt_state).toMatchObject({ reason: "budget_exhausted" });
    });

    it("counts a client_request_id once, even from a second ledger instance and after the plan halted", async () => {
      const planId = await savePlan({ budget: { max_jobs: 2 } });
      const other = new PlanLedger(dir);
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j1", clientRequestId: "req-1" }))
        .toMatchObject({ allowed: true, already_counted: false });
      // A retry in another server process arrives with a fresh job ID but the same request ID.
      expect(await other.reservePlanAdmission(planId, { jobId: "j-retry", clientRequestId: "req-1" }))
        .toMatchObject({ allowed: true, already_counted: true, existing_job_id: "j1", entered_wind_down: false });
      expect((await load(planId)).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["j1"], admitted_request_ids: { "req-1": { job_id: "j1" } } });

      await ledger.reservePlanAdmission(planId, { jobId: "j2", clientRequestId: "req-2" });
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j3" })).toMatchObject({ allowed: false, reason: "budget_exhausted" });
      expect(await other.reservePlanAdmission(planId, { jobId: "j-retry-2", clientRequestId: "req-2" }))
        .toMatchObject({ allowed: true, already_counted: true, existing_job_id: "j2" });
      expect((await load(planId)).budget_usage!.admitted_jobs).toBe(2);
      // A request ID that was never admitted is refused like any new work while the plan is halted.
      expect(await other.reservePlanAdmission(planId, { jobId: "j4", clientRequestId: "req-3" })).toMatchObject({ allowed: false });
    });

    it("lets concurrent retries across two ledger instances admit exactly one job", async () => {
      const planId = await savePlan({ budget: { max_jobs: 10 } });
      const other = new PlanLedger(dir);
      const results = await Promise.all(Array.from({ length: 8 }, (_unused, index) =>
        (index % 2 === 0 ? ledger : other).reservePlanAdmission(planId, { jobId: `race-${index}`, clientRequestId: "same-request" })));
      expect(results.filter((result) => result.allowed && !result.already_counted)).toHaveLength(1);
      expect((await load(planId)).budget_usage!.admitted_jobs).toBe(1);
    });

    it("forgets the request ID when its admission is given back, and bounds the remembered IDs", async () => {
      const planId = await savePlan({ budget: { max_jobs: 1000 } });
      await ledger.reservePlanAdmission(planId, { jobId: "j1", clientRequestId: "req-x" });
      await ledger.rollbackPlanAdmission(planId, "j1");
      expect((await load(planId)).budget_usage!.admitted_request_ids).toEqual({});
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j2", clientRequestId: "req-x" })).toMatchObject({ allowed: true, already_counted: false });

      for (let index = 0; index < 300; index += 1) {
        await ledger.reservePlanAdmission(planId, { jobId: `bulk-${index}`, clientRequestId: `bulk-req-${index}` });
      }
      const ids = (await load(planId)).budget_usage!.admitted_request_ids!;
      expect(Object.keys(ids)).toHaveLength(256);
      expect(ids["bulk-req-299"]).toEqual({ job_id: "bulk-299" });
      expect(ids["req-x"]).toBeUndefined();
    }, 60_000);

    it("deduplicates a client_request_id on a breaker-only plan and detects a changed payload fingerprint", async () => {
      const planId = await savePlan({ kill_after_consecutive_failures: 3 });
      expect((await load(planId)).budget_policy).toBeUndefined();
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j1", clientRequestId: "req-1", requestFingerprint: "fp-a" }))
        .toMatchObject({ allowed: true, already_counted: false });
      expect((await load(planId)).budget_usage).toMatchObject({
        admitted_jobs: 1, admitted_job_ids: ["j1"], admitted_request_ids: { "req-1": { job_id: "j1", fingerprint: "fp-a" } },
      });

      // The same request again (even from another instance, with or without a fingerprint) is a retry: no second slot.
      const other = new PlanLedger(dir);
      expect(await other.reservePlanAdmission(planId, { jobId: "j-retry", clientRequestId: "req-1", requestFingerprint: "fp-a" }))
        .toMatchObject({ allowed: true, already_counted: true, existing_job_id: "j1" });
      expect(await other.reservePlanAdmission(planId, { jobId: "j-retry-2", clientRequestId: "req-1" }))
        .toMatchObject({ allowed: true, already_counted: true, existing_job_id: "j1" });

      // The same ID with another payload is a conflict, not a retry, and counts nothing.
      expect(await other.reservePlanAdmission(planId, { jobId: "j-other", clientRequestId: "req-1", requestFingerprint: "fp-b" }))
        .toMatchObject({ allowed: false, reason: "idempotency_conflict", existing_job_id: "j1" });
      expect((await load(planId)).budget_usage).toMatchObject({ admitted_jobs: 1, admitted_job_ids: ["j1"] });
    });

    it("keeps honoring a legacy bare-string request mapping, and a plan without budget or breaker still writes nothing", async () => {
      const planId = await savePlan({ budget: { max_jobs: 5 } });
      const record = await load(planId);
      record.budget_usage = {
        ...(record.budget_usage ?? { admitted_jobs: 0, admitted_job_ids: [], counted_job_ids: [], output_tokens: 0, cost_usd: 0,
          jobs_with_cost: 0, jobs_without_cost: 0, consecutive_failures: 0, recent_failure_job_ids: [] }),
        admitted_jobs: 1, admitted_job_ids: ["j0"], admitted_request_ids: { legacy: "j0" },
      };
      await ledger.savePlan(record);
      expect(await ledger.reservePlanAdmission(planId, { jobId: "j-new", clientRequestId: "legacy", requestFingerprint: "fp-x" }))
        .toMatchObject({ allowed: true, already_counted: true, existing_job_id: "j0" });

      const free = await savePlan();
      expect(await ledger.reservePlanAdmission(free, { jobId: "j1", clientRequestId: "req-free" })).toMatchObject({ allowed: true, already_counted: false });
      expect((await load(free)).budget_usage).toBeUndefined();
    });

    it("never clears an independent manual pause when a rollback lifts a halt, and clears a pause only the halt caused", async () => {
      const exhaust = async (planId: string) => {
        await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
        await ledger.reservePlanAdmission(planId, { jobId: "j2", nowMs: NOW + 1_000 });
        expect(await ledger.reservePlanAdmission(planId, { jobId: "j3", nowMs: NOW + 2_000 })).toMatchObject({ reason: "budget_exhausted" });
      };

      // The user paused the plan first (as orch_cancel does); the budget halt then finds it already paused.
      const manual = await savePlan({ budget: { max_jobs: 2 } });
      await ledger.savePlan({ ...(await load(manual)), auto_advance_paused: true });
      await exhaust(manual);
      expect(await load(manual)).toMatchObject({ auto_advance_paused: true, paused_by_halt: false, halt_state: { reason: "budget_exhausted" } });
      expect(await ledger.rollbackPlanAdmission(manual, "j2")).toEqual({ cleared_halt: true, restored_auto_advance: false });
      const stillPaused = await load(manual);
      expect(stillPaused.halt_state).toBeUndefined();
      expect(stillPaused.auto_advance_paused).toBe(true);

      // The halt alone paused the plan: lifting it resumes auto-advance.
      const haltOnly = await savePlan({ budget: { max_jobs: 2 } });
      await exhaust(haltOnly);
      expect((await load(haltOnly)).paused_by_halt).toBe(true);
      expect(await ledger.rollbackPlanAdmission(haltOnly, "j2")).toEqual({ cleared_halt: true, restored_auto_advance: true });
      expect(await load(haltOnly)).toMatchObject({ auto_advance_paused: false });

      // A circuit-breaker halt records the same marker; an unknown job changes nothing.
      const breaker = await savePlan({ kill_after_consecutive_failures: 1 });
      await ledger.savePlan({ ...(await load(breaker)), auto_advance_paused: true });
      await ledger.reservePlanAdmission(breaker, { jobId: "b1" });
      await ledger.recordPlanTerminalUsage(breaker, { jobId: "b1", status: "failed" });
      expect(await load(breaker)).toMatchObject({ paused_by_halt: false, halt_state: { reason: "consecutive_failures" } });
      expect(await ledger.rollbackPlanAdmission(breaker, "ghost")).toEqual({ cleared_halt: false, restored_auto_advance: false });
    });

    it("probes the admission state without counting, halting or writing", async () => {
      const planId = await savePlan({ budget: { max_jobs: 1 } });
      expect(await ledger.checkPlanAdmissionState(planId, NOW)).toMatchObject({ allowed: true, budget: { state: "ok" } });
      await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      const before = await load(planId);
      expect(await ledger.checkPlanAdmissionState(planId, NOW)).toMatchObject({
        allowed: false, reason: "budget_exhausted", halt_state: { reason: "budget_exhausted" },
      });
      expect(await load(planId)).toEqual(before);
      expect(before.halt_state).toBeUndefined();
      expect((await load(planId)).budget_usage!.admitted_jobs).toBe(1);
    });
  });

  describe("halted plans and next actions", () => {
    const TWO_READY = [WORK, { ...WORK, id: "other", title: "Other work" }];

    it("suggests orch_run for ready nodes while the plan can admit work", async () => {
      const planId = await savePlan({ budget: { max_jobs: 5 } }, TWO_READY);
      const tools = computePlanProgress(await load(planId), undefined, { nowMs: NOW }).next_actions.map((action) => action.tool);
      expect(tools).toContain("orch_run");
    });

    it("suppresses orch_run once the plan is halted, and once the budget is exhausted", async () => {
      const planId = await savePlan({ budget: { max_jobs: 1 }, kill_after_consecutive_failures: 5 }, TWO_READY);
      await ledger.reservePlanAdmission(planId, { jobId: "j1", nowMs: NOW });
      // Exhausted but not yet halted (no one asked to admit another job): still no run suggestion.
      const exhausted = await load(planId);
      expect(exhausted.halt_state).toBeUndefined();
      const exhaustedProgress = computePlanProgress(exhausted, undefined, { nowMs: NOW });
      expect(exhaustedProgress.budget?.state).toBe("exhausted");
      expect(exhaustedProgress.ready.length).toBeGreaterThan(0);
      expect(exhaustedProgress.next_actions.map((action) => action.tool)).not.toContain("orch_run");

      await ledger.reservePlanAdmission(planId, { jobId: "j2", nowMs: NOW });
      const halted = computePlanProgress(await load(planId), undefined, { nowMs: NOW });
      expect(halted.halted).toBeDefined();
      expect(halted.next_actions.map((action) => action.tool)).not.toContain("orch_run");

      const broken = await savePlan({ kill_after_consecutive_failures: 1 }, TWO_READY);
      await ledger.reservePlanAdmission(broken, { jobId: "b1" });
      await ledger.recordPlanTerminalUsage(broken, { jobId: "b1", status: "failed" });
      expect(computePlanProgress(await load(broken)).next_actions.map((action) => action.tool)).not.toContain("orch_run");
    });
  });

  describe("sanitization", () => {
    it("redacts secrets in a node's approach_angle like its prompt", async () => {
      const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [WORK] }));
      record.nodes.work.approach_angle = "use hunter2-angle-secret everywhere";
      record.nodes.work.prompt = "prompt with hunter2-angle-secret";
      await ledger.savePlan(record, ["hunter2-angle-secret"]);
      const stored = (await load(record.plan_id)).nodes.work;
      expect(stored.approach_angle).not.toContain("hunter2-angle-secret");
      expect(stored.approach_angle).toContain("[REDACTED]");
      expect(stored.prompt).not.toContain("hunter2-angle-secret");
      expect(await readFile(join(dir, `${record.plan_id}.json`), "utf8")).not.toContain("hunter2-angle-secret");
    });
  });

  describe("conditional node verification", () => {
    const COMMIT = "c".repeat(40);

    it("writes only while the node still holds the verified attempt and commit", async () => {
      const planId = await savePlan();
      await ledger.updateNode(planId, "work", { status: "completed", latest_job_id: "job-2", captured_commit: COMMIT });
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedJobId: "job-1" })).toBe(false);
      expect((await load(planId)).nodes.work.state.verification_status).toBeUndefined();
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedCommit: "d".repeat(40) })).toBe(false);
      expect((await load(planId)).nodes.work.state.verification_status).toBeUndefined();

      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedJobId: "job-2", expectedCommit: COMMIT })).toBe(true);
      expect((await load(planId)).nodes.work.state.verification_status).toBe("passed");
      // A guard that no longer matches never clobbers the stored result.
      expect(await ledger.recordNodeVerification(planId, "work", "failed", { expectedJobId: "job-1" })).toBe(false);
      expect((await load(planId)).nodes.work.state.verification_status).toBe("passed");
    });

    it("requires the expected commit strictly: a node without a captured commit is not the verified attempt", async () => {
      const planId = await savePlan();
      await ledger.updateNode(planId, "work", { status: "completed", latest_job_id: "job-1" });
      expect((await load(planId)).nodes.work.state.captured_commit).toBeUndefined();
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedCommit: "d".repeat(40) })).toBe(false);
      expect((await load(planId)).nodes.work.state.verification_status).toBeUndefined();

      await ledger.updateNode(planId, "work", { captured_commit: "d".repeat(40) });
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedCommit: "e".repeat(40) })).toBe(false);
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedCommit: "d".repeat(40), expectedJobId: "job-1" })).toBe(true);
      expect((await load(planId)).nodes.work.state.verification_status).toBe("passed");
      // Without a commit guard the write is unconditional on the commit, as before.
      expect(await ledger.recordNodeVerification(planId, "work", "failed")).toBe(true);
    });

    it("clears the status with an undefined value or clearNodeVerification, under the same guard", async () => {
      const planId = await savePlan();
      await ledger.updateNode(planId, "work", { status: "completed", latest_job_id: "job-1" });
      await ledger.recordNodeVerification(planId, "work", "passed");
      expect(await ledger.clearNodeVerification(planId, "work", { expectedJobId: "stale-job" })).toBe(false);
      expect((await load(planId)).nodes.work.state.verification_status).toBe("passed");
      expect(await ledger.recordNodeVerification(planId, "work", undefined, { expectedJobId: "job-1" })).toBe(true);
      expect(Object.hasOwn((await load(planId)).nodes.work.state, "verification_status")).toBe(false);
      await ledger.recordNodeVerification(planId, "work", "failed");
      expect(await ledger.clearNodeVerification(planId, "work")).toBe(true);
      expect((await load(planId)).nodes.work.state.verification_status).toBeUndefined();
    });

    it("does not let a stored verification of one attempt or commit vouch for another in plan progress", async () => {
      const planId = await savePlan();
      await ledger.updateNode(planId, "work", { status: "completed", latest_job_id: "job-1", captured_commit: COMMIT });
      await ledger.recordNodeVerification(planId, "work", "passed");
      const job = (patch: Record<string, unknown>) => new Map([["job-1", {
        job_id: "job-1", plan_id: planId, subtask_id: "work", status: "completed", created_at: new Date(NOW).toISOString(), version: 1, ...patch,
      } as unknown as JobRecord]]);
      const stored = await load(planId);
      // Same attempt, same commit: the stored verification still counts.
      expect(computePlanProgress(stored, job({ worktree: { result_commit: COMMIT } })).unverified).toEqual([]);
      // The live job captured a different commit than the verified one: the verification does not carry over.
      expect(computePlanProgress(stored, job({ worktree: { result_commit: "e".repeat(40) } })).unverified).toEqual(["work"]);
      // The job's own verification always wins.
      expect(computePlanProgress(stored, job({ verification: { status: "failed", source: "host", recorded_at: "now" } })).unverified).toEqual(["work"]);
    });
  });

  describe("settlePlanNodeTerminal", () => {
    it("commits the node's terminal state and the plan's usage in one write", async () => {
      const planId = await savePlan({ budget: { max_cost_usd: 1 } });
      await ledger.updateNode(planId, "work", { status: "running", latest_job_id: "j1" });
      const settled = await ledger.settlePlanNodeTerminal(
        planId, "work", (state) => (state.latest_job_id === "j1" ? { ...state, status: "completed" } : undefined),
        { jobId: "j1", status: "completed", costUsd: 1, nowMs: NOW },
      );
      expect(settled).toMatchObject({ node_updated: true, usage: { newly_halted: true, budget: { state: "exhausted" } } });
      const stored = await load(planId);
      expect(stored.nodes.work.state.status).toBe("completed");
      expect(stored.budget_usage).toMatchObject({ cost_usd: 1, counted_job_ids: ["j1"] });
      expect(stored.halt_state).toMatchObject({ reason: "budget_exhausted" });

      // A newer attempt owns the node: its state is left alone, but this job's usage is still counted exactly once.
      await ledger.updateNode(planId, "work", { status: "running", latest_job_id: "j2" });
      const stale = await ledger.settlePlanNodeTerminal(
        planId, "work", (state) => (state.latest_job_id === "j1" ? { ...state, status: "failed" } : undefined),
        { jobId: "j0", status: "failed", costUsd: 0.5 },
      );
      expect(stale).toMatchObject({ node_updated: false });
      expect((await load(planId)).nodes.work.state).toMatchObject({ status: "running", latest_job_id: "j2" });
      expect(await ledger.settlePlanNodeTerminal("plan_missing", "work", () => undefined, { jobId: "x", status: "completed" })).toBeUndefined();
    });

    it("settles an interrupted job's review holds, node state and usage in ONE ledger transaction", async () => {
      const planId = await savePlan({ budget: { max_jobs: 5 } });
      await ledger.reservePlanAdmission(planId, { jobId: "j1" });
      await ledger.updateNode(planId, "work", { status: "running", latest_job_id: "j1" });
      await ledger.reserveReviewRound(planId, "work", "v1", 3, { jobId: "j1" });
      expect((await load(planId)).review_rounds?.work.holders).toEqual({ v1: ["j1"] });

      const update = vi.spyOn(ledger, "updatePlan");
      const settled = await ledger.settlePlanNodeTerminal(
        planId, "work", (state) => (state.latest_job_id === "j1" ? { ...state, status: "failed" } : undefined),
        { jobId: "j1", status: "failed" }, [], { record: { job_id: "j1", plan_id: planId, subtask_id: "work", finished_at: new Date(NOW).toISOString() } },
      );
      expect(settled).toMatchObject({ node_updated: true });
      expect(update).toHaveBeenCalledTimes(1);
      const stored = await load(planId);
      expect(stored.nodes.work.state).toMatchObject({ status: "failed", latest_job_id: "j1" });
      expect(stored.budget_usage).toMatchObject({ counted_job_ids: ["j1"] });
      // The hold went back inside the same write: the round the dead job kept is free again.
      expect(stored.review_rounds?.work.holders).toBeUndefined();
      expect(stored.review_rounds?.work.versions).toEqual([]);
    });
  });

  describe("loadPlanStrict (absent versus unreadable)", () => {
    it("is undefined only for a ledger that provably does not exist; a malformed or non-file ledger throws", async () => {
      expect(await ledger.loadPlanStrict("plan_never_saved")).toBeUndefined();
      const planId = await savePlan();
      expect((await ledger.loadPlanStrict(planId))?.plan_id).toBe(planId);
      await writeFile(join(dir, `${planId}.json`), "{ this is not json");
      await expect(ledger.loadPlanStrict(planId)).rejects.toThrow(/not valid JSON/);
      // The lenient reader collapses the same file to "absent", which is exactly why admission must not use it.
      expect(await ledger.loadPlan(planId)).toBeUndefined();
      await rm(join(dir, `${planId}.json`));
      await mkdir(join(dir, `${planId}.json`));
      await expect(ledger.loadPlanStrict(planId)).rejects.toThrow(/not a regular file/);
    });
  });

  describe("verification ordering of one attempt", () => {
    it("never lets an older recorded_at overwrite a newer verification status, and clears the stamp with the status", async () => {
      const planId = await savePlan();
      await ledger.updateNode(planId, "work", { status: "completed", latest_job_id: "job-1" });
      const older = "2026-11-26T00:00:00.000Z";
      const newer = "2026-11-26T00:05:00.000Z";
      expect(await ledger.recordNodeVerification(planId, "work", "failed", { expectedJobId: "job-1", recordedAt: newer })).toBe(true);
      expect((await load(planId)).nodes.work.state).toMatchObject({ verification_status: "failed", verification_recorded_at: newer });
      // The slower, older writer lands second: refused, the newer evidence stays.
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedJobId: "job-1", recordedAt: older })).toBe(false);
      expect((await load(planId)).nodes.work.state).toMatchObject({ verification_status: "failed", verification_recorded_at: newer });
      // The same instant or a newer one is accepted.
      expect(await ledger.recordNodeVerification(planId, "work", "passed", { expectedJobId: "job-1", recordedAt: newer })).toBe(true);
      expect((await load(planId)).nodes.work.state.verification_status).toBe("passed");
      // Clearing removes both fields; an unstamped legacy write is never refused.
      expect(await ledger.clearNodeVerification(planId, "work", { expectedJobId: "job-1" })).toBe(true);
      const cleared = (await load(planId)).nodes.work.state;
      expect(Object.hasOwn(cleared, "verification_status") || Object.hasOwn(cleared, "verification_recorded_at")).toBe(false);
      await ledger.recordNodeVerification(planId, "work", "passed", { recordedAt: newer });
      expect(await ledger.recordNodeVerification(planId, "work", "failed")).toBe(true);
    });
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", ...args], {
    cwd, encoding: "utf8", env: isolatedGitEnvironment(), stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, windowsHide: true,
  }).trim();
}

describe("blind judge verification evidence", () => {
  let root: string;
  let repo: string;
  let gitCommonDir: string;
  let worktreesDir: string;
  let locksDir: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-swarm-judge-")));
    repo = join(root, "repo");
    gitCommonDir = join(repo, ".git");
    worktreesDir = join(root, "worktrees");
    locksDir = join(root, "locks");
    await mkdir(repo);
    git(repo, "init", "-q", "--template=");
    await writeFile(join(repo, "alpha.txt"), "base alpha\n");
    git(repo, "add", ".");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Initial");
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const targetOptions = () => ({ targetCwd: repo, gitTopLevel: repo, gitCommonDir, worktreesDir, locksDir });

  let candidateCount = 0;

  async function candidate(verification: (sha: string, digest: string) => VerificationEvidence | undefined): Promise<IntegrationCandidate> {
    const jobId = `swarm-judge-job-1f3a9c-${++candidateCount}`;
    const { worktree } = await createWorktree({ ...targetOptions(), realCwd: repo, jobId, mode: "write" });
    await writeFile(join(worktree.path, "alpha.txt"), "changed alpha\n");
    const { result_commit, artifact_digest, changed_files, diff_stat, has_binary_files } =
      await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
    const evidence = verification(result_commit!, artifact_digest!);
    return {
      job_id: jobId,
      worktree: { ...worktree, result_commit, artifact_digest, changed_files, diff_stat, has_binary_files, artifact_status: "complete" },
      ...(evidence ? { verification: evidence } : {}),
    };
  }

  /** The evidence object the judge prompt carries for the only candidate, with the raw packet for leak checks. */
  async function judgeEvidence(subject: IntegrationCandidate): Promise<{ verification?: Record<string, unknown>; packet: string }> {
    const checkResult = await checkIntegration({ ...targetOptions(), candidates: [subject] });
    const bundle = await buildBlindJudgeBundle({ planId: "plan-swarm", gitCommonDir, checkResult, judgeDir: join(root, `judge-${Math.random().toString(36).slice(2)}`), candidates: [subject] });
    const line = bundle.promptPacket.split("\n").find((entry) => entry.startsWith("{") && entry.includes('"candidate"'));
    if (!line) throw new Error("The judge prompt carries no evidence object.");
    return { verification: (JSON.parse(line) as { verification?: Record<string, unknown> }).verification, packet: bundle.promptPacket };
  }

  const verified = (patch: Partial<VerificationEvidence> = {}) => (sha: string, digest: string): VerificationEvidence => ({
    status: "passed", source: "host", candidate_sha: sha, artifact_digest: digest, check_id: "npm test", exit_code: 0,
    source_job_id: "verification-runner-job-77", summary: "internal summary", recorded_at: "2026-11-26T00:00:00Z", ...patch,
  });

  it("includes status, source, check_id and exit_code when commit and digest both match", async () => {
    const subject = await candidate(verified());
    const { verification, packet } = await judgeEvidence(subject);
    expect(verification).toEqual({ status: "passed", source: "host", check_id: "npm test", exit_code: 0 });
    // Nothing that could identify the candidate or its verifier reaches the judge.
    for (const hidden of [subject.worktree.result_commit!, subject.worktree.artifact_digest!, "verification-runner-job-77", "internal summary"]) {
      expect(packet).not.toContain(hidden);
    }
  });

  it("keeps a failing exit code and accepts evidence bound only to the digest", async () => {
    const failing = await judgeEvidence(await candidate((sha, digest) =>
      ({ ...verified({ status: "failed", exit_code: 2 })(sha, digest), candidate_sha: undefined })));
    expect(failing.verification).toEqual({ status: "failed", source: "host", check_id: "npm test", exit_code: 2 });
  });

  it("omits an exit code that is not an integer", async () => {
    const { verification } = await judgeEvidence(await candidate(verified({ exit_code: 1.5 })));
    expect(verification).toEqual({ status: "passed", source: "host", check_id: "npm test" });
  });

  it("drops evidence recorded for a different commit", async () => {
    const { verification } = await judgeEvidence(await candidate(verified({ candidate_sha: "0".repeat(40) })));
    expect(verification).toBeUndefined();
  });

  it("drops evidence recorded for a different artifact digest", async () => {
    const stale = await judgeEvidence(await candidate(verified({ artifact_digest: "f".repeat(64) })));
    expect(stale.verification).toBeUndefined();
    // A matching commit alone is not enough once the evidence names a digest that differs.
    const matchingCommitStaleDigest = await judgeEvidence(await candidate((sha) => verified({ artifact_digest: "e".repeat(64) })(sha, "ignored")));
    expect(matchingCommitStaleDigest.verification).toBeUndefined();
  });

  it("passes legacy evidence without a digest or an exit code through unchanged", async () => {
    const { verification } = await judgeEvidence(await candidate((sha) => ({
      status: "unverified", source: "self_reported", candidate_sha: sha, recorded_at: "2026-11-26T00:00:00Z",
    })));
    expect(verification).toEqual({ status: "unverified", source: "self_reported" });
  });

  it("scrubs a raw approach angle (any case or separators) from judge-visible evidence, before truncation", async () => {
    const angle = "refactor everything first";
    const subject = await candidate(verified({ check_id: "run Refactor-Everything-First suite" }));
    const echoing: IntegrationCandidate = {
      ...subject, approach_angle: `  ${angle}  `,
      patch_report: { checks_run: ["npm test under the Refactor Everything First approach", "REFACTOR_EVERYTHING_FIRST lint"], checks_passed: true },
    };
    const { verification, packet } = await judgeEvidence(echoing);
    expect(packet).not.toMatch(/refactor[\s._-]*everything[\s._-]*first/i);
    expect(packet).toContain("[REDACTED]");
    expect(verification).toMatchObject({ status: "passed", check_id: expect.stringContaining("[REDACTED]") });
    // Without the angle on the candidate the same text reaches the judge, so the scrub is what removed it.
    const unscrubbed = await judgeEvidence({ ...echoing, approach_angle: undefined });
    expect(unscrubbed.packet).toMatch(/refactor[\s._-]*everything[\s._-]*first/i);
  });

  it("scrubs a multiline approach angle echoed into a patch diff and a path, where Git prefixes each line", async () => {
    const angle = "Refactor everything first\n  then add small tests  ";
    const jobId = `swarm-judge-job-1f3a9c-${++candidateCount}`;
    const { worktree } = await createWorktree({ ...targetOptions(), realCwd: repo, jobId, mode: "write" });
    await mkdir(join(worktree.path, "notes"));
    // The worker echoes the angle in other case and separators, inside a file whose name carries it too.
    await writeFile(join(worktree.path, "notes", "refactor-everything-first.md"), "REFACTOR-EVERYTHING-FIRST\nthen_add_small_tests\nplain line\n");
    const { result_commit, artifact_digest, changed_files, diff_stat, has_binary_files } =
      await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
    const subject: IntegrationCandidate = {
      job_id: jobId,
      worktree: { ...worktree, result_commit, artifact_digest, changed_files, diff_stat, has_binary_files, artifact_status: "complete" },
      approach_angle: angle,
    };
    const leaks = [/refactor[\s._-]*everything[\s._-]*first/i, /then[\s._-]*add[\s._-]*small[\s._-]*tests/i];
    const bundleOf = async (candidate: IntegrationCandidate) => {
      const checkResult = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      const bundle = await buildBlindJudgeBundle({
        planId: "plan-swarm", gitCommonDir, checkResult, judgeDir: join(root, `judge-${Math.random().toString(36).slice(2)}`), candidates: [candidate],
      });
      return { packet: bundle.promptPacket, patch: await readFile(join(bundle.bundleDir, `${bundle.orderedLabels[0]}.patch`), "utf8") };
    };

    const scrubbed = await bundleOf(subject);
    for (const leak of leaks) {
      expect(scrubbed.patch).not.toMatch(leak);
      expect(scrubbed.packet).not.toMatch(leak);
    }
    expect(scrubbed.patch).toContain("[REDACTED]");
    expect(scrubbed.patch).toContain("plain line");
    // Without the angle the very same patch and packet carry the text, so the scrub is what removed it.
    const control = await bundleOf({ ...subject, approach_angle: undefined });
    for (const leak of leaks) expect(control.patch).toMatch(leak);
    // The packet itself only carries the path and diff stat, which name the first line's words.
    expect(control.packet).toMatch(leaks[0]);
  });

  it("scrubs a multiline angle whose lines are each too short to match alone, across the Git diff line prefixes", async () => {
    // Both lines are under 12 characters, so only the whole angle is a scrub target; Git echoes it as `+FAST PATH` / `+SMALL CACHE`.
    const angle = "fast path\nsmall cache";
    const jobId = `swarm-judge-job-1f3a9c-${++candidateCount}`;
    const { worktree } = await createWorktree({ ...targetOptions(), realCwd: repo, jobId, mode: "write" });
    await writeFile(join(worktree.path, "notes.md"), "FAST PATH\nSMALL CACHE\nplain line\n");
    const { result_commit, artifact_digest, changed_files, diff_stat, has_binary_files } =
      await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
    const subject: IntegrationCandidate = {
      job_id: jobId,
      worktree: { ...worktree, result_commit, artifact_digest, changed_files, diff_stat, has_binary_files, artifact_status: "complete" },
      approach_angle: angle,
    };
    const patchOf = async (candidate: IntegrationCandidate) => {
      const checkResult = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      const bundle = await buildBlindJudgeBundle({
        planId: "plan-swarm", gitCommonDir, checkResult, judgeDir: join(root, `judge-${Math.random().toString(36).slice(2)}`), candidates: [candidate],
      });
      return readFile(join(bundle.bundleDir, `${bundle.orderedLabels[0]}.patch`), "utf8");
    };
    const control = await patchOf({ ...subject, approach_angle: undefined });
    expect(control).toContain("+FAST PATH\n+SMALL CACHE");
    const scrubbed = await patchOf(subject);
    expect(scrubbed).not.toMatch(/fast[\s._+-]*path/i);
    expect(scrubbed).not.toMatch(/small[\s._+-]*cache/i);
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).toContain("plain line");
  });

  it("leaves a short approach angle alone (it could be an ordinary word)", async () => {
    const subject = await candidate(verified());
    const { packet } = await judgeEvidence({
      ...subject, approach_angle: "minimal", patch_report: { checks_run: ["a minimal check"], checks_passed: true },
    });
    expect(packet).toContain("a minimal check");
  });
});

describe("verified apply: the target HEAD must still be the staged base", () => {
  let root: string;
  let repo: string;
  let gitCommonDir: string;
  let counter = 0;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-swarm-apply-")));
    repo = join(root, "repo");
    gitCommonDir = join(repo, ".git");
    await mkdir(repo);
    git(repo, "init", "-q", "--template=");
    await writeFile(join(repo, "alpha.txt"), "base alpha\n");
    await writeFile(join(repo, "other.txt"), "base other\n");
    git(repo, "add", ".");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Initial");
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const targetOptions = () => ({
    targetCwd: repo, gitTopLevel: repo, gitCommonDir, worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
  });

  async function stageAlpha() {
    const jobId = `apply-job-1f3a9c-${++counter}`;
    const { worktree } = await createWorktree({ ...targetOptions(), realCwd: repo, jobId, mode: "write" });
    await writeFile(join(worktree.path, "alpha.txt"), "changed alpha\n");
    const captured = await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir: join(root, "locks") });
    const source: IntegrationCandidate = {
      job_id: jobId,
      worktree: { ...worktree, result_commit: captured.result_commit, artifact_digest: captured.artifact_digest, changed_files: captured.changed_files,
        diff_stat: captured.diff_stat, has_binary_files: captured.has_binary_files, artifact_status: "complete" },
    };
    const staged = await stageIntegration({ ...targetOptions(), integrationId: `stage-${counter}`, candidates: [source] });
    if (!staged.ok) throw new Error(`Staging failed: ${staged.message}`);
    return staged;
  }

  /** The target moves on after staging, without touching the staged paths. */
  async function moveHead(): Promise<string> {
    await writeFile(join(repo, "other.txt"), `moved other ${++counter}\n`);
    git(repo, "add", "other.txt");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Move HEAD");
    return git(repo, "rev-parse", "HEAD");
  }

  it("refuses with VERIFICATION_REQUIRED, before touching the working tree, when HEAD moved since staging", async () => {
    const staged = await stageAlpha();
    const head = await moveHead();
    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true, requireVerifiedBase: true }))
      .rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", retryable: false,
        message: "Target repository HEAD moved since staging; restage and re-verify before apply.",
      });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("base alpha\n");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("applies when HEAD is still the staged base, even with the verification requirement on", async () => {
    const staged = await stageAlpha();
    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true, requireVerifiedBase: true }))
      .resolves.toMatchObject({ applied: true, changed_files: ["alpha.txt"] });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("changed alpha\n");
  });

  describe("snapshot-backed stages", () => {
    /** A dirty checkout staged as a snapshot-based stage: its `base_commit` is the snapshot commit, not HEAD. */
    async function stageDirtySnapshot() {
      const locksDir = join(root, "locks");
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      const jobId = `snap-job-1f3a9c-${++counter}`;
      const { worktree } = await createWorktree({
        ...targetOptions(), realCwd: repo, isDirty: true, dirtyWorktreeSnapshot: true, jobId, mode: "write",
      });
      expect(worktree.snapshot).toBeDefined();
      await writeFile(join(worktree.path, "alpha.txt"), "WIP alpha\ncandidate line\n");
      const captured = await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
      const source: IntegrationCandidate = {
        job_id: jobId,
        worktree: { ...worktree, result_commit: captured.result_commit, artifact_digest: captured.artifact_digest,
          changed_files: captured.changed_files, diff_stat: captured.diff_stat, has_binary_files: captured.has_binary_files, artifact_status: "complete" },
      };
      const staged = await stageIntegration({ ...targetOptions(), integrationId: `snap-stage-${counter}`, candidates: [source] });
      if (!staged.ok) throw new Error(`Staging failed: ${staged.message}`);
      expect(staged.base_snapshot_tree).toBeDefined();
      return staged;
    }

    /** Commits the dirty working state: HEAD moves, yet the working tree (and so its snapshot tree) stays identical. */
    function commitWorkingState(): string {
      git(repo, "add", "-A");
      git(repo, "commit", "--no-gpg-sign", "-qm", "Commit the WIP");
      return git(repo, "rev-parse", "HEAD");
    }

    it("refuses with VERIFICATION_REQUIRED when HEAD moved, even though the working tree still matches the snapshot", async () => {
      const staged = await stageDirtySnapshot();
      const head = commitWorkingState();
      const apply = (requireVerifiedBase?: boolean) => applyIntegration({
        ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true, baseSnapshotTree: staged.base_snapshot_tree,
        ...(requireVerifiedBase !== undefined ? { requireVerifiedBase } : {}),
      });
      await expect(apply(true)).rejects.toMatchObject({
        code: "VERIFICATION_REQUIRED", details: { target_head: head, staged_base_commit: staged.worktree.snapshot!.head },
      });
      expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("WIP alpha\n");
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);

      // The legacy behavior (tree-only check) is untouched when the requirement is off.
      await expect(apply(false)).resolves.toMatchObject({ applied: true, changed_files: ["alpha.txt"] });
      expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("WIP alpha\ncandidate line\n");
    });

    it("applies a snapshot stage when HEAD is still the snapshot's HEAD, with the requirement on", async () => {
      const staged = await stageDirtySnapshot();
      await expect(applyIntegration({
        ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true, baseSnapshotTree: staged.base_snapshot_tree,
        requireVerifiedBase: true,
      })).resolves.toMatchObject({ applied: true });
      expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("WIP alpha\ncandidate line\n");
    });
  });

  it("keeps the legacy behavior when the requirement is off or absent: a moved HEAD still applies", async () => {
    const off = await stageAlpha();
    await moveHead();
    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: off.worktree, allowApply: true, requireVerifiedBase: false }))
      .resolves.toMatchObject({ applied: true });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("changed alpha\n");
    git(repo, "checkout", "-q", "--", "alpha.txt");

    const absent = await stageAlpha();
    await moveHead();
    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: absent.worktree, allowApply: true }))
      .resolves.toMatchObject({ applied: true });
  });
});
