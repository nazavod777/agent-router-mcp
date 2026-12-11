import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DRIVER_SECURITY_GUARANTEES } from "../../src/adapters/registry.js";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import { MODEL_CAPABILITIES } from "../../src/config/schema.js";
import { COST_RANK, EFFORT_RANK, effortRank } from "../../src/planner/admission.js";
import { envelopeSatisfiesRequirements, resolveExecutionEnvelope } from "../../src/planner/capabilities.js";
import {
  PoolSelectionMemo, rankPoolCandidates, resolvePoolEffort, selectFromPool, type PoolSelectionInput,
} from "../../src/planner/pool.js";
import { COMPLEXITY_EXEMPT_ROLES } from "../../src/planner/preview.js";
import { ROLES } from "../../src/roles/registry.js";
import type { HarnessHealth } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");
const BUILT_IN_MODEL_COUNT = 45;
const STALE_CHECKED_AT = "2025-01-01";
const HARNESS_COOLDOWN_MS = 120_000;

/** The resolved built-in catalog plus a sparse user override, with the file read before it is removed again. */
function configWith(userToml = ""): ConfigSnapshot {
  const directory = mkdtempSync(join(tmpdir(), "orch-model-pool-"));
  try {
    const userPath = join(directory, "models.toml");
    writeFileSync(userPath, userToml);
    const snapshot = new ConfigManager({ defaultPath: CATALOG_PATH, userPath, now: () => FRESH_DATE }).load();
    expect(snapshot.config_warnings).toEqual([]);
    expect(snapshot.quarantined).toEqual([]);
    return snapshot;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function probe(config: ConfigSnapshot, id: string, state: "ready" | "unknown" | "unauthenticated" | "missing"): HarnessHealth {
  const { driver } = config.harnesses[id];
  return {
    harness: id, driver, enabled: true, installed: state !== "missing", auth_status: state === "missing" ? "unknown" : state,
    security_guarantees: { ...DRIVER_SECURITY_GUARANTEES[driver] }, checked_at: FRESH_DATE.toISOString(),
  };
}

/** Probe results for every harness: ready unless named in `overrides`. */
function healthFor(config: ConfigSnapshot, overrides: Record<string, Parameters<typeof probe>[2]> = {}): Record<string, HarnessHealth> {
  return Object.fromEntries(Object.keys(config.harnesses).map((id) => [id, probe(config, id, overrides[id] ?? "ready")]));
}

interface CustomModel {
  harness?: string;
  tier?: string;
  cost?: string;
  efforts?: string[];
  defaultEffort?: string;
  speed?: string;
  checkedAt?: string;
  roleFit?: Record<string, number>;
  bestFor?: string[];
  avoidFor?: string[];
  avoidRoles?: string[];
  cliModel?: string;
}

/** TOML of a synthetic model card that differs from its siblings only in the fields given. */
function customModel(id: string, options: CustomModel = {}): string {
  const efforts = options.efforts ?? ["low", "medium", "high"];
  const roleFit = Object.entries(options.roleFit ?? {}).map(([role, score]) => `${role} = ${score}`).join(", ");
  return [
    `[models."${id}"]`, "custom = true", `harness = "${options.harness ?? "codex"}"`, `cli_model = "${options.cliModel ?? "gpt-6.2-sol"}"`, `display_name = "${id}"`,
    `tier = "${options.tier ?? "standard"}"`, `efforts = ${JSON.stringify(efforts)}`, `default_effort = "${options.defaultEffort ?? "medium"}"`,
    `cost_tier = "${options.cost ?? "low"}"`, "context_window = 100000", `checked_at = "${options.checkedAt ?? "2026-11-25"}"`, "enabled = true",
    `vendor_family = "synthetic"`,
    ...(options.speed ? [`speed_tier = "${options.speed}"`] : []),
    ...(roleFit ? [`role_fit = { ${roleFit} }`] : []),
    ...(options.bestFor ? [`best_for = ${JSON.stringify(options.bestFor)}`] : []),
    ...(options.avoidFor ? [`avoid_for = ${JSON.stringify(options.avoidFor)}`] : []),
    ...(options.avoidRoles ? [`avoid_roles = ${JSON.stringify(options.avoidRoles)}`] : []),
    "",
  ].join("\n");
}

/** A config whose operator policy allows only the named synthetic models, so a test ranks exactly those. */
function onlyModels(ids: string[], models: string, extra = ""): ConfigSnapshot {
  return configWith(`[defaults]\nallowed_models = ${JSON.stringify(ids)}\n${extra}\n${models}`);
}

function rankedIds(input: PoolSelectionInput): string[] {
  return rankPoolCandidates(input).map((candidate) => candidate.modelId);
}

describe("built-in model pool metadata", () => {
  const config = configWith();

  it("loads all 45 cards cleanly with factual structured metadata and max marked avoid", () => {
    const models = Object.entries(config.models);
    expect(models).toHaveLength(BUILT_IN_MODEL_COUNT);
    for (const [id, model] of models) {
      expect(model.description?.length, id).toBeGreaterThan(0);
      expect(model.description?.length, id).toBeLessThanOrEqual(140);
      expect(Object.keys(model.role_fit ?? {}).length, id).toBeGreaterThan(0);
      for (const role of Object.keys(model.role_fit ?? {})) expect(Object.hasOwn(ROLES, role), `${id} ${role}`).toBe(true);
      for (const capability of model.capabilities ?? []) expect(MODEL_CAPABILITIES, id).toContain(capability);
      expect(model.capabilities?.length, id).toBeGreaterThan(0);
      expect(model.modalities, id).toContain("text");
      expect(model.capabilities?.includes("vision") ?? false, id).toBe(model.modalities?.includes("image") ?? false);
      expect(model.capabilities?.includes("long_context") ?? false, id).toBe((model.context_window ?? 0) >= 500_000);
      const supportsMax = model.efforts.includes("max") && model.default_effort !== "max";
      expect(model.effort_profile?.max?.avoid === true, id).toBe(supportsMax);
      expect(model.benchmarks, id).toBeUndefined();
      expect(model.price, id).toBeUndefined();
    }
  });
});

describe("resolvePoolEffort", () => {
  const opusLike = {
    efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "high",
    effort_profile: { max: { avoid: true } },
  };

  it("keeps the model's default effort and never moves to max or an avoided effort", () => {
    expect(resolvePoolEffort("implementation", opusLike, undefined, undefined)).toBe("high");
    const maxDefault = { efforts: ["low", "high", "max"], default_effort: "max" };
    expect(resolvePoolEffort("implementation", maxDefault, undefined, undefined)).toBe("high");
    const avoidedDefault = { efforts: ["low", "medium", "high", "max"], default_effort: "high", effort_profile: { high: { avoid: true } } };
    expect(resolvePoolEffort("implementation", avoidedDefault, undefined, undefined)).toBe("medium");
  });

  it("never returns max, even when it is the one effort the model supports", () => {
    expect(resolvePoolEffort("implementation", { efforts: ["max"], default_effort: "max" }, "deep", undefined)).toBeUndefined();
    expect(resolvePoolEffort("implementation", { efforts: ["max", "default"], default_effort: "max" }, undefined, undefined)).toBe("default");
  });

  it("has no implicit effort when stepping off a max default would land on an effort weaker than high", () => {
    // Neither `max` nor a collapse to "off"/"low": the card is ineligible for an implicit pick.
    expect(resolvePoolEffort("implementation", { efforts: ["off", "max"], default_effort: "max" }, undefined, undefined)).toBeUndefined();
    expect(resolvePoolEffort("implementation", { efforts: ["low", "medium", "max"], default_effort: "max" }, "fast", undefined)).toBeUndefined();
    // Steps down to high when high is allowed.
    expect(resolvePoolEffort("implementation", { efforts: ["low", "high", "max"], default_effort: "max" }, undefined, undefined)).toBe("high");
    // A strong alternative still wins over max, and an avoided max is never kept.
    expect(resolvePoolEffort("implementation", { efforts: ["off", "high", "max"], default_effort: "max" }, undefined, undefined)).toBe("high");
    expect(resolvePoolEffort("implementation", { efforts: ["off", "max"], default_effort: "max", effort_profile: { max: { avoid: true } } }, undefined, undefined)).toBe("off");
    // The operator's effort ceiling still applies.
    expect(resolvePoolEffort("implementation", { efforts: ["off", "low", "max"], default_effort: "max" }, undefined, "medium")).toBe("low");
  });

  it("lifts a role with a medium effort floor to the weakest allowed effort that meets it", () => {
    const light = { efforts: ["off", "low", "medium", "high"], default_effort: "low" };
    expect(resolvePoolEffort("review", light, undefined, undefined)).toBe("medium");
    expect(resolvePoolEffort("code_review", light, undefined, undefined)).toBe("medium");
    expect(resolvePoolEffort("implementation", light, undefined, undefined)).toBe("low");
    // An opaque effort cannot be shown to meet the floor, so it is left for the admission gate to refuse.
    expect(resolvePoolEffort("review", { efforts: ["default"], default_effort: "default" }, undefined, undefined)).toBe("default");
    const mapped = { efforts: ["default"], default_effort: "default", effort_profile: { default: { rank: "high" as const } } };
    expect(resolvePoolEffort("review", mapped, undefined, undefined)).toBe("default");
  });

  it("clamps to defaults.max_effort, choosing the strongest allowed effort within it", () => {
    expect(resolvePoolEffort("implementation", opusLike, undefined, "medium")).toBe("medium");
    expect(resolvePoolEffort("implementation", opusLike, "deep", "high")).toBe("high");
    expect(resolvePoolEffort("implementation", opusLike, undefined, "xhigh")).toBe("high");
    // Nothing allowed fits under the ceiling: the effort stays, so the gate refuses the route instead of weakening it.
    expect(resolvePoolEffort("implementation", { efforts: ["high", "xhigh"], default_effort: "high" }, undefined, "low")).toBe("high");
  });

  it("shifts one step for fast and deep, stays within floors and ceilings, and leaves judging roles alone", () => {
    expect(resolvePoolEffort("implementation", opusLike, "fast", undefined)).toBe("medium");
    expect(resolvePoolEffort("implementation", opusLike, "deep", undefined)).toBe("xhigh");
    expect(resolvePoolEffort("implementation", opusLike, "standard", undefined)).toBe("high");
    expect(resolvePoolEffort("implementation", opusLike, "deep", "high")).toBe("high");
    expect(resolvePoolEffort("implementation", { efforts: ["low", "high"], default_effort: "low" }, "fast", undefined)).toBe("low");
    for (const role of COMPLEXITY_EXEMPT_ROLES) {
      expect(resolvePoolEffort(role, opusLike, "fast", undefined), role).toBe("high");
      expect(resolvePoolEffort(role, opusLike, "deep", undefined), role).toBe("high");
    }
  });
});

describe("rankPoolCandidates over the built-in catalog", () => {
  const config = configWith();
  const base = { config, mode: "readonly" as const };

  it("only offers admitted routes, and never an implicit max or avoided effort, for every role", () => {
    for (const roleId of Object.keys(ROLES)) {
      const ranked = rankPoolCandidates({ ...base, roleId });
      expect(ranked.length, roleId).toBeGreaterThan(0);
      for (const candidate of ranked) {
        const label = `${roleId} ${candidate.modelId}`;
        expect(candidate.admission.ok, label).toBe(true);
        expect(candidate.effort, label).not.toBe("max");
        expect(candidate.model.effort_profile?.[candidate.effort]?.avoid, label).not.toBe(true);
        expect(candidate.model.efforts, label).toContain(candidate.effort);
      }
    }
  });

  it("is deterministic and independent of the order models were declared in", () => {
    const reversed: ConfigSnapshot = { ...config, models: Object.fromEntries(Object.entries(config.models).reverse()) };
    for (const roleId of Object.keys(ROLES)) {
      expect(rankedIds({ ...base, roleId }), roleId).toEqual(rankedIds({ ...base, roleId }));
      expect(rankedIds({ ...base, roleId, config: reversed }), roleId).toEqual(rankedIds({ ...base, roleId }));
    }
  });

  it("orders by role_fit, strongest first, when nothing else separates the models", () => {
    const fits = rankPoolCandidates({ ...base, roleId: "ui_design" }).map((candidate) => candidate.roleFit);
    expect(fits).toEqual([...fits].sort((a, b) => b - a));
    expect(fits[0]).toBe(3);
  });

  it("offers a verdict role only deep-tier models at a medium-or-stronger effort under the default role floors", () => {
    const ranked = rankPoolCandidates({ ...base, roleId: "security" });
    expect(ranked.length).toBeGreaterThan(0);
    for (const candidate of ranked) {
      expect(candidate.model.tier, candidate.modelId).toBe("deep");
      expect(effortRank(candidate.effort, candidate.model), candidate.modelId).toBeGreaterThanOrEqual(EFFORT_RANK.medium);
    }
  });

  it("keeps vendors in avoidVendors behind independent known vendors of the same role_fit", () => {
    const plain = rankPoolCandidates({ ...base, roleId: "review" });
    const independent = rankPoolCandidates({ ...base, roleId: "review", avoidVendors: new Set(["ANTHROPIC"]) });
    expect(independent.map((candidate) => candidate.modelId).sort()).toEqual(plain.map((candidate) => candidate.modelId).sort());
    expect(independent[0].vendor).not.toBe("anthropic");
    for (const fit of [3, 2, 1, 0]) {
      const group = independent.filter((candidate) => candidate.roleFit === fit).map((candidate) => candidate.vendor === "anthropic");
      expect(group, `fit ${fit}`).toEqual([...group].sort((a, b) => Number(a) - Number(b)));
    }
  });

  it("applies the operator policy: allowed vendors, cost ceiling and effort ceiling", () => {
    const vendors = configWith('[defaults]\nallowed_vendors = ["openai"]\n');
    const openai = rankPoolCandidates({ ...base, config: vendors, roleId: "debugging" });
    expect(openai.length).toBeGreaterThan(0);
    for (const candidate of openai) expect(candidate.vendor).toBe("openai");

    const cost = configWith('[defaults]\nmax_cost_tier = "medium"\n');
    for (const candidate of rankPoolCandidates({ ...base, config: cost, roleId: "debugging" })) {
      expect(COST_RANK[candidate.model.cost_tier]).toBeLessThanOrEqual(COST_RANK.medium);
    }

    const effort = configWith('[defaults]\nmax_effort = "medium"\n');
    const capped = rankPoolCandidates({ ...base, config: effort, roleId: "review" });
    expect(capped.length).toBeGreaterThan(0);
    for (const candidate of capped) expect(["medium"]).toContain(candidate.effort);

    const allowed = configWith('[defaults]\nallowed_models = ["gpt-sol", "claude-opus-5-5"]\n');
    expect(new Set(rankedIds({ ...base, config: allowed, roleId: "review" }))).toEqual(new Set(["gpt-6.2-sol", "claude-opus-5-5"]));
  });

  it("excludes models and harnesses the caller excluded (aliases resolved) and harnesses on a live cooldown", () => {
    const before = rankedIds({ ...base, roleId: "review" });
    expect(before).toContain("gpt-6.2-sol");
    expect(rankedIds({ ...base, roleId: "review", filters: { excludeModels: ["gpt-sol"] } })).not.toContain("gpt-6.2-sol");
    const withoutCodex = rankedIds({ ...base, roleId: "review", filters: { excludeHarnesses: ["codex"] } });
    expect(withoutCodex.some((id) => config.models[id].harness === "codex")).toBe(false);
    expect(rankedIds({ ...base, roleId: "review", harnessOnly: "codex", filters: { excludeHarnesses: ["codex"] } }).length).toBeGreaterThan(0);

    const degradation = (expiresInMs: number) => ({
      harness: "codex", code: "RATE_LIMITED" as const, raw_error: "429", failed_at: FRESH_DATE.toISOString(), scope: "harness" as const,
      expires_at: new Date(Date.now() + expiresInMs).toISOString(),
    });
    const cooling = rankedIds({ ...base, roleId: "review", filters: { runtimeDegradations: [degradation(HARNESS_COOLDOWN_MS)] } });
    expect(cooling.some((id) => config.models[id].harness === "codex")).toBe(false);
    expect(rankedIds({ ...base, roleId: "review", filters: { runtimeDegradations: [degradation(-HARNESS_COOLDOWN_MS)] } })).toEqual(before);
    const modelScope = { ...degradation(HARNESS_COOLDOWN_MS), scope: "model" as const, model: "gpt-6.2-sol" };
    const oneModel = rankedIds({ ...base, roleId: "review", filters: { runtimeDegradations: [modelScope] } });
    expect(oneModel).not.toContain("gpt-6.2-sol");
    expect(oneModel).toContain("gpt-6.2-astra");
  });

  it("filters by sandbox policy and by execution envelope requirements", () => {
    const strict = configWith("[defaults]\nallow_unsandboxed_write = false\n");
    for (const mode of ["readonly", "write"] as const) {
      for (const candidate of rankPoolCandidates({ config: strict, roleId: "implementation", mode })) {
        expect(DRIVER_SECURITY_GUARANTEES[candidate.harness.driver][mode], `${mode} ${candidate.modelId}`).not.toBe("unsandboxed");
      }
    }
    const requires = { shell: "readonly" as const };
    const matching = rankPoolCandidates({ ...base, roleId: "review", requires });
    expect(matching.length).toBeGreaterThan(0);
    expect(matching.length).toBeLessThan(rankPoolCandidates({ ...base, roleId: "review" }).length);
    for (const candidate of matching) {
      const envelope = resolveExecutionEnvelope(candidate.harness.driver, "readonly", { harness: candidate.harness });
      expect(envelope && envelopeSatisfiesRequirements(envelope, requires).ok, candidate.modelId).toBe(true);
    }
  });

  it("ranks ready harnesses before an unverified login, and drops the unavailable ones when readiness is required", () => {
    const health = healthFor(config, { codex: "unauthenticated", claude: "unknown", pi: "missing" });
    const ranked = rankPoolCandidates({ ...base, roleId: "review", health });
    const readiness = ranked.map((candidate) => candidate.readiness);
    const order = ["ready", "unknown", "unavailable"];
    expect(readiness.map((state) => order.indexOf(state))).toEqual(readiness.map((state) => order.indexOf(state)).sort());
    expect(readiness).toContain("unknown");
    expect(readiness).toContain("unavailable");
    const strict = rankPoolCandidates({ ...base, roleId: "review", health, requireReady: true });
    expect(strict.length).toBeGreaterThan(0);
    for (const candidate of strict) expect(candidate.readiness).not.toBe("unavailable");
    // A hard requirement also needs a ready harness.
    for (const candidate of rankPoolCandidates({ ...base, roleId: "review", health, requires: { shell: "readonly" } })) {
      expect(candidate.readiness).not.toBe("unavailable");
    }
  });

  it("excludes a model whose avoid_roles names the role, and refuses a floor breach only under enforce_role_floors", () => {
    const light = customModel("pool-light", { tier: "light", roleFit: { review: 3 } });
    const lenient = onlyModels(["pool-light"], light, "enforce_role_floors = false");
    expect(rankedIds({ config: lenient, roleId: "review", mode: "readonly" })).toEqual(["pool-light"]);
    const enforced = onlyModels(["pool-light"], light, "enforce_role_floors = true");
    expect(rankedIds({ config: enforced, roleId: "review", mode: "readonly" })).toEqual([]);
    expect(rankedIds({ config: enforced, roleId: "implementation", mode: "readonly" })).toEqual(["pool-light"]);

    const avoidModel = customModel("pool-avoid", { avoidRoles: ["security"], roleFit: { security: 3 } });
    for (const floors of ["enforce_role_floors = true", "enforce_role_floors = false"]) {
      const avoiding = onlyModels(["pool-avoid"], avoidModel, floors);
      expect(rankedIds({ config: avoiding, roleId: "security", mode: "readonly" }), floors).toEqual([]);
      expect(rankedIds({ config: avoiding, roleId: "security_review", mode: "readonly" }), floors).toEqual([]);
      expect(rankedIds({ config: avoiding, roleId: "implementation", mode: "readonly" }), floors).toEqual(["pool-avoid"]);
    }
  });
});

describe("rankPoolCandidates ordering keys", () => {
  const input = (config: ConfigSnapshot, extra: Partial<PoolSelectionInput> = {}): PoolSelectionInput => ({
    config, roleId: "implementation", mode: "write", ...extra,
  });

  it("puts prefer_models first (earlier entries win, aliases resolve), but after a ready harness", () => {
    const models = [
      customModel("pool-a", { roleFit: { implementation: 3 } }),
      customModel("pool-b", { roleFit: { implementation: 1 }, harness: "claude" }),
      customModel("pool-c", { roleFit: { implementation: 2 } }),
    ].join("\n");
    const ids = ["pool-a", "pool-b", "pool-c"];
    const plain = onlyModels(ids, models);
    expect(rankedIds(input(plain))).toEqual(["pool-a", "pool-c", "pool-b"]);

    const preferred = onlyModels(ids, `[aliases]\n"the-c" = "pool-c"\n\n[roles.implementation]\nprefer_models = ["pool-b", "the-c"]\n\n${models}`);
    expect(rankedIds(input(preferred))).toEqual(["pool-b", "pool-c", "pool-a"]);
    // Aliases of the role resolve to the same preference list.
    expect(rankedIds(input(preferred, { roleId: "backend" }))).toEqual(["pool-b", "pool-c", "pool-a"]);

    const health = healthFor(preferred, { claude: "unauthenticated" });
    expect(rankedIds(input(preferred, { health }))).toEqual(["pool-c", "pool-a", "pool-b"]);
  });

  it("orders freshness fresh before stale, then cost (verdict roles: tier first), then speed", () => {
    const stale = onlyModels(["pool-a", "pool-b"], [
      customModel("pool-a", { checkedAt: STALE_CHECKED_AT }), customModel("pool-b"),
    ].join("\n"));
    expect(stale.models["pool-a"].freshness).toBe("stale");
    expect(rankedIds(input(stale))).toEqual(["pool-b", "pool-a"]);

    const cost = onlyModels(["pool-a", "pool-b"], [customModel("pool-a", { cost: "high" }), customModel("pool-b", { cost: "low" })].join("\n"));
    expect(rankedIds(input(cost))).toEqual(["pool-b", "pool-a"]);
    // For a verdict role the deeper tier outranks the cheaper one.
    const verdict = onlyModels(["pool-a", "pool-b", "pool-c"], [
      customModel("pool-a", { tier: "standard", cost: "low", defaultEffort: "high" }),
      customModel("pool-b", { tier: "deep", cost: "high", defaultEffort: "high" }),
      customModel("pool-c", { tier: "deep", cost: "low", defaultEffort: "high" }),
    ].join("\n"), "enforce_role_floors = false");
    expect(rankedIds(input(verdict, { roleId: "review", mode: "readonly" }))).toEqual(["pool-c", "pool-b", "pool-a"]);

    const speed = onlyModels(["pool-a", "pool-b", "pool-c", "pool-d"], [
      customModel("pool-a", { speed: "slow" }), customModel("pool-b"), customModel("pool-c", { speed: "medium" }), customModel("pool-d", { speed: "fast" }),
    ].join("\n"));
    // Fast, medium, slow, then the model with no speed rating.
    expect(rankedIds(input(speed))).toEqual(["pool-d", "pool-c", "pool-a", "pool-b"]);
  });

  it("matches the role's preferred tier before freshness, and uses role keywords on best_for as a late tie-breaker", () => {
    const tier = onlyModels(["pool-a", "pool-b"], [customModel("pool-a", { tier: "deep" }), customModel("pool-b", { tier: "standard", checkedAt: STALE_CHECKED_AT })].join("\n"));
    // implementation prefers the standard tier, so the stale standard model still outranks the fresh deep one.
    expect(rankedIds(input(tier))).toEqual(["pool-b", "pool-a"]);

    const keywords = onlyModels(["pool-a", "pool-b"], [customModel("pool-a"), customModel("pool-b", { bestFor: ["Implement features from a plan"] })].join("\n"));
    expect(rankedIds(input(keywords))).toEqual(["pool-b", "pool-a"]);
  });

  it("ranks a model whose avoid_for names the role behind every other model, before cost and speed can promote it", () => {
    // Unfloored role: the cheap, fast model that avoids the role loses to the pricier, slower one.
    const note = "Implement features from a plan";
    const unfloored = onlyModels(["pool-a", "pool-b"], [
      customModel("pool-a", { cost: "low", speed: "fast", avoidFor: [note] }), customModel("pool-b", { cost: "high", speed: "slow" }),
    ].join("\n"));
    expect(rankedIds(input(unfloored))).toEqual(["pool-b", "pool-a"]);
    // Floored role without enforcement: the same order, through the admission floor's avoided notes.
    const review = (floors: string) => onlyModels(["pool-a", "pool-b"], [
      customModel("pool-a", { tier: "deep", cost: "low", defaultEffort: "high", avoidFor: ["Code review of large diffs"] }),
      customModel("pool-b", { tier: "deep", cost: "high", defaultEffort: "high" }),
    ].join("\n"), floors);
    const lenient = review("enforce_role_floors = false");
    expect(rankPoolCandidates(input(lenient, { roleId: "review", mode: "readonly" })).map((candidate) => [candidate.modelId, candidate.admission.floor?.avoidedNotes.length]))
      .toEqual([["pool-b", 0], ["pool-a", 1]]);
    // role_fit still outranks the avoid_for demotion.
    const fit = onlyModels(["pool-a", "pool-b"], [
      customModel("pool-a", { avoidFor: [note], roleFit: { implementation: 3 } }), customModel("pool-b", { roleFit: { implementation: 1 } }),
    ].join("\n"));
    expect(rankedIds(input(fit))).toEqual(["pool-a", "pool-b"]);
  });

  it("breaks a full tie by model id in code-point order, not locale order", () => {
    const config = onlyModels(["pool-a", "pool-Z", "pool-B"], [customModel("pool-a"), customModel("pool-Z"), customModel("pool-B")].join("\n"));
    expect(rankedIds(input(config))).toEqual(["pool-B", "pool-Z", "pool-a"]);
  });

  it("skips a card with no acceptable effort short of max instead of picking max or a weak effort", () => {
    const models = [
      customModel("pool-weak", { efforts: ["off", "max"], defaultEffort: "max", roleFit: { implementation: 3 } }),
      customModel("pool-only-max", { efforts: ["max"], defaultEffort: "max", roleFit: { implementation: 3 } }),
      customModel("pool-ok", { efforts: ["low", "high", "max"], defaultEffort: "max", roleFit: { implementation: 1 } }),
    ].join("\n");
    const config = onlyModels(["pool-weak", "pool-only-max", "pool-ok"], models);
    const ranked = rankPoolCandidates(input(config));
    // The better-fitting cards are skipped, and the one left steps down from max to high.
    expect(ranked.map((candidate) => [candidate.modelId, candidate.effort])).toEqual([["pool-ok", "high"]]);
    expect(selectFromPool(input(config))?.modelId).toBe("pool-ok");
    expect(rankPoolCandidates(input(onlyModels(["pool-weak"], customModel("pool-weak", { efforts: ["off", "max"], defaultEffort: "max" }))))).toEqual([]);
  });

  it("judges a pinned Antigravity model name on the effort it pins, so the pool agrees with the runtime gate", () => {
    const pinned = (suffix: string, extra = "") => onlyModels(["pool-agy"], customModel("pool-agy", {
      harness: "antigravity", tier: "deep", cliModel: `gemini-4-neon-${suffix}`, efforts: ["low", "medium", "high"], defaultEffort: "medium",
    }), extra);
    // max_effort medium refuses the pinned max and high, and keeps the pinned low and medium.
    const ceiling = 'max_effort = "medium"';
    expect(rankedIds(input(pinned("max", ceiling)))).toEqual([]);
    expect(rankedIds(input(pinned("high", ceiling)))).toEqual([]);
    expect(rankedIds(input(pinned("low", ceiling)))).toEqual(["pool-agy"]);
    // A verdict role needs medium or more: the pinned low refuses, whatever effort the card would suggest.
    expect(rankedIds(input(pinned("low"), { roleId: "review", mode: "readonly" }))).toEqual([]);
    expect(rankedIds(input(pinned("high"), { roleId: "review", mode: "readonly" }))).toEqual(["pool-agy"]);
    // Only the Antigravity driver reads the suffix.
    const other = onlyModels(["pool-x"], customModel("pool-x", { cliModel: "gpt-6.2-sol-max", efforts: ["low", "medium"], defaultEffort: "medium" }), 'max_effort = "medium"');
    expect(rankedIds(input(other))).toEqual(["pool-x"]);
  });

  it("never picks implicitly a card that runs at max natively: a max-only card, or an Antigravity -max name behind a medium catalog effort", () => {
    const agy = (suffix: string) => onlyModels(["pool-agy"], customModel("pool-agy", {
      harness: "antigravity", tier: "deep", cliModel: `gemini-4-neon-${suffix}`, efforts: ["medium"], defaultEffort: "medium",
    }));
    // The card advertises only medium, yet the CLI runs `-max` at max whatever the catalog says.
    expect(rankedIds(input(agy("max")))).toEqual([]);
    expect(selectFromPool(input(agy("max")))).toBeUndefined();
    // Negative control: the same card pinned at an ordinary effort is picked, at the effort it pins.
    expect(rankedIds(input(agy("high")))).toEqual(["pool-agy"]);
    // Only the Antigravity driver reads the suffix; a card with no effort but max is skipped by the effort itself.
    const codexNamedMax = onlyModels(["pool-x"], customModel("pool-x", { cliModel: "gpt-6.2-sol-max", efforts: ["medium"], defaultEffort: "medium" }));
    expect(rankedIds(input(codexNamedMax))).toEqual(["pool-x"]);
    const maxOnly = onlyModels(["pool-max"], customModel("pool-max", { efforts: ["max"], defaultEffort: "max" }));
    expect(rankedIds(input(maxOnly))).toEqual([]);
    // Next to a fine card, neither of them is ever the pick, however well it fits the role.
    const mixed = onlyModels(["pool-agy", "pool-max", "pool-ok"], [
      customModel("pool-agy", { harness: "antigravity", cliModel: "gemini-4-neon-max", efforts: ["medium"], defaultEffort: "medium", roleFit: { implementation: 3 } }),
      customModel("pool-max", { efforts: ["max"], defaultEffort: "max", roleFit: { implementation: 3 } }),
      customModel("pool-ok", { roleFit: { implementation: 1 } }),
    ].join("\n"));
    expect(rankedIds(input(mixed))).toEqual(["pool-ok"]);
  });

  it("judges the adapter's effort aliases natively: `maximum` is max on Antigravity and Claude, `off` is low on Antigravity", () => {
    for (const harness of ["antigravity", "claude"]) {
      // `maximum` is the adapter's own spelling of max: a card that offers nothing else is never picked implicitly, and a card that
      // offers a weaker effort next to it is picked at that one instead.
      const only = onlyModels(["pool-alias"], customModel("pool-alias", { harness, efforts: ["maximum"], defaultEffort: "maximum" }));
      expect(rankedIds(input(only)), harness).toEqual([]);
      const stepsDown = onlyModels(["pool-alias"], customModel("pool-alias", { harness, efforts: ["maximum", "high"], defaultEffort: "maximum" }));
      expect(rankPoolCandidates(input(stepsDown)).map((candidate) => [candidate.modelId, candidate.effort]), harness).toEqual([["pool-alias", "high"]]);
    }
    // Negative control: another driver passes `maximum` through unchanged (an opaque effort), so the pool does not treat it as max.
    const codex = onlyModels(["pool-alias"], customModel("pool-alias", { efforts: ["maximum"], defaultEffort: "maximum" }));
    expect(rankedIds(input(codex))).toEqual(["pool-alias"]);

    // The ceiling and the floor judge `off` on Antigravity as the `low` it runs at (and on Codex as `off`).
    const off = (harness: string) => onlyModels(["pool-alias"], customModel("pool-alias", { harness, efforts: ["off"], defaultEffort: "off" }));
    expect(rankPoolCandidates(input(off("antigravity"))).map((candidate) => [candidate.effort, candidate.admission.effort])).toEqual([["off", "low"]]);
    expect(rankPoolCandidates(input(off("codex"))).map((candidate) => [candidate.effort, candidate.admission.effort])).toEqual([["off", "off"]]);
  });

  it("holds an Antigravity `maximum` card to defaults.max_effort as max", () => {
    const ceiling = 'max_effort = "high"';
    const config = onlyModels(["pool-alias"], customModel("pool-alias", { harness: "antigravity", efforts: ["maximum", "medium"], defaultEffort: "maximum" }), ceiling);
    // Stepping off `maximum` lands on the effort the ceiling allows.
    expect(rankPoolCandidates(input(config)).map((candidate) => candidate.effort)).toEqual(["medium"]);
  });

  it("returns undefined when no model is eligible", () => {
    const config = onlyModels(["pool-a"], customModel("pool-a"));
    expect(selectFromPool(input(config))?.modelId).toBe("pool-a");
    expect(selectFromPool(input(config, { harnessOnly: "claude" }))).toBeUndefined();
    expect(rankPoolCandidates(input(config, { harnessOnly: "claude" }))).toEqual([]);
  });
});

describe("selectFromPool and PoolSelectionMemo", () => {
  const config = configWith();
  const base = { config, mode: "readonly" as const };

  it("selects the first ranked candidate", () => {
    for (const roleId of ["review", "frontend", "quick", "research"]) {
      expect(selectFromPool({ ...base, roleId })?.modelId, roleId).toBe(rankPoolCandidates({ ...base, roleId })[0].modelId);
    }
  });

  it("picks an independent vendor for a peer deliverable and honours harnessOnly", () => {
    const author = selectFromPool({ ...base, roleId: "implementation", mode: "write" });
    expect(author).toBeDefined();
    const reviewer = selectFromPool({ ...base, roleId: "review", avoidVendors: new Set([author?.vendor ?? ""]) });
    expect(reviewer?.vendor).not.toBe(author?.vendor);
    expect(selectFromPool({ ...base, roleId: "review", harnessOnly: "claude" })?.model.harness).toBe("claude");
  });

  it("returns the same pick for peers that ask for the same role, mode, requires, vendors and complexity", () => {
    const memo = new PoolSelectionMemo({ config });
    const first = memo.select({ roleId: "review", mode: "readonly", requires: { shell: "none", read_scope: "cwd_only" } });
    const peer = memo.select({ roleId: "code_review", mode: "readonly", requires: { read_scope: "cwd_only", shell: "none" } });
    expect(first).toBeDefined();
    expect(peer).toBe(first);
    expect(memo.size).toBe(1);

    const author = memo.select({ roleId: "review", mode: "readonly" });
    const avoided = author?.vendor ?? "";
    const independent = memo.select({ roleId: "review", mode: "readonly", avoidVendors: new Set([avoided]) });
    expect(independent?.vendor).not.toBe(avoided);
    const sameVendors = memo.select({ roleId: "review", mode: "readonly", avoidVendors: new Set([avoided.toUpperCase()]) });
    expect(sameVendors).toBe(independent);
    memo.select({ roleId: "review", mode: "readonly", complexity: "fast" });
    memo.select({ roleId: "review", mode: "write" });
    expect(memo.size).toBe(5);
    // A cached miss stays a miss, and a full cache drops its oldest entry instead of growing.
    const empty = new PoolSelectionMemo({ config });
    expect(empty.select({ roleId: "review", mode: "readonly", harnessOnly: "no-such-harness" })).toBeUndefined();
    expect(empty.size).toBe(1);
    memo.clear();
    expect(memo.size).toBe(0);
  });

  it("bounds the memo", () => {
    const memo = new PoolSelectionMemo({ config });
    const roles = Object.keys(ROLES);
    for (const roleId of roles) for (const mode of ["readonly", "write"] as const) for (const complexity of ["fast", "standard", "deep"] as const) {
      memo.select({ roleId, mode, complexity });
    }
    expect(memo.size).toBeLessThanOrEqual(256);
    expect(memo.size).toBeGreaterThan(0);
  });
});
