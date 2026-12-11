import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import {
  BoundedEventQueue, type AdapterRegistryLike, type AssistantTurnEvent, type BuildInvocationInput, type CliAdapter,
} from "../../src/adapters/types.js";
import {
  ConfigManager, modelFreshness, parseDefaultCatalog, parseUserOverrides, resolveConfig, routingPolicyWarnings, type ConfigSnapshot,
} from "../../src/config/resolver.js";
import {
  DefaultsSchema, EFFORT_LADDER, MODEL_UNSETTABLE_FIELDS, ModelSchema, RoleConfigSchema, RoleOverrideSchema, type EffortLadderLevel,
} from "../../src/config/schema.js";
import { DRIVER_METADATA } from "../../src/drivers.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import {
  admitRoute, effortRank, evaluateEffortRank, evaluateOperatorPolicy, floorAdequateEffort, policyCappedEffort, suggestedRouteEffort,
} from "../../src/planner/admission.js";
import {
  COMPLEXITY_EXEMPT_ROLES, buildPlanPreview, evaluateRoleFloor, suggestRuntimeAlternatives,
  type PlanPreviewItem, type PlanPreviewResult, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import { ROLES, ROLE_FLOORS, inferVendorFamily, roleQualityFloor } from "../../src/roles/registry.js";
import type { NormalizedActionEvent } from "../../src/runtime/stuck-detector.js";
import { OrchestratorRunner, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { DriverKind, HarnessHealth } from "../../src/types.js";

/**
 * Wave A role quality floors: the registry floors, the vendor-agnostic evaluator, catalog_match / override / alternatives /
 * consultation guards, the opt-in `defaults.enforce_role_floors` block, and `orch_catalog.role_floors` plus compact previews.
 */

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");
const BRIEF_BUDGET_BYTES = 8_000;

const OVERRIDE_BELOW = /^override_below_role_floor — /;
const FALLBACK_BELOW = /^fallback_below_role_floor — /;
const AVOIDED = /^role_avoided_model — /;
const PLAN_FLOOR = /^role_floor — /;

function loadConfig(): ConfigSnapshot {
  return structuredClone(new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load());
}

/** A built-in card as the fields `ModelSchema` accepts: the resolver's derived and provenance keys are dropped. */
function cardFields(id: string): Record<string, unknown> {
  const {
    field_provenance: _fields, _base_hash: _hash, is_stale: _stale, freshness: _freshness, provenance: _provenance,
    default_changed: _changed, ...card
  } = structuredClone(loadConfig().models[id]);
  return card;
}

/** The explicit opt-out: breaches are reported and never block (the pre-default-on behavior the advisory tests describe). */
function advisory(config: ConfigSnapshot): ConfigSnapshot {
  config.defaults.enforce_role_floors = false;
  return config;
}

type CardChanges = Partial<ConfigSnapshot["models"][string]> & { copyOf: string };

/** A snapshot where only the given models (copies of real cards, with synthetic vendors) are enabled. */
function configWithOnly(models: Record<string, CardChanges>): ConfigSnapshot {
  const config = loadConfig();
  for (const model of Object.values(config.models)) model.enabled = false;
  for (const [id, { copyOf, ...changes }] of Object.entries(models)) {
    config.models[id] = { ...structuredClone(config.models[copyOf]), cli_model: id, enabled: true, ...changes };
  }
  return config;
}

/** Frontier card (deep tier, medium+ efforts) of a synthetic vendor. */
const deepCard = (copyOf: string, vendor: string, changes: Partial<CardChanges> = {}): CardChanges =>
  ({ copyOf, vendor_family: vendor, tier: "deep", best_for: [], avoid_for: [], ...changes });

/** The incident model: a standard-tier, low-effort card that says to avoid final security review and acceptance checks. */
const WEAK_CARD: CardChanges = {
  copyOf: "claude-sonnet-5-5", vendor_family: "vendor-weak", tier: "standard", efforts: ["low"], default_effort: "low",
  // Strong keyword fit, so without the floor key it would outscore a deep card with no best_for.
  best_for: ["Security audit and threat model", "Security review", "Vulnerability triage", "Code review", "Architecture"],
  avoid_for: ["Final security review", "Acceptance criteria verification"],
};

const row = (id: string, task_type: string, fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput =>
  ({ id, title: id, task_type, ...fields });

function item(plan: PlanPreviewResult, id: string): PlanPreviewItem {
  const found = plan.items.find((entry) => entry.id === id);
  if (!found) throw new Error(`no item ${id}`);
  return found;
}

const has = (warnings: readonly string[], pattern: RegExp): boolean => warnings.some((warning) => pattern.test(warning));

/** Installed, logged-in, sandboxed probes for the given harnesses. */
function readyHealth(...harnesses: string[]): Record<string, HarnessHealth> {
  return Object.fromEntries(harnesses.map((harness): [string, HarnessHealth] => [harness, {
    harness, driver: harness as DriverKind, enabled: true, installed: true, auth_status: "ready",
    security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: FRESH_DATE.toISOString(),
  }]));
}

describe("role quality floors in the registry", () => {
  it("gives the verdict roles a deep/medium floor, the advisory roles an avoid_for-only floor, and every other role none", () => {
    for (const role of ["review", "spec_review", "security", "judge"]) {
      expect(roleQualityFloor(role), role).toEqual({ minTier: "deep", minEffort: "medium", checkAvoidFor: true });
    }
    for (const role of ["architecture", "second_opinion", "root_cause"]) expect(roleQualityFloor(role), role).toEqual({ checkAvoidFor: true });
    const floored = new Set(["review", "spec_review", "security", "judge", "architecture", "second_opinion", "root_cause"]);
    for (const role of Object.keys(ROLES).filter((id) => !floored.has(id))) expect(roleQualityFloor(role), role).toBeUndefined();
    // Aliases resolve before the lookup.
    expect(roleQualityFloor("security_review")).toEqual(roleQualityFloor("security"));
    expect(roleQualityFloor("code_review")).toEqual(roleQualityFloor("review"));
    expect(roleQualityFloor("synthesis")).toEqual({ checkAvoidFor: true });
    expect(ROLE_FLOORS).toEqual({ review: "deep", spec_review: "deep", security: "deep", judge: "deep" });
    expect([...COMPLEXITY_EXEMPT_ROLES].sort()).toEqual(["judge", "review", "security", "spec_review"]);
  });
});

describe("evaluateRoleFloor", () => {
  const deep = { model: { tier: "deep" as const, avoid_for: [] } };

  it("passes medium and stronger efforts, but fails off/none/minimal/low", () => {
    for (const effort of ["medium", "high", "xhigh", "max", "MEDIUM"]) {
      expect(evaluateRoleFloor("security", deep, effort).ok, effort).toBe(true);
    }
    for (const effort of ["off", "none", "minimal", "low", " Low "]) {
      const result = evaluateRoleFloor("security", deep, effort);
      expect(result, effort).toMatchObject({ ok: false, effortBelow: true, tierBelow: false });
    }
  });

  it("fails an opaque effort on a medium floor unless the card maps it to medium or higher", () => {
    const withProfile = (effort_profile: Record<string, { rank?: EffortLadderLevel; avoid?: boolean }>) =>
      ({ model: { tier: "deep" as const, avoid_for: [], effort_profile } });
    // No rank at all: the effort is unverified, so it cannot pass as medium.
    for (const effort of ["default", "auto", "turbo"]) {
      expect(evaluateRoleFloor("security", deep, effort), effort).toMatchObject({
        ok: false, effortBelow: true, tierBelow: false, reasons: [`effort ${effort} is unverified for medium floor`],
      });
    }
    // A profile entry without a rank, or for another effort, maps nothing.
    expect(evaluateRoleFloor("review", withProfile({ default: { avoid: false } }), "default").ok).toBe(false);
    expect(evaluateRoleFloor("review", withProfile({ other: { rank: "high" } }), "default").ok).toBe(false);
    // Mapped to medium or stronger: verified, so it passes.
    for (const rank of ["medium", "high", "xhigh", "max"] as const) {
      expect(evaluateRoleFloor("judge", withProfile({ default: { rank } }), "default"), rank).toMatchObject({ ok: true, effortBelow: false });
    }
    // Mapped below medium: ranked, and reported as below rather than unverified.
    for (const rank of ["off", "none", "minimal", "low"] as const) {
      expect(evaluateRoleFloor("judge", withProfile({ default: { rank } }), "default"), rank).toMatchObject({
        ok: false, effortBelow: true, reasons: ["effort default below medium"],
      });
    }
    // A ladder name keeps its own rank: a card cannot promote "low" past the floor.
    expect(evaluateRoleFloor("security", withProfile({ low: { rank: "max" } }), "low")).toMatchObject({ ok: false, effortBelow: true });
    // A role without an effort floor never judges the effort.
    expect(evaluateRoleFloor("architecture", deep, "default").ok).toBe(true);
    expect(evaluateRoleFloor("implementation", deep, "default").ok).toBe(true);
  });

  it("ranks ladder efforts directly and opaque ones only through effort_profile", () => {
    expect(EFFORT_LADDER).toEqual(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(EFFORT_LADDER.map((level) => effortRank(level))).toEqual([0, 0, 1, 2, 3, 4, 5, 6]);
    expect(effortRank(" HIGH ")).toBe(4);
    expect(effortRank("default")).toBeUndefined();
    expect(effortRank("default", {})).toBeUndefined();
    expect(effortRank("default", { effort_profile: { default: { rank: "high" } } })).toBe(4);
    expect(effortRank("default", { effort_profile: { default: { note: "no rank" } } })).toBeUndefined();
    // The ladder wins over the profile, and an inherited object key is never read as a profile entry.
    expect(effortRank("low", { effort_profile: { low: { rank: "max" } } })).toBe(2);
    expect(effortRank("constructor", { effort_profile: {} })).toBeUndefined();
    expect(evaluateEffortRank).toBe(effortRank);
  });

  it("ranks specialist and standard below deep, and leaves roles without a tier floor alone", () => {
    for (const tier of ["light", "standard", "specialist"] as const) {
      expect(evaluateRoleFloor("judge", { model: { tier, avoid_for: [] } }, "high")).toMatchObject({ ok: false, tierBelow: true });
      expect(evaluateRoleFloor("architecture", { model: { tier, avoid_for: [] } }, "low").ok).toBe(true);
      expect(evaluateRoleFloor("implementation", { model: { tier, avoid_for: ["Review, security"] } }, "low").ok).toBe(true);
    }
  });

  it("matches avoid_for by role name, alias or keyword, but never a negated mention", () => {
    const withNotes = (avoid_for: string[]) => ({ model: { tier: "deep" as const, avoid_for } });
    expect(evaluateRoleFloor("security", withNotes(["Final security review"]), "high").avoidedNotes).toEqual(["Final security review"]);
    expect(evaluateRoleFloor("spec_review", withNotes(["Spec review of large patches"]), "high").ok).toBe(false);
    expect(evaluateRoleFloor("review", withNotes(["Code review and final approval of changes"]), "high").ok).toBe(false);
    expect(evaluateRoleFloor("architecture", withNotes(["Architecture and complex system logic"]), "low").ok).toBe(false);
    // Negative controls: the role word follows "without"/"no", so the note is about the model's own edits.
    for (const note of ["Critical edits without review", "Large refactors with no review", "Правки без ревью"]) {
      expect(evaluateRoleFloor("review", withNotes([note]), "high"), note).toMatchObject({ ok: true, avoidedNotes: [] });
    }
    // A negated mention does not hide a later, real one.
    expect(evaluateRoleFloor("review", withNotes(["Edits without review; final review"]), "high").ok).toBe(false);
  });
});

describe("manual overrides below a role floor", () => {
  // Advisory mode (the explicit opt-out): the breach is reported on the row and the plan stays launchable.
  const config = () => advisory(configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "weak-c": WEAK_CARD }));

  it.each([
    ["security", "Final security review"],
    ["spec_review", "Acceptance criteria verification"],
  ])("flags %s on a standard, low-effort, avoided model with both warnings, role_floor and a plan warning", (role, note) => {
    const plan = buildPlanPreview({ config: config(), subtasks: [row("verdict", role, { override: { model: "weak-c" } })] });
    const verdict = item(plan, "verdict");
    // The explicit choice is never re-routed.
    expect(verdict).toMatchObject({ model: "weak-c", effort: "low", selection_source: "override" });
    expect(has(verdict.warnings, OVERRIDE_BELOW)).toBe(true);
    expect(verdict.warnings.find((warning) => OVERRIDE_BELOW.test(warning))).toMatch(/tier standard, effort low.*tier deep, effort medium or higher/);
    expect(verdict.warnings.find((warning) => AVOIDED.test(warning))).toContain(JSON.stringify(note));
    expect(verdict.role_floor).toEqual({ ok: false, reasons: ["tier standard below deep", "effort low below medium", `avoid_for ${JSON.stringify(note)}`] });
    expect(plan.warnings.find((warning) => PLAN_FLOOR.test(warning))).toContain("verdict");
    expect(plan.launchable).toBe(true);
  });

  it("localizes the warnings in Russian with the same codes", () => {
    const plan = buildPlanPreview({ config: config(), locale: "ru", subtasks: [row("sec", "security", { override: { model: "weak-c" } })] });
    expect(item(plan, "sec").warnings.find((warning) => OVERRIDE_BELOW.test(warning))).toMatch(/ниже порога качества/);
    expect(item(plan, "sec").warnings.find((warning) => AVOIDED.test(warning))).toMatch(/советует не использовать/);
    expect(plan.warnings.find((warning) => PLAN_FLOOR.test(warning))).toMatch(/ниже порога качества/);
  });

  it("flags an explicit low effort on a deep model, and stays quiet for a passing override", () => {
    const low = buildPlanPreview({ config: config(), subtasks: [row("rev", "review", { override: { model: "deep-a", effort: "low" } })] });
    expect(item(low, "rev").role_floor).toEqual({ ok: false, reasons: ["effort low below medium"] });
    expect(has(item(low, "rev").warnings, AVOIDED)).toBe(false);

    const fine = buildPlanPreview({ config: config(), subtasks: [row("rev", "review", { override: { model: "deep-a", effort: "medium" } })] });
    expect(item(fine, "rev")).not.toHaveProperty("role_floor");
    expect(has(fine.warnings.map((warning) => warning.replace(/^#\d+: /, "")), /role_floor|below_role_floor|role_avoided_model/)).toBe(false);
  });

  it('does not treat "Critical edits without review" as avoiding the review role', () => {
    const negated = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_for: ["Critical edits without review"] }) });
    const plan = buildPlanPreview({ config: negated, subtasks: [row("rev", "review", { override: { model: "deep-a" } })] });
    expect(has(item(plan, "rev").warnings, AVOIDED)).toBe(false);
    expect(item(plan, "rev")).not.toHaveProperty("role_floor");
    // Positive control: a real mention on the same card is flagged.
    const real = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_for: ["Code review and final approval"] }) });
    expect(has(item(buildPlanPreview({ config: real, subtasks: [row("rev", "review", { override: { model: "deep-a" } })] }), "rev").warnings, AVOIDED))
      .toBe(true);
  });
});

describe("pool selection with a role floor", () => {
  it("ranks a ready deep candidate above a better-scored standard one", () => {
    const config = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "weak-c": WEAK_CARD });
    const plan = buildPlanPreview({ config, subtasks: [row("sec", "security")] });
    expect(item(plan, "sec")).toMatchObject({ model: "deep-a", selection_source: "pool" });
    expect(item(plan, "sec")).not.toHaveProperty("role_floor");
    // The standard card stays on offer, marked as below the floor.
    expect(item(plan, "sec").alternatives.find((alternative) => alternative.model === "weak-c")).toMatchObject({ below_role_floor: true });
  });

  it("raises a low default effort to the weakest supported effort that meets the floor", () => {
    const medium = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { efforts: ["low", "medium"], default_effort: "low" }) });
    expect(item(buildPlanPreview({ config: medium, subtasks: [row("sec", "security")] }), "sec"))
      .toMatchObject({ model: "deep-a", effort: "medium", selection_source: "pool" });
    const xhigh = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { efforts: ["low", "xhigh"], default_effort: "low" }) });
    const plan = buildPlanPreview({ config: xhigh, subtasks: [row("sec", "security")] });
    expect(item(plan, "sec").effort).toBe("xhigh");
    expect(item(plan, "sec")).not.toHaveProperty("role_floor");
  });

  it("still routes the only (below-floor) candidate, flagged with fallback_below_role_floor and role_floor", () => {
    const config = advisory(configWithOnly({ "weak-c": WEAK_CARD }));
    const plan = buildPlanPreview({ config, subtasks: [row("sec", "security")] });
    const sec = item(plan, "sec");
    expect(sec).toMatchObject({ model: "weak-c", effort: "low", selection_source: "pool" });
    expect(has(sec.warnings, FALLBACK_BELOW)).toBe(true);
    expect(has(sec.warnings, AVOIDED)).toBe(true);
    expect(has(sec.warnings, OVERRIDE_BELOW)).toBe(false);
    expect(sec.role_floor?.ok).toBe(false);
    expect(has(plan.warnings, PLAN_FLOOR)).toBe(true);
    expect(plan.launchable).toBe(true);
    // By default the same lone candidate is refused plan-locally: a pool pick is never exempt from the floor, and no compliant
    // candidate exists, so the row is still shown (with the reason) instead of the preview throwing.
    const enforced = buildPlanPreview({
      config: configWithOnly({ "weak-c": WEAK_CARD }), healthByHarness: readyHealth("claude"), subtasks: [row("sec", "security")],
    });
    expect(item(enforced, "sec")).toMatchObject({ model: "weak-c", selection_source: "pool", launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(item(enforced, "sec").missing_capabilities?.some((entry) => entry.startsWith("role_floor:"))).toBe(true);
    expect(item(enforced, "sec").warnings.find((warning) => FALLBACK_BELOW.test(warning))).toMatch(/Blocked by defaults\.enforce_role_floors/);
    expect(enforced).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
  });
});

describe("retired preset exemption", () => {
  const FLOORED_ROLES = ["review", "spec_review", "security", "judge", "architecture", "second_opinion", "root_cause"];

  it.each(["budget", "fast-sprint", "open-weights"])("the legacy %s preset exempts nothing: every floored role is pool-routed and floor-compliant", (preset) => {
    const plan = buildPlanPreview({ config: loadConfig(), preset, subtasks: FLOORED_ROLES.map((role) => row(role, role, { mode: "readonly" })) });
    expect(plan.deprecations).toEqual([{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }]);
    expect(plan.launchable).toBe(true);
    for (const entry of plan.items) {
      expect(entry.selection_source, entry.id).toBe("pool");
      expect(entry, entry.id).not.toHaveProperty("role_floor");
      expect(has(entry.warnings, OVERRIDE_BELOW) || has(entry.warnings, FALLBACK_BELOW) || has(entry.warnings, AVOIDED), entry.id).toBe(false);
      // Zero preset exemption: the verdict roles meet the floor for real.
      if (["review", "spec_review", "security", "judge"].includes(entry.task_type)) {
        const config = loadConfig();
        expect(evaluateRoleFloor(entry.task_type, { model: config.models[entry.model] }, entry.effort).ok, entry.id).toBe(true);
      }
    }
    expect(has(plan.warnings, PLAN_FLOOR)).toBe(false);
  });

  it("enforces the judge floor by default and only reports a breach under the explicit enforce_role_floors = false opt-out", () => {
    // The only enabled model is the standard-tier card the old fast-sprint preset used for the judge.
    const only = (): ConfigSnapshot => configWithOnly({ "fast-judge": { copyOf: "claude-sonnet-5-5", vendor_family: "vendor-fast", tier: "standard" } });
    const enforced = buildPlanPreview({ config: only(), healthByHarness: readyHealth("claude"), subtasks: [row("judge", "judge", { mode: "readonly" })] });
    expect(item(enforced, "judge")).toMatchObject({ model: "fast-judge", selection_source: "pool", launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(item(enforced, "judge").role_floor?.ok).toBe(false);
    expect(enforced).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });

    const relaxed = buildPlanPreview({ config: advisory(only()), healthByHarness: readyHealth("claude"), subtasks: [row("judge", "judge", { mode: "readonly" })] });
    expect(item(relaxed, "judge")).toMatchObject({ model: "fast-judge", selection_source: "pool" });
    expect(item(relaxed, "judge").role_floor?.ok).toBe(false);
    expect(has(item(relaxed, "judge").warnings, FALLBACK_BELOW)).toBe(true);
    expect(relaxed.launchable).toBe(true);
  });
});

describe("defaults.enforce_role_floors", () => {
  const config = (enforce: boolean) => {
    const snapshot = configWithOnly({
      "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_for: ["Architecture and complex system logic"] }), "weak-c": WEAK_CARD,
    });
    snapshot.defaults.enforce_role_floors = enforce;
    return snapshot;
  };

  it("blocks a below-floor verdict override with CAPABILITY_MISMATCH while delegation stays available", () => {
    const plan = buildPlanPreview({
      config: config(true), healthByHarness: readyHealth("claude", "codex"), subtasks: [row("rev", "review", { override: { model: "weak-c" } })],
    });
    const rev = item(plan, "rev");
    expect(rev).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    // "Final security review" names the review role too (keyword "review").
    expect(rev.missing_capabilities).toEqual([
      "role_floor: tier standard below deep", "role_floor: effort low below medium", 'role_floor: avoid_for "Final security review"',
    ]);
    expect(rev.warnings.find((warning) => OVERRIDE_BELOW.test(warning))).toMatch(/Blocked by defaults\.enforce_role_floors/);
    expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
  });

  it("is on by default: the built-in config blocks the same override without any setting", () => {
    expect(loadConfig().defaults.enforce_role_floors).toBe(true);
    expect(DefaultsSchema.parse({}).enforce_role_floors).toBe(true);
    const untouched = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "weak-c": WEAK_CARD });
    const blocked = buildPlanPreview({ config: untouched, subtasks: [row("rev", "review", { override: { model: "weak-c" } })] });
    expect(item(blocked, "rev")).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(blocked.launchable).toBe(false);
    // Negative control: the same plan with a floor-meeting override launches.
    const passing = buildPlanPreview({ config: untouched, subtasks: [row("rev", "review", { override: { model: "deep-a" } })] });
    expect(passing.launchable).toBe(true);
    expect(item(passing, "rev")).not.toHaveProperty("blocked_reason");
  });

  it("only warns when switched off, and never blocks an advisory role or a passing route", () => {
    const warnOnly = buildPlanPreview({ config: config(false), subtasks: [row("rev", "review", { override: { model: "weak-c" } })] });
    expect(warnOnly.launchable).toBe(true);
    expect(item(warnOnly, "rev")).not.toHaveProperty("blocked_reason");
    expect(item(warnOnly, "rev").role_floor?.ok).toBe(false);

    const advisory = buildPlanPreview({ config: config(true), subtasks: [row("arch", "architecture", { override: { model: "deep-a" } })] });
    expect(item(advisory, "arch").role_floor?.ok).toBe(false);
    expect(has(item(advisory, "arch").warnings, AVOIDED)).toBe(true);
    expect(advisory.launchable).toBe(true);

    const passing = buildPlanPreview({ config: config(true), subtasks: [row("rev", "review", { override: { model: "deep-a" } })] });
    expect(passing.launchable).toBe(true);
  });
});

describe("floor-aware alternatives", () => {
  it("suggests a floor-adequate effort and marks a below-floor alternative", () => {
    const config = configWithOnly({
      "deep-a": deepCard("claude-opus-5-5", "vendor-a"),
      "deep-b": deepCard("gpt-6.2-sol", "vendor-b", { efforts: ["low", "medium", "high"], default_effort: "low" }),
      "weak-c": WEAK_CARD,
    });
    const plan = buildPlanPreview({ config, subtasks: [row("sec", "security", { override: { model: "deep-a" } })] });
    const alternatives = item(plan, "sec").alternatives;
    const deep = alternatives.find((alternative) => alternative.model === "deep-b");
    expect(deep).toMatchObject({ effort: "medium" });
    expect(deep).not.toHaveProperty("below_role_floor");
    const weak = alternatives.find((alternative) => alternative.model === "weak-c");
    if (weak) expect(weak).toMatchObject({ below_role_floor: true, reason: expect.stringContaining("below role floor") });
    // A compliant alternative is listed before a below-floor one within the same bucket.
    expect(alternatives[0].model).toBe("deep-b");
  });

  it("ranks floor-compliant runtime replacements first with a floor-adequate effort", () => {
    const config = configWithOnly({
      "deep-a": deepCard("claude-opus-5-5", "vendor-a", { efforts: ["low", "medium", "high"], default_effort: "low" }),
      "deep-b": deepCard("gpt-6.2-sol", "vendor-b"),
      "weak-c": WEAK_CARD,
    });
    const healthByHarness = readyHealth("claude", "codex");
    const alternatives = suggestRuntimeAlternatives({
      config, healthByHarness, failedHarness: "codex", failedModel: "deep-b", role: "security", mode: "readonly",
      failureScope: "model", errorCode: "RATE_LIMITED",
    });
    expect(alternatives[0]).toMatchObject({ model: "deep-a", effort: "medium" });
    expect(alternatives.find((alternative) => alternative.model === "weak-c")).toMatchObject({ below_role_floor: true });
  });
});

describe("design consultation partial duplication", () => {
  const consult = (config: ConfigSnapshot) => buildPlanPreview({
    config, intent: "design_consult", host_vendor: "vendor-host",
    subtasks: [
      row("arch", "architecture", { override: { model: "deep-a" } }),
      row("cause", "root_cause", { override: { model: "deep-a" } }),
      row("second", "second_opinion", { override: { model: "deep-b" } }),
    ],
  });
  const base = { "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "deep-b": deepCard("gpt-6.2-sol", "vendor-b"), "weak-c": WEAK_CARD };

  it("keeps the stronger route and offers no weak third vendor when no floor-meeting replacement is ready", () => {
    const plan = consult(configWithOnly(base));
    for (const id of ["arch", "cause"]) {
      const advisor = item(plan, id);
      expect(advisor.warnings.some((warning) => /advisors share one vendor \(vendor-a\).*stronger route is kept on purpose/.test(warning)), id)
        .toBe(true);
      expect(advisor.warnings.some((warning) => /route one of them to another vendor/.test(warning)), id).toBe(false);
      expect(advisor.alternatives, id).toEqual([]);
    }
    // No consultation replacement ever names the weak third vendor.
    expect(["arch", "cause"].flatMap((id) => item(plan, id).alternatives).some((alternative) => alternative.model === "weak-c")).toBe(false);
  });

  it("keeps the actionable warning with floor-meeting replacements when a deep third vendor is ready", () => {
    const plan = consult(configWithOnly({ ...base, "deep-d": deepCard("gpt-6.2-sol", "vendor-d") }));
    for (const id of ["arch", "cause"]) {
      const advisor = item(plan, id);
      expect(advisor.warnings.some((warning) => /several advisors resolve to one vendor \(vendor-a\)/.test(warning)), id).toBe(true);
      expect(advisor.alternatives.map((alternative) => alternative.model), id).toEqual(["deep-d"]);
    }
  });
});

describe("runtime role-floor admission (defaults.enforce_role_floors)", { timeout: 20_000 }, () => {
  const CYBER_REFUSAL = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. " +
    "Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier.";
  const script = (code: string) => `SCRIPT:${code}`;
  const say = (text: string) => `require("node:fs").writeSync(1, JSON.stringify(${JSON.stringify(text)}) + "\\n");`;
  const OK = script(say("ok"));
  const REFUSE = script(`process.stderr.write(${JSON.stringify(CYBER_REFUSAL)}); process.exit(1);`);
  const STOCK_CLAUDE = new ClaudeAdapter();

  let root: string;
  let invocations: BuildInvocationInput[];
  let runner: OrchestratorRunner;

  function createAdapter(): CliAdapter {
    return {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      executionEnvelopes: STOCK_CLAUDE.executionEnvelopes,
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        invocations.push(input);
        const at = input.prompt.lastIndexOf("SCRIPT:");
        return {
          command: process.execPath, args: ["-e", input.prompt.slice(at + "SCRIPT:".length)], stdin: "", nativeEffort: input.effort,
          tempFiles: [], warnings: [], outputMode: "buffered",
        };
      },
      createStreamParser() {
        const text: string[] = [];
        const actions = new BoundedEventQueue<NormalizedActionEvent>();
        const turns = new BoundedEventQueue<AssistantTurnEvent>();
        return {
          pushLine(line) {
            if (!line) return;
            const value = JSON.parse(line) as unknown;
            if (typeof value === "string") {
              text.push(value);
              turns.push({ textLength: value.length, hadToolCall: false });
            }
          },
          finish(input) {
            if (input.exitCode) return classifiedFailure("Mock", input, undefined, "NON_ZERO_EXIT");
            return { ok: true, summary: text.join("\n") };
          },
          checkpoint: () => ({ tool_trail: [], turns: 0 }),
          drainActionEvents: () => actions.drain(),
          drainAssistantTurns: () => turns.drain(),
        };
      },
    };
  }

  async function makeRunner(defaults: string, models = ""): Promise<OrchestratorRunner> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, `[defaults]\n${defaults}\n${models}\n`);
    const adapter = createAdapter();
    return new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: {
        get: () => adapter,
        async probeHarness() { throw new Error("No live probe expected"); },
        getCachedHealth: (id, harness) => ({
          harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
          security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
        }),
      },
      runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, terminateGraceMs: 80, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
  }

  const planItem = (id: string, extra: Partial<StoredPlanItem>): StoredPlanItem =>
    ({ harness: "claude", model: "claude-opus-5-5", effort: "high", id, mode: "readonly", isolation: "shared", prompt: OK, ...extra });
  const direct = (extra: Record<string, unknown>) => runner.run({ cwd: root, mode: "readonly", prompt: OK, ...extra } as never);
  const MISMATCH = { code: "CAPABILITY_MISMATCH", retryable: false, safe_to_reroute: false, failure_scope: "job" };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-role-admission-")));
    invocations = [];
    runner = await makeRunner("enforce_role_floors = true");
  });

  afterEach(async () => {
    try {
      await runner.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  /** Nothing was admitted: no process, no job, no queue entry, and no cooldown for the harness. */
  function expectNothingStarted(): void {
    expect(invocations).toHaveLength(0);
    expect(runner.listJobs({})).toEqual([]);
    expect(runner.getRuntimeDegradations()).toEqual([]);
  }

  it("refuses a direct role-bound run below the floor with role_floor details, before any spawn", async () => {
    await expect(direct({ harness: "claude", model: "claude-opus-5-5", role: "security", effort: "low" })).rejects.toMatchObject({
      ...MISMATCH,
      message: expect.stringMatching(/effort low below medium.*defaults\.enforce_role_floors is enabled.*No worker was started/s),
      details: {
        role: "security", model: "claude-opus-5-5", effort: "low", role_floor: ["effort low below medium"],
        missing_capabilities: ["role_floor: effort low below medium"],
      },
    });
    // An alias of a verdict role is judged as the canonical role, and a standard-tier model breaches the tier floor.
    await expect(direct({ harness: "claude", model: "claude-sonnet-5-5", role: "code_review", effort: "high" })).rejects.toMatchObject({
      ...MISMATCH, details: { role: "review", role_floor: ["tier standard below deep"] },
    });
    expectNothingStarted();
    // Controls: a compliant route, a role-less run and an advisory role all start.
    expect((await direct({ harness: "claude", model: "claude-opus-5-5", role: "security", effort: "high" })).status).toBe("completed");
    expect((await direct({ harness: "claude", model: "claude-sonnet-5-5", effort: "low" })).status).toBe("completed");
    expect((await direct({ harness: "claude", model: "claude-sonnet-5-5", role: "architecture", effort: "low" })).status).toBe("completed");
    expect(invocations).toHaveLength(3);
  });

  it("changes nothing when enforce_role_floors is off", async () => {
    await runner.shutdown();
    runner = await makeRunner("enforce_role_floors = false");
    expect((await direct({ harness: "claude", model: "claude-opus-5-5", role: "security", effort: "low" })).status).toBe("completed");
    expect(invocations).toHaveLength(1);
  });

  it("refuses a role on a model whose structured avoid_roles lists it, for a role without a floor too", async () => {
    await runner.shutdown();
    runner = await makeRunner("enforce_role_floors = true", '[models.claude-opus-5-5]\navoid_roles = ["ui", "ui_design"]\n');
    await expect(direct({ harness: "claude", model: "claude-opus-5-5", role: "ui_design", effort: "high" })).rejects.toMatchObject({
      ...MISMATCH, details: { role: "ui_design", role_floor: ["avoid_roles includes ui_design"] },
    });
    expectNothingStarted();
    expect((await direct({ harness: "claude", model: "claude-opus-5-5", role: "implementation", effort: "high" })).status).toBe("completed");
  });

  it("refuses saved override and catalog_match routes below the floor, and keeps an unchanged preset pick", async () => {
    runner.savePlan({
      plan_id: "routes", cwd: root,
      items: [
        planItem("by-override", { model: "claude-sonnet-5-5", task_type: "security", selection_source: "override" }),
        planItem("by-match", { model: "claude-sonnet-5-5", task_type: "judge", selection_source: "catalog_match" }),
        // The intentional preset pick (fast-sprint judge on a standard model at low effort) is never blocked.
        planItem("by-preset", { model: "claude-sonnet-5-5", effort: "low", task_type: "judge", selection_source: "preset" }),
        // A row without a role is not judged at all.
        planItem("no-role", { model: "claude-sonnet-5-5", effort: "low", selection_source: "override" }),
      ],
    });
    for (const subtask_id of ["by-override", "by-match"]) {
      await expect(runner.run({ plan_id: "routes", subtask_id }), subtask_id).rejects.toMatchObject({
        ...MISMATCH, details: { model: "claude-sonnet-5-5", role_floor: ["tier standard below deep"] },
      });
    }
    expectNothingStarted();
    expect((await runner.run({ plan_id: "routes", subtask_id: "by-preset" })).status).toBe("completed");
    expect((await runner.run({ plan_id: "routes", subtask_id: "no-role" })).status).toBe("completed");
    expect(invocations).toHaveLength(2);
    // The same saved routes run when the switch is off.
    await runner.shutdown();
    runner = await makeRunner("enforce_role_floors = false");
    runner.savePlan({ plan_id: "off", cwd: root, items: [planItem("by-override", { model: "claude-sonnet-5-5", task_type: "security", selection_source: "override" })] });
    expect((await runner.run({ plan_id: "off", subtask_id: "by-override" })).status).toBe("completed");
  });

  it("refuses a refusal reroute onto a below-floor model without spending the one allowed reroute", async () => {
    runner.savePlan({
      plan_id: "refused", cwd: root,
      items: [planItem("scan", { task_type: "security", selection_source: "preset", prompt: REFUSE })],
    });
    const refused = await runner.run({ plan_id: "refused", subtask_id: "scan" });
    expect(refused.error).toMatchObject({ code: "CONTENT_REFUSAL", remediation: "reroute_independent_once" });
    // Offered replacements already meet the floor: no below-floor candidate is suggested.
    const config = new ConfigManager({ userPath: join(root, "override.toml") }).load();
    const offered = refused.error?.suggested_alternatives ?? [];
    expect(offered.length).toBeGreaterThan(0);
    for (const alternative of offered) {
      expect(evaluateRoleFloor("security", { model: config.models[alternative.model] }, alternative.effort).ok, alternative.model).toBe(true);
    }
    const started = invocations.length;
    // The host names an independent but standard-tier model anyway: refused at admission as a floor breach.
    await expect(runner.run({ plan_id: "refused", subtask_id: "scan", harness: "codex", model: "gpt-6.1-terra", prompt: OK })).rejects.toMatchObject({
      ...MISMATCH, details: { role: "security", model: "gpt-6.1-terra", role_floor: expect.arrayContaining(["tier standard below deep"]) },
    });
    expect(invocations).toHaveLength(started);
    expect(runner.listJobs({ planId: "refused" })).toHaveLength(1);
    expect(runner.getRuntimeDegradations()).toEqual([]);
    expect((await runner.getPersistedPlan("refused"))?.nodes.scan.state.refusal_reroutes ?? 0).toBe(0);
    // The reroute was not consumed: a compliant independent model still runs it.
    const rerouted = await runner.run({ plan_id: "refused", subtask_id: "scan", harness: "codex", model: "gpt-6.2-sol", prompt: OK });
    expect(rerouted).toMatchObject({ status: "completed", model: "gpt-6.2-sol", selection_source: "override" });
  });

  it("enforces role floors with no setting at all (the default is on)", async () => {
    await runner.shutdown();
    runner = await makeRunner("");
    await expect(direct({ harness: "claude", model: "claude-opus-5-5", role: "security", effort: "low" })).rejects.toMatchObject({
      ...MISMATCH, details: { role: "security", role_floor: ["effort low below medium"] },
    });
    expectNothingStarted();
    expect((await direct({ harness: "claude", model: "claude-opus-5-5", role: "security", effort: "medium" })).status).toBe("completed");
  });

  it("refuses a verdict role at an opaque effort before any spawn, unless the card maps that effort to medium or higher", async () => {
    // grok-build-4.7 is a deep-tier card whose only effort is the CLI's opaque "default".
    await expect(direct({ harness: "grok", model: "grok-build-4.7", role: "security" })).rejects.toMatchObject({
      ...MISMATCH,
      details: {
        role: "security", model: "grok-build-4.7", effort: "default", role_floor: ["effort default is unverified for medium floor"],
        missing_capabilities: ["role_floor: effort default is unverified for medium floor"],
      },
    });
    expectNothingStarted();
    // Negative controls: the same route runs for a role without an effort floor, and without a role.
    expect((await direct({ harness: "grok", model: "grok-build-4.7", role: "architecture" })).status).toBe("completed");
    expect((await direct({ harness: "grok", model: "grok-build-4.7" })).status).toBe("completed");
    // An explicit mapping below medium is still refused, now as a ranked effort.
    await runner.shutdown();
    runner = await makeRunner("", '[models."grok-build-4.7".effort_profile.default]\nrank = "low"\n');
    await expect(direct({ harness: "grok", model: "grok-build-4.7", role: "security" })).rejects.toMatchObject({
      ...MISMATCH, details: { role_floor: ["effort default below medium"] },
    });
    // Mapped to medium: the effort is verified and the review starts.
    await runner.shutdown();
    runner = await makeRunner("", '[models."grok-build-4.7".effort_profile.default]\nrank = "medium"\n');
    expect((await direct({ harness: "grok", model: "grok-build-4.7", role: "security" })).status).toBe("completed");
  });

  const OPUS = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
  const SOL = { harness: "codex", model: "gpt-6.2-sol", effort: "high" };

  it.each([
    // [policy key, [defaults] line, refused route, allowed route]
    ["allowed_models", 'allowed_models = ["gpt-sol"]', OPUS, SOL],
    ["allowed_vendors", 'allowed_vendors = ["OpenAI"]', OPUS, SOL],
    ["max_cost_tier", 'max_cost_tier = "medium"', OPUS, SOL],
    ["max_effort", 'max_effort = "medium"', OPUS, { ...OPUS, effort: "medium" }],
  ])("refuses a route outside defaults.%s before any spawn, role-bound or not", async (policy, setting, refused, allowed) => {
    await runner.shutdown();
    runner = await makeRunner(setting);
    for (const extra of [{}, { role: "implementation" }]) {
      await expect(direct({ ...refused, ...extra }), JSON.stringify(extra)).rejects.toMatchObject({
        ...MISMATCH,
        message: expect.stringMatching(/outside the operator's routing policy.*No worker was started/s),
        details: {
          harness: refused.harness, model: refused.model, effort: refused.effort,
          missing_capabilities: [`policy:${policy}`], policy: [{ policy, reason: expect.any(String) }],
        },
      });
    }
    expectNothingStarted();
    // Negative control: a route inside the policy starts under the same setting.
    expect((await direct(allowed)).status).toBe("completed");
    expect(invocations).toHaveLength(1);
  });

  it("denies every route for an empty allowlist and fails closed on an unranked effort or an unknown vendor", async () => {
    for (const [setting, policy] of [["allowed_models = []", "allowed_models"], ["allowed_vendors = []", "allowed_vendors"]] as const) {
      await runner.shutdown();
      runner = await makeRunner(setting);
      for (const route of [OPUS, SOL]) {
        await expect(direct(route), `${setting} ${route.model}`).rejects.toMatchObject({
          ...MISMATCH, details: { missing_capabilities: [`policy:${policy}`] },
        });
      }
      expectNothingStarted();
    }
    // The highest ceiling still refuses an effort with no rank: "default" cannot be shown to be within it.
    await runner.shutdown();
    runner = await makeRunner('max_effort = "max"');
    await expect(direct({ harness: "grok", model: "grok-build-4.7" })).rejects.toMatchObject({
      ...MISMATCH, details: { effort: "default", missing_capabilities: ["policy:max_effort"] },
    });
    expectNothingStarted();
    expect((await direct({ ...OPUS, effort: "max" })).status).toBe("completed");
    // cursor-auto declares the vendor "unknown": naming "unknown" in the allowlist never admits it.
    await runner.shutdown();
    runner = await makeRunner('allowed_vendors = ["unknown", "anthropic"]');
    invocations = [];
    await expect(direct({ harness: "cursor", model: "cursor-auto" })).rejects.toMatchObject({
      ...MISMATCH, details: { missing_capabilities: ["policy:allowed_vendors"] },
    });
    expect(invocations).toHaveLength(0);
    expect((await direct(OPUS)).status).toBe("completed");
  });

  it("applies the operator policy to an unchanged preset pick, which only the role floor exempts", async () => {
    await runner.shutdown();
    runner = await makeRunner('max_cost_tier = "low"');
    runner.savePlan({
      plan_id: "policy", cwd: root,
      items: [
        planItem("by-preset", { task_type: "implementation", selection_source: "preset" }),
        planItem("cheap", { harness: "codex", model: "gpt-6.1-terra", effort: "medium", task_type: "implementation", selection_source: "preset" }),
      ],
    });
    await expect(runner.run({ plan_id: "policy", subtask_id: "by-preset" })).rejects.toMatchObject({
      ...MISMATCH, details: { model: "claude-opus-5-5", missing_capabilities: ["policy:max_cost_tier"] },
    });
    expectNothingStarted();
    expect((await runner.run({ plan_id: "policy", subtask_id: "cheap" })).status).toBe("completed");
  });
});

describe("MCP surface: orch_catalog role_floors and compact previews", () => {
  let root: string;
  let client: Client;
  let close: () => Promise<void>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-role-floors-"));
    const configPath = join(root, "override.toml");
    // Advisory floors (the explicit opt-out), so the below-floor preview is returned with its diagnostics instead of refused.
    await writeFile(configPath, "[defaults]\nmax_mcp_output_bytes = 6000\nenforce_role_floors = false\n");
    const configManager = new ConfigManager({ userPath: configPath });
    const registry = new AdapterRegistry();
    const fake: AdapterRegistryLike = {
      get: (driver) => registry.get(driver),
      probeHarness: async (id, harness) => ({
        harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
        security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: FRESH_DATE.toISOString(),
        contract: DRIVER_METADATA[harness.driver].contract,
      }),
      getCachedHealth: () => undefined,
    };
    const runner = new OrchestratorRunner({
      configManager, adapterRegistry: fake, runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: fake, runner, settleMs: 0 });
    client = new Client({ name: "role-floors", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    close = async () => {
      await client.close();
      await server.close();
      await runner.shutdown();
    };
  });

  afterEach(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  const text = (reply: Awaited<ReturnType<Client["callTool"]>>): string => (reply.content as Array<{ text: string }>)[0].text;

  it("exposes role_floors next to available_roles within the brief byte budget", async () => {
    // The columnar brief pool lists every model first and sheds `available_roles` before it sheds a model; a page that asks
    // for fewer models keeps both. `role_floors` is on every brief page.
    const reply = await client.callTool({ name: "orch_catalog", arguments: { detail: "brief", limit: 5 } });
    const data = JSON.parse(text(reply)) as { available_roles: string[]; role_floors: Record<string, string>; pool: { cols: string[]; rows: unknown[][] } };
    expect(data.role_floors).toEqual(ROLE_FLOORS);
    expect(data.available_roles.toSorted()).toEqual(Object.keys(ROLES).toSorted());
    expect(data.pool.rows).toHaveLength(5);
    expect(Buffer.byteLength(text(reply))).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);

    const everything = JSON.parse(text(await client.callTool({ name: "orch_catalog", arguments: { detail: "brief" } }))) as {
      role_floors: Record<string, string>; pool: { rows: unknown[][] };
    };
    expect(everything.role_floors).toEqual(ROLE_FLOORS);
    expect(everything.pool.rows.length).toBeGreaterThan(0);
  });

  it("keeps the plan-level role_floor warning and the row's role_floor under a tight output budget", async () => {
    const prompt = "Audit the session token handling end to end. ".repeat(80);
    const reply = await client.callTool({ name: "orch_plan_preview", arguments: {
      subtasks: [
        { id: "sec", title: "Security", task_type: "security", override: { model: "claude-sonnet-5-5", effort: "low" }, prompt },
        { id: "impl", title: "Implement", task_type: "implementation", mode: "write", prompt },
        { id: "qa", title: "Questions", task_type: "codebase_qa", prompt },
      ],
    } });
    expect(reply.isError).toBeFalsy();
    const raw = text(reply);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(6000);
    const data = JSON.parse(raw) as { plan_id: string; markdown_table?: string; warnings: string[]; items: Array<Record<string, unknown>> };
    // Compacted down to the short items (no table, prompts replaced by prompt_stored), yet the floor signals survive.
    expect(data.markdown_table).toBeUndefined();
    const sec = data.items.find((entry) => entry.id === "sec")!;
    expect(sec.prompt).toBeUndefined();
    expect(sec.prompt_stored).toBe(true);
    expect(sec.role_floor).toEqual({ ok: false, reasons: ["tier standard below deep", "effort low below medium"] });
    expect(data.warnings.some((warning) => PLAN_FLOOR.test(warning) && warning.includes("sec"))).toBe(true);
    expect(data.plan_id).toMatch(/^plan_/);
    // Passing rows carry no role_floor key.
    expect(data.items.find((entry) => entry.id === "qa")).not.toHaveProperty("role_floor");
  });

  it("describes capabilities in tools/list without a fixed file-count recipe", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.description ?? ""]));
    expect(byName.orch_catalog).toMatch(/role_floors/);
    expect(byName.orch_plan_preview).toMatch(/role quality floors/);
    expect(byName.orch_run).not.toMatch(/~8 files/);
    expect(byName.orch_status).toMatch(/quorum/);
  });
});

// ---------------------------------------------------------------------------
// Wave 1: structured avoid_roles, effort retention, runtime admission, consultation scarcity
// ---------------------------------------------------------------------------

describe("structured avoid_roles", () => {
  const card = (avoid_roles?: string[]) => ({ model: { tier: "deep" as const, avoid_for: [] as string[], ...(avoid_roles ? { avoid_roles } : {}) } });

  it("accepts canonical roles and rejects an unknown or aliased one, naming it, while staying optional", () => {
    const base = cardFields("claude-opus-5-5");
    expect(ModelSchema.safeParse(base).success).toBe(true);
    expect(ModelSchema.safeParse({ ...base, avoid_roles: ["ui", "review"] }).success).toBe(true);
    const unknown = ModelSchema.safeParse({ ...base, avoid_roles: ["review", "no_such_role"] });
    expect(unknown.success).toBe(false);
    expect(unknown.error?.issues[0]).toMatchObject({ path: ["avoid_roles", 1] });
    expect(unknown.error?.issues[0].message).toContain('"no_such_role"');
    // An alias is not canonical, and the message points at the canonical id.
    const aliased = ModelSchema.safeParse({ ...base, avoid_roles: ["docs"] });
    expect(aliased.success).toBe(false);
    expect(aliased.error?.issues[0].message).toContain('use "writing"');
  });

  it("quarantines a user model override with an unknown role and keeps the built-in card", () => {
    const directory = mkdtempSync(join(tmpdir(), "orch-avoid-roles-"));
    try {
      const userPath = join(directory, "models.toml");
      writeFileSync(userPath, '[models.claude-opus-5-5]\navoid_roles = ["bogus_role"]\n');
      const snapshot = new ConfigManager({ defaultPath: CATALOG_PATH, userPath, now: () => FRESH_DATE }).load();
      expect(snapshot.quarantined).toHaveLength(1);
      expect(snapshot.quarantined[0]).toMatchObject({ section: "models", id: "claude-opus-5-5" });
      expect(snapshot.quarantined[0].reason).toContain("bogus_role");
      expect(snapshot.models["claude-opus-5-5"].avoid_roles).toBeUndefined();

      writeFileSync(userPath, '[models.claude-opus-5-5]\navoid_roles = ["ui", "ui_design"]\n');
      const valid = new ConfigManager({ defaultPath: CATALOG_PATH, userPath, now: () => FRESH_DATE }).load();
      expect(valid.quarantined).toEqual([]);
      expect(valid.models["claude-opus-5-5"].avoid_roles).toEqual(["ui", "ui_design"]);
      // `_unset` clears it again.
      writeFileSync(userPath, '[models.claude-opus-5-5]\navoid_roles = ["ui"]\n_unset = ["avoid_roles"]\n');
      expect(new ConfigManager({ defaultPath: CATALOG_PATH, userPath, now: () => FRESH_DATE }).load().models["claude-opus-5-5"].avoid_roles).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("flags any role the card lists, resolving aliases, distinct from prose avoid_for", () => {
    // A role without a floor (ui) is still avoided; an alias of the evaluated role resolves to the same canonical id.
    expect(evaluateRoleFloor("ui", card(["ui", "ui_design"]), "high")).toMatchObject({
      ok: false, avoidedByRole: true, avoidedNotes: [], tierBelow: false, effortBelow: false, reasons: ["avoid_roles includes ui"],
    });
    expect(evaluateRoleFloor("docs", card(["writing"]), "low")).toMatchObject({ ok: false, avoidedByRole: true, reasons: ["avoid_roles includes writing"] });
    expect(evaluateRoleFloor("security_review", card(["security"]), "high")).toMatchObject({ ok: false, avoidedByRole: true });
    // Negative controls: another role, an empty list and an absent list pass.
    expect(evaluateRoleFloor("implementation", card(["ui", "ui_design"]), "low")).toMatchObject({ ok: true, avoidedByRole: false });
    expect(evaluateRoleFloor("ui", card([]), "low").ok).toBe(true);
    expect(evaluateRoleFloor("ui", card(), "low").ok).toBe(true);
    // Both signals on one verdict role stay distinguishable.
    const both = evaluateRoleFloor("review", { model: { tier: "deep", avoid_for: ["Final code review"], avoid_roles: ["review"] } }, "high");
    expect(both).toMatchObject({ ok: false, avoidedByRole: true, avoidedNotes: ["Final code review"] });
    expect(both.reasons).toEqual(['avoid_for "Final code review"', "avoid_roles includes review"]);
    // The prose alone never sets the structured flag.
    expect(evaluateRoleFloor("review", { model: { tier: "deep", avoid_for: ["Final code review"] } }, "high").avoidedByRole).toBe(false);
  });

  it("reports an avoided model on a non-verdict override with role_floor, never blocking it without the switch", () => {
    const config = advisory(configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_roles: ["ui"] }) }));
    const plan = buildPlanPreview({ config, subtasks: [row("look", "ui", { mode: "readonly", override: { model: "deep-a" } })] });
    const look = item(plan, "look");
    expect(look.role_floor).toEqual({ ok: false, reasons: ["avoid_roles includes ui"] });
    expect(look.warnings.find((warning) => AVOIDED.test(warning))).toMatch(/structured avoid_roles/);
    expect(look.warnings.find((warning) => AVOIDED.test(warning))).toMatch(/Advisory only/);
    expect(has(look.warnings, OVERRIDE_BELOW)).toBe(false);
    expect(plan.launchable).toBe(true);
    // The Russian text keeps the code.
    const ru = buildPlanPreview({ config, locale: "ru", subtasks: [row("look", "ui", { mode: "readonly", override: { model: "deep-a" } })] });
    expect(item(ru, "look").warnings.find((warning) => AVOIDED.test(warning))).toMatch(/структурном avoid_roles/);
  });

  it("blocks an avoided model for a non-verdict role under enforce_role_floors, and only that role", () => {
    const config = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_roles: ["ui"] }) });
    config.defaults.enforce_role_floors = true;
    const blocked = buildPlanPreview({
      config, healthByHarness: readyHealth("claude"), subtasks: [row("look", "ui", { mode: "readonly", override: { model: "deep-a" } })],
    });
    expect(item(blocked, "look")).toMatchObject({
      launchable: false, blocked_reason: "CAPABILITY_MISMATCH", missing_capabilities: ["role_floor: avoid_roles includes ui"],
    });
    expect(item(blocked, "look").warnings.find((warning) => AVOIDED.test(warning))).toMatch(/Blocked by defaults\.enforce_role_floors/);
    const other = buildPlanPreview({
      config, healthByHarness: readyHealth("claude"), subtasks: [row("impl", "implementation", { mode: "readonly", override: { model: "deep-a" } })],
    });
    expect(other.launchable).toBe(true);
    // A non-verdict role with only prose avoid_for is still never blocked (existing behavior).
    const prose = configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_for: ["Architecture and complex system logic"] }) });
    prose.defaults.enforce_role_floors = true;
    expect(buildPlanPreview({ config: prose, subtasks: [row("arch", "architecture", { override: { model: "deep-a" } })] }).launchable).toBe(true);
  });

  it("never lets the pool pick a model whose card lists the role, and no preset pick is exempt", () => {
    const config = loadConfig();
    const picked = item(buildPlanPreview({ config, subtasks: [row("rev", "review")] }), "rev");
    expect(picked.selection_source).toBe("pool");
    config.models[picked.model].avoid_roles = ["review"];
    config.defaults.enforce_role_floors = true;
    // The legacy preset argument changes nothing: the avoided model is not offered again.
    const plan = buildPlanPreview({ config, preset: "balanced", subtasks: [row("rev", "review")] });
    const again = item(plan, "rev");
    expect(again.model).not.toBe(picked.model);
    expect(again.selection_source).toBe("pool");
    expect(plan.launchable).toBe(true);
    expect(again).not.toHaveProperty("role_floor");
    expect(has(again.warnings, AVOIDED)).toBe(false);
    // An explicit override of the same avoided model is still flagged and, with floors enforced, refused.
    const forced = item(buildPlanPreview({ config, subtasks: [row("rev", "review", { override: { model: picked.model } })] }), "rev");
    expect(forced).toMatchObject({ model: picked.model, selection_source: "override", blocked_reason: "CAPABILITY_MISMATCH" });
    expect(has(forced.warnings, AVOIDED)).toBe(true);
  });

  it("ranks an avoided model last in a catalog fallback and drops it from consultation replacements", () => {
    const config = configWithOnly({
      "deep-a": deepCard("claude-opus-5-5", "vendor-a", { avoid_roles: ["implementation"] }), "deep-b": deepCard("gpt-6.2-sol", "vendor-b"),
    });
    const plan = buildPlanPreview({ config, subtasks: [row("impl", "implementation", { mode: "write" })] });
    expect(item(plan, "impl").model).toBe("deep-b");
    // A replacement that lists the advisor role is never offered, even for a role without a quality floor.
    const consult = (avoid: string[] | undefined) => buildPlanPreview({
      config: configWithOnly({
        "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "deep-d": deepCard("gpt-6.2-sol", "vendor-d", avoid ? { avoid_roles: avoid } : {}),
      }),
      intent: "design_consult", host_vendor: "vendor-host",
      subtasks: [row("arch", "architecture", { override: { model: "deep-a" } }), row("second", "second_opinion", { override: { model: "deep-a" } })],
    });
    expect(item(consult(undefined), "arch").alternatives.map((alternative) => alternative.model)).toEqual(["deep-d"]);
    expect(item(consult(["architecture"]), "arch").alternatives).toEqual([]);
    expect(item(consult(["second_opinion"]), "second").alternatives).toEqual([]);
  });

  it("drops a below-floor or avoided runtime replacement only when asked to, and never for a role-less failure", () => {
    const config = configWithOnly({
      "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "weak-c": WEAK_CARD,
      "deep-b": deepCard("gpt-6.2-sol", "vendor-b", { avoid_roles: ["ui"] }),
    });
    const healthByHarness = readyHealth("claude", "codex");
    const ask = (role: string | undefined, dropBelowRoleFloor: boolean | undefined) => suggestRuntimeAlternatives({
      config, healthByHarness, failedHarness: "claude", failedModel: "deep-a", role, mode: "readonly", failureScope: "model",
      errorCode: "RATE_LIMITED", ...(dropBelowRoleFloor === undefined ? {} : { dropBelowRoleFloor }),
    }).map((alternative) => alternative.model);
    expect(ask("security", false)).toContain("weak-c");
    expect(ask("security", undefined)).toContain("weak-c");
    expect(ask("security", true)).not.toContain("weak-c");
    expect(ask("security", true)).toContain("deep-b");
    // Structured avoid_roles applies to any role, including one without a floor.
    expect(ask("ui", false)).toContain("deep-b");
    expect(ask("ui", true)).not.toContain("deep-b");
    expect(ask("ui", true)).toContain("weak-c");
    // No role named: nothing is dropped.
    expect(ask(undefined, true)).toContain("weak-c");
  });
});

describe("model-only override effort", () => {
  const withLowOnly = (): ConfigSnapshot => {
    const config = loadConfig();
    config.models["low-only"] = { ...structuredClone(config.models["claude-opus-5-5"]), cli_model: "low-only", efforts: ["low"], default_effort: "low" };
    return config;
  };
  const plan = (task_type: string, override: PlanSubtaskInput["override"], config = loadConfig()) =>
    item(buildPlanPreview({ config, subtasks: [row("x", task_type, { mode: "readonly", override })] }), "x");
  const inherited = (entry: PlanPreviewItem) => entry.warnings.find((warning) => warning.startsWith("inherited_effort — "));

  // With no preset role there is no effort to inherit from: a model-only override runs at the effort the pool would give that
  // model for the role (its default, lifted to the role's effort floor, then kept under defaults.max_effort).
  it("lifts a low model default to the role's medium effort floor on a model-only review override, without a hint", () => {
    const luna = plan("review", { model: "gpt-6-luna" });
    expect(loadConfig().models["gpt-6-luna"]).toMatchObject({ default_effort: "low" });
    expect(luna).toMatchObject({ model: "gpt-6-luna", effort: "medium", selection_source: "override" });
    expect(inherited(luna)).toBeUndefined();
  });

  it("lets an explicit override.effort win and keeps a higher model default without any inherited_effort hint", () => {
    expect(plan("review", { model: "gpt-6-luna", effort: "low" }).effort).toBe("low");
    expect(plan("review", { model: "gpt-6-luna", effort: "medium" }).effort).toBe("medium");
    const astra = plan("review", { model: "gpt-6.2-astra" });
    expect(astra.effort).toBe("xhigh");
    expect(inherited(astra)).toBeUndefined();
  });

  it("runs a model whose only supported effort is low at low, and a verdict role reports the floor breach instead", () => {
    const downgraded = plan("implementation", { model: "low-only" }, withLowOnly());
    expect(downgraded.effort).toBe("low");
    expect(inherited(downgraded)).toBeUndefined();
    // The breach on a verdict role is reported by override_below_role_floor.
    const review = plan("review", { model: "low-only" }, withLowOnly());
    expect(review.effort).toBe("low");
    expect(has(review.warnings, OVERRIDE_BELOW)).toBe(true);
    expect(inherited(review)).toBeUndefined();
    expect(review.role_floor?.reasons).toContain("effort low below medium");
  });

  it("keeps the model's own default for a role without an effort floor, an opaque default included", () => {
    expect(plan("implementation", { model: "gpt-6.2-sol" })).toMatchObject({ effort: "medium" });
    expect(inherited(plan("implementation", { model: "gpt-6.2-sol" }))).toBeUndefined();
    // An opaque default ("default") is never ranked, so the model keeps its own.
    expect(plan("implementation", { model: "gemini-cli-4-argon" })).toMatchObject({ effort: "default" });
  });
});

describe("design consultation scarcity", () => {
  const advisors = (config: ConfigSnapshot, overrides: [string, string], health?: Record<string, HarnessHealth>) => buildPlanPreview({
    config, intent: "design_consult", host_vendor: "vendor-host", ...(health ? { healthByHarness: health } : {}),
    subtasks: [
      row("arch", "architecture", { override: { model: overrides[0] } }),
      row("second", "second_opinion", { override: { model: overrides[1] } }),
    ],
  });
  const SCARCE = /no ready, floor-compliant model of another independent vendor is available/;
  const SWITCH_ADVICE = /add a second vendor|use another vendor for an independent perspective|route one of them/;
  const base = { "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "weak-c": WEAK_CARD };

  it("explains a full collapse with no ready compliant replacement, without a switch command or alternatives", () => {
    const plan = advisors(configWithOnly(base), ["deep-a", "deep-a"]);
    for (const id of ["arch", "second"]) {
      const advisor = item(plan, id);
      expect(advisor.warnings.find((warning) => SCARCE.test(warning)), id).toContain("all advisors resolve to one vendor (vendor-a)");
      expect(has(advisor.warnings, SWITCH_ADVICE), id).toBe(false);
      expect(advisor.alternatives, id).toEqual([]);
    }
    const localized = buildPlanPreview({
      config: configWithOnly(base), intent: "design_consult", host_vendor: "vendor-host", locale: "ru",
      subtasks: [row("arch", "architecture", { override: { model: "deep-a" } }), row("second", "second_opinion", { override: { model: "deep-a" } })],
    });
    expect(has(item(localized, "arch").warnings, /переключаться не на что/)).toBe(true);
  });

  it("keeps the actionable warning and the replacement when a ready deep third vendor exists", () => {
    const plan = advisors(configWithOnly({ ...base, "deep-d": deepCard("gpt-6.2-sol", "vendor-d") }), ["deep-a", "deep-a"]);
    for (const id of ["arch", "second"]) {
      expect(has(item(plan, id).warnings, /all advisors resolve to one vendor \(vendor-a\); add a second vendor/), id).toBe(true);
      expect(has(item(plan, id).warnings, SCARCE), id).toBe(false);
      expect(item(plan, id).alternatives.map((alternative) => alternative.model), id).toEqual(["deep-d"]);
    }
  });

  it("explains a host-vendor overlap with no ready compliant replacement, and keeps the switch advice when one exists", () => {
    const hostCards = { "deep-host": deepCard("gpt-6.2-sol", "vendor-host"), ...base };
    const scarce = advisors(configWithOnly(hostCards), ["deep-host", "deep-a"]);
    expect(item(scarce, "arch").warnings.find((warning) => SCARCE.test(warning))).toContain("same vendor (vendor-host) as the host agent");
    expect(has(item(scarce, "arch").warnings, SWITCH_ADVICE)).toBe(false);
    expect(item(scarce, "arch").alternatives).toEqual([]);
    // The independent advisor is not on the host's vendor, so it gets no consultation warning at all.
    expect(has(item(scarce, "second").warnings, /design consultation/)).toBe(false);

    const rescued = advisors(configWithOnly({ ...hostCards, "deep-d": deepCard("claude-opus-5-5", "vendor-d") }), ["deep-host", "deep-a"]);
    expect(has(item(rescued, "arch").warnings, /use another vendor for an independent perspective/)).toBe(true);
    expect(has(item(rescued, "arch").warnings, SCARCE)).toBe(false);
    expect(item(rescued, "arch").alternatives.map((alternative) => alternative.model)).toEqual(["deep-d"]);
  });

  it("never offers an unprobed deep model as a ready replacement", () => {
    const cards = { "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "deep-d": deepCard("gpt-6.2-sol", "vendor-d") };
    // deep-d runs on the codex harness, which has no probe entry: unknown readiness is not ready.
    const unprobed = advisors(configWithOnly(cards), ["deep-a", "deep-a"], readyHealth("claude"));
    for (const id of ["arch", "second"]) {
      expect(has(item(unprobed, id).warnings, SCARCE), id).toBe(true);
      expect(item(unprobed, id).alternatives, id).toEqual([]);
    }
    const probed = advisors(configWithOnly(cards), ["deep-a", "deep-a"], readyHealth("claude", "codex"));
    expect(item(probed, "arch").alternatives.map((alternative) => alternative.model)).toEqual(["deep-d"]);
    expect(has(item(probed, "arch").warnings, SCARCE)).toBe(false);
    // An installed but logged-out harness is not ready either.
    const loggedOut = readyHealth("claude", "codex");
    loggedOut.codex = { ...loggedOut.codex, auth_status: "unauthenticated" };
    expect(item(advisors(configWithOnly(cards), ["deep-a", "deep-a"], loggedOut), "arch").alternatives).toEqual([]);
  });

  it("counts only known non-host vendors as independent coverage", () => {
    // Host-vendor advisor plus two on vendor-a: the independent coverage is one vendor, so it is a full collapse, not a partial one.
    const plan = buildPlanPreview({
      config: configWithOnly({ "deep-host": deepCard("gpt-6.2-sol", "vendor-host"), ...base }), intent: "design_consult", host_vendor: "vendor-host",
      subtasks: [
        row("arch", "architecture", { override: { model: "deep-host" } }),
        row("cause", "root_cause", { override: { model: "deep-a" } }),
        row("second", "second_opinion", { override: { model: "deep-a" } }),
      ],
    });
    for (const id of ["cause", "second"]) {
      expect(has(item(plan, id).warnings, /several advisors resolve to one vendor/), id).toBe(false);
      expect(has(item(plan, id).warnings, SCARCE), id).toBe(true);
    }
    expect(item(plan, "arch").warnings.find((warning) => SCARCE.test(warning))).toContain("host agent");
    // Control: two independent vendors plus a host advisor is still a partial duplication when the pair shares a vendor.
    const partial = buildPlanPreview({
      config: configWithOnly({ "deep-host": deepCard("gpt-6.2-sol", "vendor-host"), ...base, "deep-b": deepCard("gpt-6.2-sol", "vendor-b") }),
      intent: "design_consult", host_vendor: "vendor-host",
      subtasks: [
        row("arch", "architecture", { override: { model: "deep-a" } }),
        row("cause", "root_cause", { override: { model: "deep-a" } }),
        row("second", "second_opinion", { override: { model: "deep-b" } }),
      ],
    });
    expect(has(item(partial, "arch").warnings, /several advisors resolve to one vendor \(vendor-a\)|stronger route is kept on purpose/)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Wave 1a: unified route admission, opaque-effort floors, operator routing policy, model-pool schema
// ---------------------------------------------------------------------------

const OPERATOR_POLICY = /^operator_policy — /;
const EFFORT_AVOIDED = /^effort_avoided — /;

/** A snapshot whose `[defaults]` carry the given routing policy. */
function withPolicy(config: ConfigSnapshot, policy: Partial<ConfigSnapshot["defaults"]>): ConfigSnapshot {
  Object.assign(config.defaults, policy);
  return config;
}

/** Loads the built-in catalog with a user file holding `toml`; the temporary directory is removed afterwards. */
function loadWithUserFile(toml: string, now: Date = FRESH_DATE): ConfigSnapshot {
  const directory = mkdtempSync(join(tmpdir(), "orch-model-pool-"));
  try {
    const userPath = join(directory, "models.toml");
    writeFileSync(userPath, toml);
    return new ConfigManager({ defaultPath: CATALOG_PATH, userPath, now: () => now }).load();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("opaque efforts and the role floor in the preview", () => {
  // grok-build-4.7: a deep-tier built-in card whose only effort is the CLI's opaque "default".
  const grok = (changes: Partial<CardChanges> = {}) => configWithOnly({
    "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "opaque-g": deepCard("grok-build-4.7", "vendor-g", changes),
  });
  const override = (config: ConfigSnapshot, role = "review") =>
    buildPlanPreview({ config, healthByHarness: readyHealth("claude", "grok"), subtasks: [row("x", role, { mode: "readonly", override: { model: "opaque-g" } })] });

  it("blocks a verdict override at an unranked effort by default, and only warns when floors are switched off", () => {
    const blocked = override(grok());
    expect(item(blocked, "x")).toMatchObject({
      model: "opaque-g", effort: "default", launchable: false, blocked_reason: "CAPABILITY_MISMATCH",
      missing_capabilities: ["role_floor: effort default is unverified for medium floor"],
      role_floor: { ok: false, reasons: ["effort default is unverified for medium floor"] },
    });
    expect(blocked).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
    const warned = override(advisory(grok()));
    expect(warned.launchable).toBe(true);
    expect(item(warned, "x").role_floor).toEqual({ ok: false, reasons: ["effort default is unverified for medium floor"] });
    expect(has(item(warned, "x").warnings, OVERRIDE_BELOW)).toBe(true);
    // Negative control: a role without an effort floor takes the same route untouched.
    const unfloored = override(grok(), "architecture");
    expect(unfloored.launchable).toBe(true);
    expect(item(unfloored, "x")).not.toHaveProperty("role_floor");
  });

  it("admits the same override once the card maps the effort to medium or higher", () => {
    for (const rank of ["medium", "high", "max"] as const) {
      const plan = override(grok({ effort_profile: { default: { rank } } }));
      expect(plan.launchable, rank).toBe(true);
      expect(item(plan, "x"), rank).not.toHaveProperty("role_floor");
    }
    const low = override(grok({ effort_profile: { default: { rank: "low" } } }));
    expect(item(low, "x")).toMatchObject({ launchable: false, missing_capabilities: ["role_floor: effort default below medium"] });
  });

  it("never picks an unranked-effort model for a verdict role while a verified one is available", () => {
    const plan = buildPlanPreview({ config: grok(), subtasks: [row("sec", "security")] });
    expect(item(plan, "sec")).toMatchObject({ model: "deep-a", selection_source: "pool" });
    expect(plan.launchable).toBe(true);
    expect(item(plan, "sec").alternatives.find((alternative) => alternative.model === "opaque-g")).toMatchObject({ below_role_floor: true });
    // A pool pick on a model that supports both an opaque and a ranked effort runs at the weakest ranked one that meets
    // the floor (its own opaque default cannot be shown to meet it, so that default is what gets raised).
    const mixed = configWithOnly({
      "mixed-m": deepCard("claude-opus-5-5", "vendor-m", { efforts: ["default", "low", "medium", "xhigh"], default_effort: "default" }),
    });
    const fallback = buildPlanPreview({ config: mixed, subtasks: [row("sec", "security")] });
    expect(item(fallback, "sec")).toMatchObject({ model: "mixed-m", effort: "medium", selection_source: "pool" });
    expect(fallback.launchable).toBe(true);
  });

  it("leaves the built-in opaque-effort cards unranked and the pool routes no canonical role to an unranked effort", () => {
    const config = loadConfig();
    const opaque = Object.entries(config.models).filter(([, model]) => model.efforts.some((effort) => effortRank(effort, model) === undefined));
    expect(opaque.length).toBeGreaterThan(0);
    for (const [id, model] of opaque) expect(model.effort_profile, id).toBeUndefined();
    const plan = buildPlanPreview({ config, subtasks: Object.keys(ROLES).map((role) => row(role, role)) });
    expect(plan.items).toHaveLength(Object.keys(ROLES).length);
    for (const routed of plan.items) {
      expect(routed.selection_source, routed.task_type).toBe("pool");
      expect(effortRank(routed.effort, config.models[routed.model]), `${routed.task_type}: ${routed.model} at ${routed.effort}`).toBeDefined();
    }
  });
});

describe("admitRoute", () => {
  const config = () => loadConfig();
  const candidate = (snapshot: ConfigSnapshot, modelId: string) => {
    const model = snapshot.models[modelId];
    return { modelId, model, harness: snapshot.harnesses[model.harness] };
  };

  it("exempts only an unchanged preset pick from the role floor", () => {
    const snapshot = config();
    const weak = candidate(snapshot, "claude-sonnet-5-5");
    for (const selectionSource of ["override", "route", "pool", "catalog_match", "fallback", "reroute", undefined] as const) {
      const admission = admitRoute({ config: snapshot, role: "security", candidate: weak, effort: "high", ...(selectionSource ? { selectionSource } : {}) });
      expect(admission, String(selectionSource)).toMatchObject({
        ok: false, role: "security", floorBlocked: true, missingCapabilities: ["role_floor: tier standard below deep"],
        reasons: ["tier standard below deep"], floor: { ok: false, tierBelow: true },
      });
    }
    const preset = admitRoute({ config: snapshot, role: "security", candidate: weak, effort: "high", selectionSource: "preset" });
    expect(preset).toMatchObject({ ok: true, floorBlocked: false, missingCapabilities: [] });
    expect(preset).not.toHaveProperty("floor");
  });

  it("judges an alias as its canonical role, reports without blocking when floors are off, and skips a role-less route", () => {
    const snapshot = config();
    const weak = candidate(snapshot, "claude-sonnet-5-5");
    expect(admitRoute({ config: snapshot, role: "code_review", candidate: weak, effort: "high" })).toMatchObject({ ok: false, role: "review" });
    const off = admitRoute({ config: advisory(config()), role: "security", candidate: weak, effort: "high" });
    expect(off).toMatchObject({ ok: true, floorBlocked: false, missingCapabilities: [], floor: { ok: false, tierBelow: true } });
    const roleless = admitRoute({ config: snapshot, candidate: weak, effort: "low" });
    expect(roleless).toMatchObject({ ok: true, floorBlocked: false });
    expect(roleless).not.toHaveProperty("floor");
    expect(roleless).not.toHaveProperty("role");
    // An advisory role with a prose avoid_for match is reported, never blocked.
    snapshot.models["claude-opus-5-5"].avoid_for = ["Architecture and complex system logic"];
    expect(admitRoute({ config: snapshot, role: "architecture", candidate: candidate(snapshot, "claude-opus-5-5"), effort: "high" }))
      .toMatchObject({ ok: true, floorBlocked: false, floor: { ok: false } });
    // A structured avoid_roles hit blocks any role.
    snapshot.models["claude-opus-5-5"].avoid_roles = ["ui"];
    expect(admitRoute({ config: snapshot, role: "ui", candidate: candidate(snapshot, "claude-opus-5-5"), effort: "high" }))
      .toMatchObject({ ok: false, floorBlocked: true, missingCapabilities: ["role_floor: avoid_roles includes ui"] });
  });

  it("applies the operator policy to every source, preset picks included, and lists policy tags before floor reasons", () => {
    const snapshot = withPolicy(config(), { max_cost_tier: "low", allowed_vendors: ["openai"] });
    const weak = candidate(snapshot, "claude-sonnet-5-5");
    const preset = admitRoute({ config: snapshot, role: "security", candidate: weak, effort: "high", selectionSource: "preset" });
    expect(preset).toMatchObject({ ok: false, floorBlocked: false, missingCapabilities: ["policy:allowed_vendors", "policy:max_cost_tier"] });
    const overridden = admitRoute({ config: snapshot, role: "security", candidate: weak, effort: "high", selectionSource: "override" });
    expect(overridden.missingCapabilities).toEqual(["policy:allowed_vendors", "policy:max_cost_tier", "role_floor: tier standard below deep"]);
    expect(overridden.reasons).toEqual([
      "allowed_vendors: vendor anthropic is not in defaults.allowed_vendors", "max_cost_tier: cost tier medium above the ceiling low",
      "tier standard below deep",
    ]);
    // Negative control: without the policy keys the preset pick is admitted.
    expect(admitRoute({ config: config(), role: "security", candidate: weak, effort: "high", selectionSource: "preset" }).ok).toBe(true);
  });
});

describe("evaluateOperatorPolicy", () => {
  const route = (snapshot: ConfigSnapshot, modelId: string) => {
    const model = snapshot.models[modelId];
    return { modelId, model, harness: snapshot.harnesses[model.harness] };
  };
  const tags = (snapshot: ConfigSnapshot, modelId: string, effort: string) =>
    evaluateOperatorPolicy(snapshot, route(snapshot, modelId), effort).violations.map((violation) => violation.policy);

  it("allows everything when no policy key is set", () => {
    const snapshot = loadConfig();
    for (const modelId of Object.keys(snapshot.models)) {
      expect(evaluateOperatorPolicy(snapshot, route(snapshot, modelId), snapshot.models[modelId].default_effort), modelId)
        .toEqual({ ok: true, violations: [], effortAvoided: false });
    }
  });

  it("matches allowed_models by canonical id or alias, and denies all for an empty list", () => {
    const byAlias = withPolicy(loadConfig(), { allowed_models: ["gpt-sol", " claude-opus-5-5 "] });
    expect(tags(byAlias, "gpt-6.2-sol", "high")).toEqual([]);
    expect(tags(byAlias, "claude-opus-5-5", "high")).toEqual([]);
    expect(tags(byAlias, "gpt-6.2-astra", "high")).toEqual(["allowed_models"]);
    // An entry that names no model allows nothing; it never matches by accident.
    expect(tags(withPolicy(loadConfig(), { allowed_models: ["no-such-model"] }), "gpt-6.2-sol", "high")).toEqual(["allowed_models"]);
    const none = withPolicy(loadConfig(), { allowed_models: [] });
    for (const modelId of Object.keys(none.models)) expect(tags(none, modelId, none.models[modelId].default_effort), modelId).toContain("allowed_models");
  });

  it("matches allowed_vendors case-insensitively, fails closed on an unknown vendor, and denies all for an empty list", () => {
    const openai = withPolicy(loadConfig(), { allowed_vendors: [" OpenAI "] });
    expect(tags(openai, "gpt-6.2-sol", "high")).toEqual([]);
    expect(tags(openai, "claude-opus-5-5", "high")).toEqual(["allowed_vendors"]);
    // cursor-auto declares vendor_family "unknown": even an allowlist that names "unknown" does not admit it.
    const unknown = withPolicy(loadConfig(), { allowed_vendors: ["unknown"] });
    expect(unknown.models["cursor-auto"].vendor_family).toBe("unknown");
    expect(evaluateOperatorPolicy(unknown, route(unknown, "cursor-auto"), "default").violations).toEqual([
      { policy: "allowed_vendors", reason: "the model's vendor is unknown, so it cannot be confirmed as allowed" },
    ]);
    const none = withPolicy(loadConfig(), { allowed_vendors: [] });
    for (const modelId of Object.keys(none.models)) expect(tags(none, modelId, none.models[modelId].default_effort), modelId).toContain("allowed_vendors");
  });

  it("holds the cost ceiling at every tier boundary", () => {
    const tiers = ["low", "medium", "high", "premium"] as const;
    const snapshot = loadConfig();
    for (const ceiling of tiers) {
      withPolicy(snapshot, { max_cost_tier: ceiling });
      for (const costTier of tiers) {
        snapshot.models["claude-opus-5-5"].cost_tier = costTier;
        const above = tiers.indexOf(costTier) > tiers.indexOf(ceiling);
        expect(tags(snapshot, "claude-opus-5-5", "high"), `${costTier} under ${ceiling}`).toEqual(above ? ["max_cost_tier"] : []);
      }
    }
  });

  it("holds the effort ceiling, treats off and none alike, and fails closed on an unranked effort", () => {
    const snapshot = withPolicy(loadConfig(), { max_effort: "medium" });
    expect(tags(snapshot, "claude-opus-5-5", "medium")).toEqual([]);
    expect(tags(snapshot, "claude-opus-5-5", "low")).toEqual([]);
    expect(tags(snapshot, "claude-opus-5-5", "high")).toEqual(["max_effort"]);
    const none = withPolicy(loadConfig(), { max_effort: "none" });
    expect(tags(none, "claude-opus-5-5", "off")).toEqual([]);
    expect(tags(none, "claude-opus-5-5", "minimal")).toEqual(["max_effort"]);
    // "default" has no rank: it is refused even under the highest ceiling, until the card maps it.
    const max = withPolicy(loadConfig(), { max_effort: "max" });
    expect(evaluateOperatorPolicy(max, route(max, "grok-build-4.7"), "default").violations).toEqual([
      { policy: "max_effort", reason: "effort default has no known rank, so it cannot be verified against the ceiling max" },
    ]);
    max.models["grok-build-4.7"].effort_profile = { default: { rank: "high" } };
    expect(tags(max, "grok-build-4.7", "default")).toEqual([]);
    expect(tags(withPolicy(max, { max_effort: "medium" }), "grok-build-4.7", "default")).toEqual(["max_effort"]);
  });

  it("flags an avoided effort as advisory without refusing the route", () => {
    const snapshot = loadConfig();
    snapshot.models["claude-opus-5-5"].effort_profile = { max: { avoid: true }, xhigh: { avoid: false } };
    expect(evaluateOperatorPolicy(snapshot, route(snapshot, "claude-opus-5-5"), "max")).toEqual({ ok: true, violations: [], effortAvoided: true });
    expect(evaluateOperatorPolicy(snapshot, route(snapshot, "claude-opus-5-5"), "xhigh").effortAvoided).toBe(false);
    expect(evaluateOperatorPolicy(snapshot, route(snapshot, "claude-opus-5-5"), "high").effortAvoided).toBe(false);
  });

  it("picks suggested efforts that meet the floor, respect the ceiling and skip avoided efforts", () => {
    const model = { efforts: ["low", "medium", "high", "xhigh"], default_effort: "low" };
    expect(floorAdequateEffort("security", model, "low")).toBe("medium");
    expect(floorAdequateEffort("security", { ...model, effort_profile: { medium: { avoid: true } } }, "low")).toBe("high");
    expect(floorAdequateEffort("implementation", model, "low")).toBe("low");
    // Nothing supported meets the floor: the effort is kept and the floor check reports it.
    expect(floorAdequateEffort("security", { efforts: ["default"] }, "default")).toBe("default");
    expect(floorAdequateEffort("security", { efforts: ["default", "turbo"], effort_profile: { turbo: { rank: "high" as const } } }, "default")).toBe("turbo");

    const capped = { defaults: { ...loadConfig().defaults, max_effort: "medium" as const } };
    const open = { defaults: loadConfig().defaults };
    expect(policyCappedEffort(open, model, "xhigh")).toBe("xhigh");
    expect(policyCappedEffort(capped, model, "xhigh")).toBe("medium");
    expect(policyCappedEffort(capped, model, "low")).toBe("low");
    expect(policyCappedEffort(capped, { ...model, effort_profile: { medium: { avoid: true } } }, "xhigh")).toBe("low");
    // Nothing supported is within the ceiling: the effort is kept, so the policy check refuses the route.
    expect(policyCappedEffort(capped, { efforts: ["high", "xhigh"] }, "xhigh")).toBe("xhigh");
    expect(policyCappedEffort(capped, { efforts: ["default"] }, "default")).toBe("default");

    expect(suggestedRouteEffort(open, "security", model)).toBe("medium");
    expect(suggestedRouteEffort(capped, "implementation", { ...model, default_effort: "xhigh" })).toBe("medium");
    // A ceiling below the floor wins: the effort is capped and the floor check then refuses the verdict role.
    expect(suggestedRouteEffort({ defaults: { ...open.defaults, max_effort: "low" as const } }, "security", model)).toBe("low");
  });
});

describe("operator routing policy in the preview", () => {
  const health = readyHealth("claude", "codex", "grok", "cursor");
  const preview = (config: ConfigSnapshot, override: PlanSubtaskInput["override"], role = "implementation") =>
    buildPlanPreview({ config, healthByHarness: health, subtasks: [row("x", role, { mode: "readonly", ...(override ? { override } : {}) })] });

  it.each([
    // [policy key, policy, refused override, allowed override]
    ["allowed_models", { allowed_models: ["gpt-sol"] }, { model: "claude-opus-5-5" }, { model: "gpt-6.2-sol" }],
    ["allowed_vendors", { allowed_vendors: ["OPENAI"] }, { model: "claude-opus-5-5" }, { model: "gpt-6.2-sol" }],
    ["max_cost_tier", { max_cost_tier: "medium" as const }, { model: "claude-opus-5-5" }, { model: "gpt-6.2-sol" }],
    ["max_effort", { max_effort: "medium" as const }, { model: "claude-opus-5-5", effort: "high" }, { model: "claude-opus-5-5", effort: "medium" }],
  ])("blocks an override outside defaults.%s with CAPABILITY_MISMATCH and keeps delegation available", (policy, defaults, refused, allowed) => {
    const blocked = preview(withPolicy(loadConfig(), defaults), refused);
    const x = item(blocked, "x");
    // The explicit choice is never silently re-routed: it is kept and refused.
    expect(x).toMatchObject({
      model: refused.model, selection_source: "override", launchable: false, blocked_reason: "CAPABILITY_MISMATCH",
      missing_capabilities: [`policy:${policy}`],
    });
    expect(x.warnings.find((warning) => OPERATOR_POLICY.test(warning))).toContain(`${policy}: `);
    expect(blocked).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
    // Negative controls: an override inside the policy launches, and so does the refused one without the policy.
    const passing = preview(withPolicy(loadConfig(), defaults), allowed);
    expect(passing.launchable).toBe(true);
    expect(item(passing, "x")).not.toHaveProperty("blocked_reason");
    expect(has(item(passing, "x").warnings, OPERATOR_POLICY)).toBe(false);
    expect(preview(loadConfig(), refused).launchable).toBe(true);
  });

  it("never offers an alternative outside the policy", () => {
    const config = withPolicy(loadConfig(), { allowed_vendors: ["openai"], max_cost_tier: "medium" });
    const alternatives = item(preview(config, { model: "claude-opus-5-5" }), "x").alternatives;
    expect(alternatives.length).toBeGreaterThan(0);
    for (const alternative of alternatives) {
      const model = config.models[alternative.model];
      expect(admitRoute({ config, candidate: { modelId: alternative.model, model, harness: config.harnesses[model.harness] }, effort: alternative.effort }).ok,
        alternative.model).toBe(true);
    }
    // Negative control: without the policy the same row is offered a model the policy would refuse.
    const open = loadConfig();
    const offered = item(preview(open, { model: "gpt-6.2-sol" }), "x").alternatives.map((alternative) => alternative.model);
    expect(offered.some((id) => !evaluateOperatorPolicy(config, { modelId: id, model: config.models[id], harness: config.harnesses[config.models[id].harness] },
      config.models[id].default_effort).ok)).toBe(true);
  });

  it("routes the pool only inside the policy, and refuses an explicit route outside it: no pick is exempt", () => {
    const open = preview(loadConfig(), undefined, "review");
    expect(item(open, "x")).toMatchObject({ model: "gpt-6.2-sol", selection_source: "pool" });
    expect(open.launchable).toBe(true);
    // The pool simply never offers an OpenAI model to an anthropic-only operator.
    const confined = preview(withPolicy(loadConfig(), { allowed_vendors: ["anthropic"] }), undefined, "review");
    expect(confined.launchable).toBe(true);
    expect(inferVendorFamily(loadConfig().models[item(confined, "x").model], loadConfig().harnesses[item(confined, "x").harness].driver)).toBe("anthropic");
    // An explicit route to the same model (the old preset pick) is refused plan-locally by the same gate.
    const blocked = preview(withPolicy(loadConfig(), { allowed_vendors: ["anthropic"] }), { model: "gpt-6.2-sol" }, "review");
    expect(item(blocked, "x")).toMatchObject({
      model: "gpt-6.2-sol", selection_source: "override", launchable: false, missing_capabilities: ["policy:allowed_vendors"],
    });
    expect(blocked).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    const routed = buildPlanPreview({
      config: withPolicy(loadConfig(), { allowed_vendors: ["anthropic"] }), routes: { review: { model: "gpt-6.2-sol" } },
      subtasks: [row("x", "review", { mode: "readonly" })],
    });
    expect(item(routed, "x")).toMatchObject({ selection_source: "route", launchable: false, missing_capabilities: ["policy:allowed_vendors"] });
  });

  it("routes the pool only to candidates inside the policy", () => {
    const cards = () => configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "deep-b": deepCard("gpt-6.2-sol", "vendor-b") });
    for (const [vendor, expected] of [["VENDOR-A", "deep-a"], ["vendor-b", "deep-b"]] as const) {
      const plan = buildPlanPreview({ config: withPolicy(cards(), { allowed_vendors: [vendor] }), subtasks: [row("sec", "security")] });
      expect(item(plan, "sec"), vendor).toMatchObject({ model: expected, selection_source: "pool" });
      expect(plan.launchable, vendor).toBe(true);
      expect(item(plan, "sec").alternatives, vendor).toEqual([]);
    }
    // deep-a copies a high-cost card, deep-b a medium-cost one.
    expect(item(buildPlanPreview({ config: withPolicy(cards(), { max_cost_tier: "medium" }), subtasks: [row("sec", "security")] }), "sec").model).toBe("deep-b");
    expect(item(buildPlanPreview({ config: withPolicy(cards(), { allowed_models: ["deep-a"] }), subtasks: [row("sec", "security")] }), "sec").model).toBe("deep-a");
  });

  it("routes the row anyway and refuses it plan-locally when the policy leaves no candidate", () => {
    const cards = () => configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a") });
    for (const [policy, defaults] of [["allowed_models", { allowed_models: [] }], ["allowed_vendors", { allowed_vendors: [] }]] as const) {
      const plan = buildPlanPreview({
        config: withPolicy(cards(), defaults), healthByHarness: readyHealth("claude"), subtasks: [row("sec", "security")],
      });
      expect(item(plan, "sec"), policy).toMatchObject({
        model: "deep-a", selection_source: "pool", launchable: false, blocked_reason: "CAPABILITY_MISMATCH",
        missing_capabilities: [`policy:${policy}`],
      });
      // Not an outage: the harness is ready, the operator's own allowlist is what refuses the route.
      expect(plan, policy).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
    }
  });

  it("caps a pool pick's effort at the ceiling, and refuses the verdict role when the ceiling is below its floor", () => {
    const cards = () => configWithOnly({ "deep-a": deepCard("claude-opus-5-5", "vendor-a") });
    // The pool runs the card at its default effort; a ceiling keeps it only while it allows.
    expect(item(buildPlanPreview({ config: cards(), subtasks: [row("sec", "security")] }), "sec").effort).toBe("high");
    const capped = buildPlanPreview({ config: withPolicy(cards(), { max_effort: "medium" }), subtasks: [row("sec", "security")] });
    expect(item(capped, "sec")).toMatchObject({ effort: "medium", selection_source: "pool" });
    expect(capped.launchable).toBe(true);
    const tooLow = buildPlanPreview({ config: withPolicy(cards(), { max_effort: "low" }), subtasks: [row("sec", "security")] });
    expect(item(tooLow, "sec")).toMatchObject({ effort: "low", launchable: false, missing_capabilities: ["role_floor: effort low below medium"] });
  });

  it("refuses an unranked effort under any effort ceiling until the card maps it", () => {
    const blocked = preview(withPolicy(loadConfig(), { max_effort: "max" }), { model: "grok-build-4.7" });
    expect(item(blocked, "x")).toMatchObject({ effort: "default", launchable: false, missing_capabilities: ["policy:max_effort"] });
    expect(item(blocked, "x").warnings.find((warning) => OPERATOR_POLICY.test(warning))).toContain("has no known rank");
    const mapped = withPolicy(loadConfig(), { max_effort: "max" });
    mapped.models["grok-build-4.7"].effort_profile = { default: { rank: "medium" } };
    expect(preview(mapped, { model: "grok-build-4.7" }).launchable).toBe(true);
  });

  it("warns about an explicitly chosen avoided effort without blocking, in both locales", () => {
    const config = loadConfig();
    config.models["claude-opus-5-5"].effort_profile = { max: { avoid: true } };
    const plan = preview(config, { model: "claude-opus-5-5", effort: "max" });
    expect(plan.launchable).toBe(true);
    expect(item(plan, "x").warnings.find((warning) => EFFORT_AVOIDED.test(warning))).toMatch(/claude\/claude-opus-5-5 marks effort max.*Advisory only/);
    expect(has(item(preview(config, { model: "claude-opus-5-5", effort: "high" }), "x").warnings, EFFORT_AVOIDED)).toBe(false);
    const ru = buildPlanPreview({
      config: withPolicy(config, { max_cost_tier: "low" }), locale: "ru",
      subtasks: [row("x", "implementation", { mode: "readonly", override: { model: "claude-opus-5-5", effort: "max" } })],
    });
    expect(item(ru, "x").warnings.find((warning) => EFFORT_AVOIDED.test(warning))).toMatch(/нежелательное/);
    expect(item(ru, "x").warnings.find((warning) => OPERATOR_POLICY.test(warning))).toMatch(/политику маршрутизации оператора/);
  });

  it("drops runtime replacements outside the policy", () => {
    const cards = () => configWithOnly({
      "deep-a": deepCard("claude-opus-5-5", "vendor-a"), "deep-b": deepCard("gpt-6.2-sol", "vendor-b"), "deep-c": deepCard("gpt-6.2-astra", "vendor-c"),
    });
    const ask = (config: ConfigSnapshot) => suggestRuntimeAlternatives({
      config, healthByHarness: readyHealth("claude", "codex"), failedHarness: "claude", failedModel: "deep-a", role: "security", mode: "readonly",
      failureScope: "model", errorCode: "RATE_LIMITED",
    }).map((alternative) => alternative.model).sort();
    expect(ask(cards())).toEqual(["deep-b", "deep-c"]);
    expect(ask(withPolicy(cards(), { allowed_models: ["deep-c"] }))).toEqual(["deep-c"]);
    expect(ask(withPolicy(cards(), { allowed_vendors: ["vendor-b"] }))).toEqual(["deep-b"]);
    // deep-c copies a premium card.
    expect(ask(withPolicy(cards(), { max_cost_tier: "high" }))).toEqual(["deep-b"]);
    expect(ask(withPolicy(cards(), { allowed_models: [] }))).toEqual([]);
    // Under an effort ceiling a replacement is offered at an effort within it.
    const capped = suggestRuntimeAlternatives({
      config: withPolicy(cards(), { max_effort: "medium" }), healthByHarness: readyHealth("claude", "codex"), failedHarness: "claude",
      failedModel: "deep-a", role: "security", mode: "readonly", failureScope: "model", errorCode: "RATE_LIMITED",
    });
    expect(capped.map((alternative) => alternative.effort)).toEqual(["medium", "medium"]);
  });
});

describe("routing policy defaults", () => {
  it("defaults the reroute cap to 4 and leaves every ceiling and allowlist unset", () => {
    const defaults = DefaultsSchema.parse({});
    expect(defaults).toMatchObject({ enforce_role_floors: true, max_node_reroutes: 4 });
    for (const key of ["max_cost_tier", "max_effort", "allowed_models", "allowed_vendors"] as const) expect(defaults[key], key).toBeUndefined();
    expect(loadConfig().defaults).toMatchObject({ enforce_role_floors: true, max_node_reroutes: 4 });
  });

  it("accepts the documented values and rejects everything outside them", () => {
    const accepted: Array<Record<string, unknown>> = [
      { max_node_reroutes: 0 }, { max_node_reroutes: 20 }, { max_cost_tier: "low" }, { max_cost_tier: "premium" },
      ...EFFORT_LADDER.map((max_effort) => ({ max_effort })),
      { allowed_models: [] }, { allowed_models: ["gpt-sol", "claude-opus-5-5"] }, { allowed_vendors: [] }, { allowed_vendors: ["openai", "x".repeat(64)] },
      { enforce_role_floors: false },
    ];
    for (const value of accepted) expect(DefaultsSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
    const rejected: Array<[Record<string, unknown>, string]> = [
      [{ max_node_reroutes: -1 }, "max_node_reroutes"], [{ max_node_reroutes: 21 }, "max_node_reroutes"],
      [{ max_node_reroutes: 1.5 }, "max_node_reroutes"], [{ max_node_reroutes: "4" }, "max_node_reroutes"],
      [{ max_cost_tier: "ultra" }, "max_cost_tier"], [{ max_cost_tier: "" }, "max_cost_tier"],
      [{ max_effort: "default" }, "max_effort"], [{ max_effort: "HIGH" }, "max_effort"],
      [{ allowed_models: [""] }, "allowed_models"], [{ allowed_models: "gpt-sol" }, "allowed_models"], [{ allowed_models: [1] }, "allowed_models"],
      [{ allowed_vendors: [""] }, "allowed_vendors"], [{ allowed_vendors: ["x".repeat(65)] }, "allowed_vendors"],
      [{ enforce_role_floors: "yes" }, "enforce_role_floors"],
    ];
    for (const [value, field] of rejected) {
      const parsed = DefaultsSchema.safeParse(value);
      expect(parsed.success, JSON.stringify(value)).toBe(false);
      expect(parsed.error?.issues[0].path[0], JSON.stringify(value)).toBe(field);
    }
  });

  it("reads the policy from a user file and warns about an allowlist entry that names no model", () => {
    const snapshot = loadWithUserFile([
      "[defaults]", "max_node_reroutes = 2", 'max_cost_tier = "high"', 'max_effort = "xhigh"',
      'allowed_models = ["gpt-sol", "no-such-model"]', 'allowed_vendors = ["openai"]', "",
    ].join("\n"));
    expect(snapshot.defaults).toMatchObject({
      max_node_reroutes: 2, max_cost_tier: "high", max_effort: "xhigh", allowed_models: ["gpt-sol", "no-such-model"], allowed_vendors: ["openai"],
    });
    expect(snapshot.cold_start_fallback).toBe(false);
    const warnings = snapshot.config_warnings.filter((warning) => warning.includes("allowed_models"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"no-such-model"');
    // Negative control: a list of real ids and aliases is quiet.
    expect(routingPolicyWarnings({ ...snapshot.defaults, allowed_models: ["gpt-sol", "claude-opus-5-5"] }, snapshot.aliases, snapshot.models)).toEqual([]);
    expect(routingPolicyWarnings({ ...snapshot.defaults, allowed_models: undefined }, snapshot.aliases, snapshot.models)).toEqual([]);
  });
});

describe("model-pool card fields", () => {
  const base = () => cardFields("claude-opus-5-5");
  const POOL_FIELDS = {
    description: "Deep reasoning model for long, careful work.",
    role_fit: { review: 3, implementation: 2, ui: 1 },
    capabilities: ["code", "tool_use", "structured_output", "vision", "long_context", "web_search", "reasoning", "image_generation"],
    modalities: ["text", "image", "pdf", "audio", "video"],
    effort_profile: {
      low: { rank: "low", rel_cost: 0.4, rel_latency: 0.5 },
      max: { rel_cost: 3, rel_latency: 4.5, avoid: true, note: "Rarely worth the wait." },
    },
    benchmarks: [{
      name: "synthetic-suite", score: 71.5, unit: "percent", source: "synthetic test fixture", measured_at: "2026-11-01",
      harness: "claude", effort: "high",
    }],
    price: { input_usd_per_mtok: 5, output_usd_per_mtok: 25, cached_input_usd_per_mtok: 0, as_of: "2026-11-01", source: "synthetic test fixture" },
    speed_tier: "slow",
  };

  it("accepts every field together and each one on its own, and stays valid without any", () => {
    expect(ModelSchema.safeParse(base()).success).toBe(true);
    const full = ModelSchema.safeParse({ ...base(), ...POOL_FIELDS });
    expect(full.error?.issues).toBeUndefined();
    expect(full.data).toMatchObject(POOL_FIELDS);
    for (const [field, value] of Object.entries(POOL_FIELDS)) {
      expect(ModelSchema.safeParse({ ...base(), [field]: value }).success, field).toBe(true);
    }
    for (const speed_tier of ["fast", "medium", "slow"]) expect(ModelSchema.safeParse({ ...base(), speed_tier }).success, speed_tier).toBe(true);
    expect(ModelSchema.safeParse({ ...base(), description: "x".repeat(280) }).success).toBe(true);
    expect(ModelSchema.safeParse({ ...base(), benchmarks: Array.from({ length: 12 }, () => POOL_FIELDS.benchmarks[0]) }).success).toBe(true);
    expect(ModelSchema.safeParse({ ...base(), price: { output_usd_per_mtok: 1, as_of: "2026-11-01" } }).success).toBe(true);
  });

  const benchmark = POOL_FIELDS.benchmarks[0];
  it.each<[string, Record<string, unknown>, string]>([
    ["a description over 280 characters", { description: "x".repeat(281) }, "description"],
    ["a role_fit key that is not a role", { role_fit: { no_such_role: 2 } }, "role_fit.no_such_role"],
    ["a role_fit key that is an alias", { role_fit: { docs: 2 } }, "role_fit.docs"],
    ["a role_fit score of 0", { role_fit: { review: 0 } }, "role_fit.review"],
    ["a role_fit score of 4", { role_fit: { review: 4 } }, "role_fit.review"],
    ["a fractional role_fit score", { role_fit: { review: 2.5 } }, "role_fit.review"],
    ["an unknown capability", { capabilities: ["code", "telepathy"] }, "capabilities.1"],
    ["a repeated capability", { capabilities: ["code", "vision", "code"] }, "capabilities.2"],
    ["an unknown modality", { modalities: ["text", "smell"] }, "modalities.1"],
    ["a repeated modality", { modalities: ["text", "text"] }, "modalities.1"],
    ["an effort_profile key the model does not support", { effort_profile: { turbo: { rank: "high" } } }, "effort_profile.turbo"],
    ["an effort_profile rank outside the ladder", { effort_profile: { low: { rank: "default" } } }, "effort_profile.low.rank"],
    ["avoid on the default effort", { effort_profile: { high: { avoid: true } } }, "effort_profile.high.avoid"],
    ["a zero rel_cost", { effort_profile: { low: { rel_cost: 0 } } }, "effort_profile.low.rel_cost"],
    ["a negative rel_latency", { effort_profile: { low: { rel_latency: -1 } } }, "effort_profile.low.rel_latency"],
    ["an infinite rel_cost", { effort_profile: { low: { rel_cost: Infinity } } }, "effort_profile.low.rel_cost"],
    ["an effort_profile note over 200 characters", { effort_profile: { low: { note: "x".repeat(201) } } }, "effort_profile.low.note"],
    ["an unknown effort_profile field", { effort_profile: { low: { speed: 1 } } }, "effort_profile.low"],
    ["a benchmark effort the model does not support", { benchmarks: [{ ...benchmark, effort: "turbo" }] }, "benchmarks.0.effort"],
    ["a benchmark without a source", { benchmarks: [{ ...benchmark, source: undefined }] }, "benchmarks.0.source"],
    ["a benchmark with an impossible date", { benchmarks: [{ ...benchmark, measured_at: "2026-02-30" }] }, "benchmarks.0.measured_at"],
    ["a benchmark with a non-finite score", { benchmarks: [{ ...benchmark, score: NaN }] }, "benchmarks.0.score"],
    ["a benchmark name over 64 characters", { benchmarks: [{ ...benchmark, name: "x".repeat(65) }] }, "benchmarks.0.name"],
    ["an unknown benchmark field", { benchmarks: [{ ...benchmark, notes: "x" }] }, "benchmarks.0"],
    ["more than 12 benchmarks", { benchmarks: Array.from({ length: 13 }, () => benchmark) }, "benchmarks"],
    ["a price without any rate", { price: { as_of: "2026-11-01" } }, "price"],
    ["a price without as_of", { price: { input_usd_per_mtok: 5 } }, "price.as_of"],
    ["a negative price", { price: { input_usd_per_mtok: -1, as_of: "2026-11-01" } }, "price.input_usd_per_mtok"],
    ["an unknown price field", { price: { input_usd_per_mtok: 5, as_of: "2026-11-01", currency: "EUR" } }, "price"],
    ["an unknown speed_tier", { speed_tier: "instant" }, "speed_tier"],
    ["an unknown card field", { fit_notes: "x" }, ""],
  ])("rejects %s", (_label, patch, path) => {
    const parsed = ModelSchema.safeParse({ ...base(), ...patch });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toContain(path);
  });

  it("can clear every new field through _unset, and rejects an unknown _unset name", () => {
    const fields = ["description", "role_fit", "capabilities", "modalities", "effort_profile", "benchmarks", "price", "speed_tier"] as const;
    for (const field of fields) expect(MODEL_UNSETTABLE_FIELDS, field).toContain(field);
    const card = [
      "[models.claude-opus-5-5]", 'description = "Deep reasoning model."', 'capabilities = ["code", "reasoning"]', 'modalities = ["text", "image"]',
      'speed_tier = "slow"', "[models.claude-opus-5-5.role_fit]", "review = 3", "[models.claude-opus-5-5.effort_profile.max]", "avoid = true",
      "rel_cost = 3.0", "[[models.claude-opus-5-5.benchmarks]]", 'name = "synthetic-suite"', "score = 71.5", 'unit = "percent"',
      'source = "synthetic test fixture"', "measured_at = 2026-11-01", 'effort = "high"', "[models.claude-opus-5-5.price]",
      "input_usd_per_mtok = 5.0", "as_of = 2026-11-01", "",
    ].join("\n");
    const set = loadWithUserFile(card);
    expect(set.quarantined).toEqual([]);
    // TOML native dates are accepted and normalized to ISO strings.
    expect(set.models["claude-opus-5-5"]).toMatchObject({
      description: "Deep reasoning model.", capabilities: ["code", "reasoning"], modalities: ["text", "image"], speed_tier: "slow",
      role_fit: { review: 3 }, effort_profile: { max: { avoid: true, rel_cost: 3 } },
      benchmarks: [{ name: "synthetic-suite", score: 71.5, measured_at: "2026-11-01", effort: "high" }],
      price: { input_usd_per_mtok: 5, as_of: "2026-11-01" },
    });
    for (const field of fields) {
      const cleared = loadWithUserFile(card.replace("[models.claude-opus-5-5]\n", `[models.claude-opus-5-5]\n_unset = ["${field}"]\n`));
      expect(cleared.quarantined, field).toEqual([]);
      expect(cleared.models["claude-opus-5-5"][field], field).toBeUndefined();
      // Only the named field is cleared.
      const other = fields.find((name) => name !== field)!;
      expect(cleared.models["claude-opus-5-5"][other], `${field} keeps ${other}`).toBeDefined();
    }
    const bogus = loadWithUserFile('[models.claude-opus-5-5]\n_unset = ["tier"]\n');
    expect(bogus.quarantined).toHaveLength(1);
    expect(bogus.quarantined[0]).toMatchObject({ section: "models", id: "claude-opus-5-5" });
  });

  it.each([
    ["a role_fit key that is not a role", "[models.claude-opus-5-5.role_fit]\nbogus_role = 2\n", "bogus_role"],
    ["an effort_profile key the model does not support", "[models.claude-opus-5-5.effort_profile.turbo]\nrank = \"high\"\n", "turbo"],
    ["avoid on the default effort", "[models.claude-opus-5-5.effort_profile.high]\navoid = true\n", "default effort"],
    ["a benchmark effort the model does not support",
      '[[models.claude-opus-5-5.benchmarks]]\nname = "s"\nscore = 1\nunit = "u"\nsource = "synthetic"\nmeasured_at = 2026-11-01\neffort = "turbo"\n', "turbo"],
    ["a price with no rate", "[models.claude-opus-5-5.price]\nas_of = 2026-11-01\n", "price"],
    ["an effort removed while its effort_profile entry stays",
      '[models.claude-opus-5-5]\nefforts = ["medium", "high"]\n[models.claude-opus-5-5.effort_profile.low]\nrank = "low"\n', "low"],
  ])("quarantines a user override with %s and keeps the built-in card, without a cold-start fallback", (_label, toml, mention) => {
    const snapshot = loadWithUserFile(toml);
    expect(snapshot.cold_start_fallback).toBe(false);
    expect(snapshot.quarantined).toHaveLength(1);
    expect(snapshot.quarantined[0]).toMatchObject({ section: "models", id: "claude-opus-5-5" });
    expect(snapshot.quarantined[0].reason).toContain(mention);
    expect(snapshot.config_warnings.some((warning) => warning.includes("Quarantined models.claude-opus-5-5"))).toBe(true);
    // The built-in card is used as is, and every other model still resolves.
    expect(snapshot.models["claude-opus-5-5"]).toMatchObject(cardFields("claude-opus-5-5"));
    expect(Object.keys(snapshot.models).length).toBe(Object.keys(loadConfig().models).length);
  });

  it("derives freshness from checked_at and stale_after_days", () => {
    const DAY_MS = 86_400_000;
    const checkedAt = Date.parse("2026-11-25");
    expect(modelFreshness(undefined, checkedAt, 90 * DAY_MS)).toBe("unknown");
    expect(modelFreshness("2026-11-25", checkedAt + 90 * DAY_MS, 90 * DAY_MS)).toBe("fresh");
    expect(modelFreshness("2026-11-25", checkedAt + 90 * DAY_MS + 1, 90 * DAY_MS)).toBe("stale");

    const discovered = [
      "[models.found-one]", "custom = true", 'harness = "claude"', 'display_name = "Found"', 'tier = "light"', 'efforts = ["default"]',
      'default_effort = "default"', 'cost_tier = "low"', 'source = "discovered"', "",
    ].join("\n");
    const fresh = loadWithUserFile(discovered);
    expect(fresh.quarantined).toEqual([]);
    expect(fresh.models["claude-opus-5-5"]).toMatchObject({ freshness: "fresh", is_stale: false });
    // A card without checked_at is "unknown", never "fresh" and never stale.
    expect(fresh.models["found-one"]).toMatchObject({ freshness: "unknown", is_stale: false });
    expect(fresh.models["found-one"].checked_at).toBeUndefined();
    const later = loadWithUserFile(discovered, new Date("2027-06-01T00:00:00Z"));
    expect(later.models["claude-opus-5-5"]).toMatchObject({ freshness: "stale", is_stale: true });
    expect(later.models["found-one"]).toMatchObject({ freshness: "unknown", is_stale: false });
    // The window follows defaults.stale_after_days.
    const wide = loadWithUserFile("[defaults]\nstale_after_days = 3650\n", new Date("2027-06-01T00:00:00Z"));
    expect(wide.models["claude-opus-5-5"]).toMatchObject({ freshness: "fresh", is_stale: false });
    for (const model of Object.values(later.models)) expect(model.is_stale, model.display_name).toBe(model.freshness === "stale");
  });
});

describe("roles prefer_models", () => {
  it("accepts up to 8 trimmed, distinct entries and rejects more, blanks and repeats", () => {
    expect(RoleConfigSchema).toBe(RoleOverrideSchema);
    const eight = Array.from({ length: 8 }, (_unused, index) => `model-${index}`);
    expect(RoleOverrideSchema.parse({ prefer_models: eight }).prefer_models).toEqual(eight);
    expect(RoleOverrideSchema.parse({ prefer_models: [" gpt-sol ", "claude-opus-5-5"] }).prefer_models).toEqual(["gpt-sol", "claude-opus-5-5"]);
    expect(RoleOverrideSchema.parse({ prefer_models: [] }).prefer_models).toEqual([]);
    expect(RoleOverrideSchema.parse({}).prefer_models).toBeUndefined();
    expect(RoleOverrideSchema.safeParse({ prefer_models: [...eight, "model-8"] }).success).toBe(false);
    expect(RoleOverrideSchema.safeParse({ prefer_models: ["  "] }).success).toBe(false);
    expect(RoleOverrideSchema.safeParse({ prefer_models: "gpt-sol" }).success).toBe(false);
    // Repeats are judged after trimming.
    const repeated = RoleOverrideSchema.safeParse({ prefer_models: ["gpt-sol", "claude-opus-5-5", " gpt-sol"] });
    expect(repeated.success).toBe(false);
    expect(repeated.error?.issues[0]).toMatchObject({ path: ["prefer_models", 2] });
  });

  it("resolves a user table, quarantines an invalid one, and clears an inherited list through _unset", () => {
    const set = loadWithUserFile('[roles.review]\nprefer_models = ["gpt-sol", "claude-opus-5-5"]\n');
    expect(set.quarantined).toEqual([]);
    expect(set.roles.review).toEqual({ prefer_models: ["gpt-sol", "claude-opus-5-5"] });
    const invalid = loadWithUserFile('[roles.review]\nprefer_models = ["gpt-sol", "gpt-sol"]\n');
    expect(invalid.quarantined).toHaveLength(1);
    expect(invalid.quarantined[0]).toMatchObject({ section: "roles", id: "review" });
    expect(invalid.roles.review).toBeUndefined();

    // The built-in catalog ships no [roles] tables, so the inherited list comes from a catalog that does.
    const catalog = parseDefaultCatalog(`${readFileSync(CATALOG_PATH, "utf8")}\n[roles.review]\nprefer_models = ["gpt-sol"]\nskill_hints = ["code-review"]\n`);
    expect(resolveConfig(catalog).roles.review).toEqual({ prefer_models: ["gpt-sol"], skill_hints: ["code-review"] });
    const cleared = resolveConfig(catalog, parseUserOverrides('[roles.review]\n_unset = ["prefer_models"]\n'));
    expect(cleared.quarantined).toEqual([]);
    expect(cleared.roles.review).toEqual({ skill_hints: ["code-review"] });
    // An unknown _unset name quarantines the table and keeps the built-in entry.
    const bogus = resolveConfig(catalog, parseUserOverrides('[roles.review]\n_unset = ["no_such_field"]\n'));
    expect(bogus.quarantined).toHaveLength(1);
    expect(bogus.quarantined[0]).toMatchObject({ section: "roles", id: "review" });
    expect(bogus.roles.review).toEqual({ prefer_models: ["gpt-sol"], skill_hints: ["code-review"] });
  });
});
