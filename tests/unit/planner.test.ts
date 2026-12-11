import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import {
  MAX_AUTO_ADVANCE_SUBTASKS, MAX_CANDIDATES, PlanPreviewError, buildPlanPreview, delegationAvailability, findScopeViolations, matchesScope,
  normalizeScopePattern, scopesOverlap, suggestRuntimeAlternatives, validateScopePatterns, type PlanPreviewResult, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import { ROLES, inferVendorFamily, keywordsForRole } from "../../src/roles/registry.js";
import { PlanLedger, buildPersistedPlanRecord } from "../../src/runtime/plan-ledger.js";
import type { DriverKind, HarnessHealth } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");
const STALE_DATE = new Date("2027-06-01T00:00:00Z");

function loadConfig(now = FRESH_DATE): ConfigSnapshot {
  return new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => now }).load();
}

function health(harness: string, fields: Partial<HarnessHealth> = {}): HarnessHealth {
  return {
    harness,
    driver: harness as HarnessHealth["driver"],
    enabled: true,
    installed: true,
    auth_status: "ready",
    security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" },
    checked_at: FRESH_DATE.toISOString(),
    ...fields,
  };
}

function expectPlanError(run: () => unknown, code: string, messagePart: RegExp): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlanPreviewError);
    expect((error as PlanPreviewError).structured.code).toBe(code);
    expect((error as PlanPreviewError).message).toMatch(messagePart);
    return;
  }
  throw new Error("expected buildPlanPreview to throw");
}

it("matches UI as a word without matching letters inside unrelated words", () => {
  const matches = (note: string) => keywordsForRole("ui").some((pattern) => pattern.test(note));
  expect(matches("Build a UI")).toBe(true);
  for (const word of ["quick", "build", "requirements"]) expect(matches(word)).toBe(false);
});

describe("inferVendorFamily", () => {
  it.each([
    ["claude", "claude/opus", undefined, "anthropic"],
    ["codex", "gpt-6.2-sol", undefined, "openai"],
    ["dsh", "deepseek-v4-pro", undefined, "deepseek"],
    ["pi", "pi-deepseek-v4-pro", "opencode-go", "deepseek"],
    ["claude", "glm-5", undefined, "zhipu"],
    ["pi", "kimi-k3", "openrouter", "moonshot"],
    ["pi", "qwen3.8-max", undefined, "alibaba"],
    ["pi", "gemini-4-argon", undefined, "google"],
    ["pi", "MiniMax-M2", undefined, "minimax"],
    ["pi", "MiMo-V2", undefined, "xiaomi"],
    ["pi", "x-ai/grok-4", undefined, "xai"],
    ["pi", "custom-name", " DeepSeek-Official ", "deepseek"],
    ["pi", "custom-name", " Custom Vendor ", "custom vendor"],
  ] satisfies Array<[DriverKind, string, string | undefined, string]>)(
    "%s/%s uses the %s provider hint and resolves to %s",
    (driver, cli_model, cli_provider, vendor) => {
      expect(inferVendorFamily({ harness: driver, cli_model, cli_provider }, driver)).toBe(vendor);
    },
  );

  it.each([
    ["explicit vendor_family wins", "pi", { harness: "pi", cli_model: "claude-opus", vendor_family: " Custom-Lab " }, "custom-lab"],
    ["raw vendor prefix is kept", "claude", { harness: "claude", cli_model: "claude-opus-5-5" }, "anthropic"],
    ["meta via Muse", "muse", { harness: "muse", cli_model: "muse-spark-1.3" }, "meta"],
    ["meta via Llama", "opencode", { harness: "opencode", cli_model: "groq/llama-5-70b" }, "meta"],
    ["mistral via Devstral", "vibe", { harness: "vibe", cli_model: "devstral" }, "mistral"],
    ["mistral via the vibe harness", "vibe", { harness: "vibe", cli_model: "default" }, "mistral"],
    ["amazon via Nova", "opencode", { harness: "opencode", cli_model: "amazon-bedrock/nova-pro" }, "amazon"],
    ["google via Antigravity", "antigravity", { harness: "antigravity", cli_model: "gemini-4-neon" }, "google"],
    ["google via the agy- prefix", "antigravity", { harness: "agy-custom", cli_model: "default" }, "google"],
    ["google via Gemini CLI native vendor", "gemini", { harness: "my-gemini", cli_model: "default" }, "google"],
    ["xai via Grok Build", "grok", { harness: "grok", cli_model: "grok-4.7" }, "xai"],
    ["xai via the grok native vendor", "grok", { harness: "build-box", cli_model: "default" }, "xai"],
    ["driver prefix on a custom harness id", "pi", { harness: "kimi-cli", cli_model: "default" }, "moonshot"],
  ] satisfies Array<[string, DriverKind, Parameters<typeof inferVendorFamily>[0], string]>)("%s", (_name, driver, model, vendor) => {
    expect(inferVendorFamily(model, driver)).toBe(vendor);
  });
});

describe("buildPlanPreview", () => {
  const config = loadConfig();

  it.each([undefined, "", "   "])("routes through the model pool whatever the retired preset argument is (%j)", (preset) => {
    const result = buildPlanPreview({
      config,
      preset,
      subtasks: [
        { id: "a", title: "Design", task_type: "architecture" },
        { id: "b", title: "Review", task_type: "review" },
      ],
    });
    expect(result).not.toHaveProperty("preset");
    expect(result.plan_id).toMatch(/^plan_[0-9a-f]{12}$/);
    expect(result.items[0]).toMatchObject({
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      mode: "readonly",
      isolation: "shared",
      selection_source: "pool",
    });
    expect(result.items[1]).toMatchObject({ harness: "codex", model: "gpt-6.2-sol", security_guarantee: "os_sandbox", selection_source: "pool" });
    expect(result.config_revision).toBe(config.revision);
    expect(result.deprecations).toEqual(preset === undefined ? undefined : [{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }]);
  });

  it("uses Russian only when requested and lets tool input override the configured locale", () => {
    const input = {
      config,
      subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
      healthByHarness: { claude: health("claude", { auth_status: "unauthenticated" }) },
    };
    const configured = { ...input, config: { ...config, defaults: { ...config.defaults, locale: "ru" as const } } };
    for (const plan of [buildPlanPreview({ ...input, locale: "ru" }), buildPlanPreview(configured)]) {
      expect(plan.markdown_table.split("\n")[0]).toBe("| # | Подзадача | Харнесс / Модель | Effort | Режим | Изоляция | Тир / Цена | Песочница | Плюсы и риски |");
      expect(plan.warnings).toContain("#1: харнесс claude не авторизован");
      expect(plan.items[0].alternatives[0].reason).toMatch(/[а-я]/);
    }
    expect(buildPlanPreview({ ...configured, locale: "en" }).warnings).toContain("#1: harness claude is not authenticated");
  });

  it("generates unique plan ids", () => {
    const subtasks = [{ id: "a", title: "x", task_type: "review" }];
    expect(buildPlanPreview({ config, subtasks }).plan_id).not.toBe(buildPlanPreview({ config, subtasks }).plan_id);
  });

  it.each([
    [" Planning ", "architecture", "readonly"],
    ["test_implementation", "testing", "write"],
    ["sql_data", "data_sql", "readonly"],
    ["docs", "writing", "write"],
  ] as const)("routes %s through the pool exactly like the canonical %s role", (alias, canonical, mode) => {
    const [aliased] = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Alias", task_type: alias }] }).items;
    const [direct] = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Alias", task_type: canonical }] }).items;
    expect(aliased).toMatchObject({
      harness: direct.harness, model: direct.model, effort: direct.effort, task_type: alias, mode, selection_source: "pool",
    });
  });

  it("resolves an alias role to the canonical role a plan route is keyed by", () => {
    const [direct] = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Design", task_type: "planning" }] }).items;
    const [routed] = buildPlanPreview({
      config, routes: { architecture: { model: "gpt-6.2-sol" } }, subtasks: [{ id: "a", title: "Design", task_type: "planning" }],
    }).items;
    expect(direct).toMatchObject({ selection_source: "pool", mode: "readonly" });
    expect(routed).toMatchObject({ model: "gpt-6.2-sol", selection_source: "route", mode: "readonly" });
  });

  it.each([
    ["gpt-6.2-sol", "gpt-6.2-sol", "review", "openai"],
    ["deepseek-v4-pro", "pi-deepseek-v4-pro", "security_review", "deepseek"],
    ["pi-deepseek-v4-pro", "deepseek-v4-pro", "second_opinion", "deepseek"],
  ])("warns on self-review by %s and %s", (author, reviewer, role, vendor) => {
    const result = buildPlanPreview({
      config,
      subtasks: [
        { id: "review", title: "Review", task_type: role, override: { model: reviewer } },
        { id: "impl", title: "Implement", task_type: "backend", override: { model: author } },
      ],
    });
    const warning = `self-review — same vendor (${vendor}) as change author; pick another harness/vendor for independent review`;
    expect(result.items[0].warnings).toContain(warning);
    expect(result.warnings).toContain(`#1: ${warning}`);
    expect(result.markdown_table).toContain("⚠ self-review");
  });

  // Consultation advisors are advisor roles (architecture, second_opinion, security, root_cause); research rows are not.
  const advisors: PlanSubtaskInput[] = [
    { id: "first", title: "Design advice", task_type: "architecture", override: { model: "deepseek-v4-pro" } },
    { id: "second", title: "Check design", task_type: "second_opinion", override: { model: "pi-deepseek-v4-pro" } },
  ];

  it.each([
    [undefined, undefined, /all advisors resolve to one vendor \(deepseek\)/],
    ["ru", undefined, /все советники от одного вендора \(deepseek\)/],
    [undefined, "deepseek", /same vendor \(deepseek\) as the host agent/],
    ["ru", "deepseek", /того же вендора \(deepseek\), что и главный агент/],
  ] as const)("warns design advisors about vendor concentration (locale %s, host %s)", (locale, host_vendor, warning) => {
    const plan = buildPlanPreview({ config, intent: "design_consult", host_vendor, locale, subtasks: advisors });
    expect(plan.warnings).toContainEqual(expect.stringMatching(warning));
    for (const item of plan.items) {
      expect(item.warnings).toContainEqual(expect.stringMatching(warning));
      expect(item.alternatives.length).toBeGreaterThan(0);
      for (const { model, harness } of item.alternatives) {
        expect(inferVendorFamily(config.models[model], config.harnesses[harness].driver)).not.toBe("deepseek");
      }
    }
  });

  it("omits consult warnings for ordinary readonly research and for a mixed-vendor consultation", () => {
    const general = buildPlanPreview({ config, subtasks: advisors, intent: "general", host_vendor: "deepseek" });
    const diverse = buildPlanPreview({ config, intent: "design_consult", host_vendor: "anthropic",
      subtasks: [advisors[0], { ...advisors[1], override: { model: "gpt-6.2-sol" } }] });
    for (const plan of [general, diverse]) {
      expect(plan.warnings.join(" ")).not.toContain("design consultation");
    }
  });

  const consultPair: PlanSubtaskInput[] = [
    { id: "arch", title: "Architecture", task_type: "architecture", override: { model: "deepseek-v4-pro" } },
    { id: "second", title: "Second opinion", task_type: "second_opinion", override: { model: "pi-deepseek-v4-pro" } },
  ];

  it("treats architecture + second_opinion as a consultation only when intent is omitted, never for an explicit general", () => {
    const consultation = /design consultation/;
    const omitted = buildPlanPreview({ config, subtasks: consultPair });
    expect(omitted.warnings.join(" ")).toMatch(consultation);
    const general = buildPlanPreview({ config, subtasks: consultPair, intent: "general", host_vendor: "deepseek" });
    expect(general.warnings.join(" ")).not.toMatch(consultation);
  });

  it("warns on each advisor matching the host vendor even when another advisor differs, and on write-only consultations", () => {
    const plan = buildPlanPreview({ config, intent: "design_consult", host_vendor: "deepseek",
      subtasks: [consultPair[0], { ...consultPair[1], override: { model: "gpt-6.2-sol" } }] });
    expect(plan.items[0].warnings).toContainEqual(expect.stringMatching(/same vendor \(deepseek\) as the host agent/));
    expect(plan.items[1].warnings.join(" ")).not.toContain("design consultation");

    const noAdvisors = buildPlanPreview({ config, intent: "design_consult",
      subtasks: [{ id: "impl", title: "Implement", task_type: "implementation", mode: "write" }] });
    expect(noAdvisors.warnings).toContainEqual(expect.stringMatching(/design consultation expects readonly advisory subtasks/));
    const general = buildPlanPreview({ config,
      subtasks: [{ id: "impl", title: "Implement", task_type: "implementation", mode: "write" }] });
    expect(general.warnings.join(" ")).not.toContain("design consultation");
  });

  it("offers installed, authenticated alternatives before missing ones", () => {
    const healthByHarness = Object.fromEntries(Object.keys(config.harnesses).map((id) => [id, health(id, { installed: false })]));
    healthByHarness.claude = health("claude");
    healthByHarness.gemini = health("gemini");
    const plan = buildPlanPreview({ config, healthByHarness,
      subtasks: [{ id: "a", title: "Design", task_type: "architecture", override: { model: "claude-sonnet-5-5" } }] });
    const harnesses = plan.items[0].alternatives.map((alternative) => alternative.harness);
    expect(harnesses).toContain("gemini");
    expect(harnesses).not.toContain("antigravity");
    expect(harnesses.every((id) => ["claude", "gemini"].includes(id))).toBe(true);
  });

  it("prioritizes review alternatives from vendors outside the author's and reviewer's families", () => {
    const result = buildPlanPreview({
      config,
      subtasks: [
        { id: "impl", title: "Implement", task_type: "implementation", override: { model: "deepseek-v4-pro" } },
        { id: "review", title: "Review", task_type: "review", override: { model: "gpt-6.2-sol" } },
      ],
    });
    const review = result.items[1];
    expect(review.warnings.join("\n")).not.toContain("self-review");
    expect(review.alternatives).toHaveLength(2);
    for (const alternative of review.alternatives) {
      expect(alternative.model).not.toMatch(/gpt|deepseek/);
    }
  });

  it("treats explicit writes as authors and excludes the reviewer itself from the warning", () => {
    const review = {
      id: "review", title: "Review and annotate", task_type: "review", mode: "write", override: { model: "gpt-6.2-sol" },
    } satisfies PlanSubtaskInput;
    const single = buildPlanPreview({ config, subtasks: [review] });
    expect(single.items[0].warnings.join("\n")).not.toContain("self-review");

    const result = buildPlanPreview({
      config,
      subtasks: [review, {
        id: "custom", title: "Edit", task_type: "custom_role", mode: "write", override: { model: "gpt-6.2-sol" },
      }],
    });
    expect(result.items[0].warnings.join("\n")).toContain("self-review");
  });

  /** Preset ids the catalog used to ship; callers may still send them, and the planner routes through none of them. */
  const BUILTIN_PRESET_IDS = [
    "balanced", "max-quality", "budget", "open-weights", "ui-sprint", "security-audit", "deep-refactor", "fast-sprint",
  ];
  const allRoleSubtasks = Object.keys(ROLES).map((role) => ({ id: role, title: role, task_type: role }));

  it("resolves the built-in catalog without any preset table", () => {
    expect(config).not.toHaveProperty("presets");
    expect(config.defaults).not.toHaveProperty("default_preset");
    expect(config.defaults).not.toHaveProperty("auto_presets");
    expect(config.config_deprecations).toEqual([]);
  });

  it("routes all 25 canonical roles through the pool with a supported effort and no blocked row", () => {
    const result = buildPlanPreview({ config, subtasks: allRoleSubtasks });
    expect(result.items).toHaveLength(25);
    expect(result.items.filter((item) => item.mode === "readonly")).toHaveLength(15);
    expect(result.items.filter((item) => item.mode === "write")).toHaveLength(10);
    expect(result.launchable).toBe(true);
    for (const item of result.items) {
      expect(item.selection_source, item.task_type).toBe("pool");
      expect(item.blocked_reason, item.task_type).toBeUndefined();
      expect(config.models[item.model].efforts, item.task_type).toContain(item.effort);
    }
  });

  it.each(BUILTIN_PRESET_IDS)("ignores the legacy %s preset: routing is identical to the pool's", (preset) => {
    const baseline = buildPlanPreview({ config, subtasks: allRoleSubtasks });
    const legacy = buildPlanPreview({ config, subtasks: allRoleSubtasks, preset });
    const route = (item: PlanPreviewResult["items"][number]) => [item.task_type, item.harness, item.model, item.effort, item.selection_source];
    expect(legacy.items.map(route)).toEqual(baseline.items.map(route));
    expect(legacy.deprecations).toEqual([{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }]);
    expect(baseline.deprecations).toBeUndefined();
    expect(legacy.items.some((item) => (item.selection_source as string) === "preset")).toBe(false);
  });

  it("accepts any legacy preset value, known or unknown, without a PLAN_NOT_FOUND", () => {
    const subtasks = [{ id: "a", title: "x", task_type: "review" }];
    const baseline = buildPlanPreview({ config, subtasks }).items[0];
    for (const preset of ["nope", "budget", "auto"]) {
      const plan = buildPlanPreview({ config, preset, subtasks });
      expect(plan.items[0]).toMatchObject({ model: baseline.model, effort: baseline.effort, selection_source: "pool" });
      expect(plan.deprecations).toEqual([{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }]);
    }
  });

  it("reports a retired include_preset_roles beside preset, in declaration order, and routes identically", () => {
    const subtasks = [{ id: "a", title: "x", task_type: "review" }];
    const baseline = buildPlanPreview({ config, subtasks }).items[0];
    const alone = buildPlanPreview({ config, subtasks, include_preset_roles: false });
    expect(alone.deprecations).toEqual([{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["include_preset_roles"] }]);
    expect(alone.items[0]).toMatchObject({ model: baseline.model, effort: baseline.effort, selection_source: "pool" });
    const both = buildPlanPreview({ config, subtasks, preset: "budget", include_preset_roles: true });
    expect(both.deprecations).toEqual([{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset", "include_preset_roles"] }]);
  });

  it("applies explicit overrides, resolves aliases, and keeps the user's choice", () => {
    const result = buildPlanPreview({
      config,
      healthByHarness: { claude: health("claude", { auth_status: "unauthenticated" }) },
      subtasks: [
        { id: "a", title: "Review", task_type: "review", override: { model: "claude-sonnet", effort: "low" } },
        { id: "b", title: "Impl", task_type: "implementation", override: { harness: "codex" } },
        { id: "c", title: "Arch", task_type: "architecture", override: { effort: "max" } },
      ],
    });
    expect(result.items[0]).toMatchObject({ model: "claude-sonnet-5-5", harness: "claude", effort: "low", selection_source: "override" });
    expect(result.items[0].warnings).toContain("harness claude is not authenticated");
    expect(result.items[1]).toMatchObject({ harness: "codex", selection_source: "override" });
    expect(result.items[2]).toMatchObject({ model: "claude-opus-5-5", effort: "max", selection_source: "override" });
  });

  it("ranks a harness that is not installed behind an installed one, so the pool picks the installed candidate", () => {
    const result = buildPlanPreview({
      config,
      healthByHarness: { claude: health("claude", { installed: false }), codex: health("codex") },
      subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
    });
    expect(result.items[0]).toMatchObject({ harness: "codex", selection_source: "pool", harness_installed: true });
    // The pool never offers the unavailable harness first, so there is nothing to warn about or replace.
    expect(result.items[0].warnings).toEqual([]);
    expect(config.models[result.items[0].model].efforts).toContain(result.items[0].effort);
  });

  it.each([undefined, "ru"] as const)("ranks an unauthenticated harness behind a ready one (locale %s)", (locale) => {
    const plan = buildPlanPreview({
      config, locale, subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
      healthByHarness: { claude: health("claude", { auth_status: "unauthenticated" }), codex: health("codex") },
    });
    expect(plan.items[0]).toMatchObject({ harness: "codex", harness_installed: true, harness_auth_status: "ready", selection_source: "pool" });
    expect(plan.items[0].warnings).toEqual([]);
  });

  it("still shows the best pool candidate with a warning when no installed alternative exists", () => {
    const result = buildPlanPreview({
      config,
      healthByHarness: { claude: health("claude", { installed: false }) },
      subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
    });
    expect(result.items[0]).toMatchObject({ harness: "claude", model: "claude-opus-5-5", selection_source: "pool" });
    expect(result.items[0].warnings).toContain("harness claude is not installed");
  });

  it("never runs readonly work on a driver without a readonly guarantee", () => {
    const fxHealth = health("fx", { security_guarantees: { readonly: "unsandboxed", write: "unsandboxed" } });
    const allDown = Object.fromEntries(Object.keys(config.harnesses).map((id) => [id, health(id, { installed: false })]));
    const healthByHarness = { ...allDown, fx: fxHealth };
    const readonly = (override: PlanSubtaskInput["override"]) => () => buildPlanPreview({
      config, healthByHarness, subtasks: [{ id: "r", title: "Review", task_type: "review", mode: "readonly", override }],
    });

    expectPlanError(readonly({ model: "fx-default" }), "SANDBOX_POLICY_VIOLATION", /cannot guarantee safe readonly/);
    expectPlanError(readonly({ harness: "fx" }), "SANDBOX_POLICY_VIOLATION", /cannot guarantee safe readonly/);

    // fx is the only installed harness, yet catalog matching still skips it for readonly roles.
    const readonlyRoles = Object.values(ROLES).filter((role) => role.defaultMode === "readonly");
    const plan = buildPlanPreview({
      config, healthByHarness, subtasks: readonlyRoles.map((role) => ({ id: role.id, title: role.id, task_type: role.id })),
    });
    for (const item of plan.items) {
      expect(item.harness).not.toBe("fx");
      expect(item.alternatives.map((alternative) => alternative.harness)).not.toContain("fx");
    }

    const write = buildPlanPreview({
      config, healthByHarness, subtasks: [{ id: "w", title: "Impl", task_type: "implementation", override: { model: "fx-default" } }],
    });
    expect(write.items[0]).toMatchObject({ harness: "fx", mode: "write", security_guarantee: "unsandboxed" });
  });

  it("warns when an experimental driver is selected and not for verified drivers", () => {
    const result = buildPlanPreview({
      config,
      subtasks: [
        { id: "a", title: "Impl", task_type: "implementation", override: { model: "cursor-auto" } },
        { id: "b", title: "Arch", task_type: "architecture", override: { model: "claude-opus-5-5" } },
      ],
    });
    const warning = "experimental — experimental adapter cursor, check the flags in your local CLI version";
    expect(result.items[0].warnings).toContain(warning);
    expect(result.items[1].warnings.some((entry) => entry.startsWith("experimental"))).toBe(false);
    expect(result.markdown_table).toContain("⚠ experimental");
  });

  it("prefers a verified driver over an experimental one with equal fit", () => {
    const tied = structuredClone(config);
    for (const model of Object.values(tied.models)) model.enabled = false;
    const card = { ...tied.models["cursor-auto"], best_for: [], avoid_for: [], tier: "standard" as const, cost_tier: "medium" as const, enabled: true };
    tied.models["cursor-auto"] = { ...card, harness: "cursor" };
    tied.models["opencode-default"] = { ...card, harness: "opencode" };
    const result = buildPlanPreview({
      config: tied, subtasks: [{ id: "a", title: "x", task_type: "custom_role", mode: "write" }],
    });
    expect(result.items[0]).toMatchObject({ model: "opencode-default", selection_source: "pool" });
  });

  it("rejects invalid overrides without silent fallback", () => {
    const run = (override: PlanSubtaskInput["override"]) => () =>
      buildPlanPreview({ config, subtasks: [{ id: "s1", title: "x", task_type: "review", override }] });

    expectPlanError(run({ model: "no-such-model" }), "MODEL_UNSUPPORTED", /unknown model/);
    expectPlanError(run({ harness: "nope" }), "HARNESS_UNAVAILABLE", /unknown harness/);
    expectPlanError(run({ model: "claude-haiku-5-5", effort: "max" }), "MODEL_UNSUPPORTED", /effort "max" is not supported/);
    expectPlanError(run({ model: "gpt-6.2-sol", harness: "claude" }), "MODEL_UNSUPPORTED", /belongs to harness "codex"/);

    const disabled = structuredClone(config);
    disabled.models["gpt-6-luna"].enabled = false;
    expectPlanError(() => buildPlanPreview({
      config: disabled,
      subtasks: [{ id: "s1", title: "x", task_type: "quick", override: { model: "gpt-6-luna" } }],
    }), "MODEL_UNSUPPORTED", /disabled/);
  });

  it("rejects empty plans and duplicate subtask ids", () => {
    expectPlanError(() => buildPlanPreview({ config, subtasks: [] }), "PLAN_REQUIRED", /at least one subtask/);
    expectPlanError(() => buildPlanPreview({
      config,
      subtasks: [{ id: "x", title: "a", task_type: "review" }, { id: "x", title: "b", task_type: "review" }],
    }), "PLAN_REQUIRED", /Duplicate/);
  });

  it("recommends worktree isolation for parallel writes", () => {
    const result = buildPlanPreview({
      config,
      subtasks: [
        { id: "a", title: "Backend", task_type: "implementation" },
        { id: "b", title: "UI", task_type: "ui" },
        { id: "c", title: "Review", task_type: "review" },
      ],
    });
    expect(result.parallel_write_detected).toBe(true);
    expect(result.items.map((item) => [item.mode, item.isolation])).toEqual([
      ["write", "worktree"],
      ["write", "worktree"],
      ["readonly", "shared"],
    ]);
  });

  it("does not flag a single write subtask as parallel", () => {
    const result = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Impl", task_type: "implementation" }] });
    expect(result.parallel_write_detected).toBe(false);
    expect(result.items[0]).toMatchObject({ mode: "write", isolation: "shared", recommended_isolation: "shared" });
  });

  it("warns when the user explicitly requests shared isolation for parallel writes", () => {
    const result = buildPlanPreview({
      config,
      subtasks: [
        { id: "a", title: "One", task_type: "implementation", isolation: "shared" },
        { id: "b", title: "Two", task_type: "implementation", isolation: "shared" },
      ],
    });
    expect(result.items[0]).toMatchObject({ isolation: "shared", recommended_isolation: "worktree", isolation_source: "user" });
    expect(result.items[0].warnings.some((warning) => warning.includes("parallel shared write"))).toBe(true);
    expect(result.warnings.some((warning) => /#1, #2 write in parallel in shared mode/.test(warning))).toBe(true);
  });

  it("emits premium, unsandboxed, stale and dirty-tree warnings", () => {
    const stale = loadConfig(STALE_DATE);
    stale.models["claude-opus-5-5"].cost_tier = "premium";
    const result = buildPlanPreview({
      config: stale,
      cwdDirty: true,
      subtasks: [
        { id: "a", title: "Impl", task_type: "implementation", override: { model: "cursor-auto" } },
        { id: "b", title: "UI", task_type: "ui" },
        { id: "c", title: "Arch", task_type: "architecture", override: { model: "claude-opus-5-5" } },
      ],
    });
    const [impl, , arch] = result.items;
    expect(impl.security_guarantee).toBe("unsandboxed");
    expect(impl.warnings).toEqual(expect.arrayContaining([
      "unsandboxed — write without OS sandbox",
      expect.stringMatching(/^stale/),
      expect.stringMatching(/^dirty git tree/),
    ]));
    expect(arch.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^premium/)]));
    expect(arch.warnings.some((warning) => warning.startsWith("dirty git tree"))).toBe(false);
    expect(result.warnings.some((warning) => warning.startsWith("#3: premium"))).toBe(true);
  });

  it("ranks the pool by the model cards' tier for a verdict role", () => {
    const result = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Audit", task_type: "security" }] });
    expect(result.items[0].selection_source).toBe("pool");
    expect(result.items[0].mode).toBe("readonly");
    expect(result.items[0].tier).toBe("deep");
  });

  it("prefers ready harnesses for catalog matches when health is provided", () => {
    const allDown = Object.fromEntries(Object.keys(config.harnesses).map((id) => [id, health(id, { installed: false })]));
    const result = buildPlanPreview({
      config,
      healthByHarness: { ...allDown, dsh: health("dsh") },
      subtasks: [{ id: "a", title: "Audit", task_type: "security" }],
    });
    expect(result.items[0].harness).toBe("dsh");
  });

  it("offers up to two alternatives that differ from the chosen model", () => {
    const result = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Review", task_type: "review" }] });
    const { alternatives, model } = result.items[0];
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives.length).toBeLessThanOrEqual(2);
    for (const alternative of alternatives) {
      expect(alternative.model).not.toBe(model);
      expect(config.models[alternative.model].efforts).toContain(alternative.effort);
      expect(alternative.reason).not.toBe("");
    }
  });

  it("renders the documented 9-column markdown preview table", () => {
    const result = buildPlanPreview({
      config,
      subtasks: [{ id: "a", title: "Fix | pipe", task_type: "implementation" }],
    });
    const lines = result.markdown_table.split("\n");
    expect(lines[0]).toBe("| # | Subtask | Harness / Model | Effort | Mode | Isolation | Tier / Cost | Sandbox | Pros & Risks |");
    expect(lines[1]).toBe("|---|-----------|------------------|--------|-------|----------|------------|-----------|---------------|");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("Fix \\| pipe");
    expect(lines[2]).toContain("| claude / claude-sonnet-5-5 | high | write | shared | standard / medium | tool_allowlist |");
    const unescapedPipes = lines[2].replace(/\\\|/g, "").split("|").length - 1;
    expect(unescapedPipes).toBe(10);
  });

  it("handles prototype-name task_type and enforces allow_unsandboxed_write = false", () => {
    const safeProto = buildPlanPreview({
      config,
      subtasks: [{ id: "p", title: "Proto key", task_type: "constructor" }],
    });
    expect(safeProto.items).toHaveLength(1);

    const lockedConfig = { ...config, defaults: { ...config.defaults, allow_unsandboxed_write: false } };
    const budgetPlan = buildPlanPreview({
      config: lockedConfig,
      preset: "budget",
      subtasks: [{ id: "imp", title: "Write code", task_type: "implementation" }],
    });
    expect(budgetPlan.items[0].security_guarantee).not.toBe("unsandboxed");
    expect(budgetPlan.items[0].alternatives.every((alt) => config.harnesses[alt.harness].driver !== "pi")).toBe(true);

    expect(() => buildPlanPreview({
      config: lockedConfig,
      subtasks: [{ id: "imp", title: "Force Pi", task_type: "implementation", mode: "write", override: { model: "pi-qwen3.8-max" } }],
    })).toThrow(/allow_unsandboxed_write/);
  });
});

describe("delegation availability", () => {
  const models = ["claude-opus-5-5", "gpt-6.2-sol", "deepseek-v4-pro", "agy-gemini-4-argon"];
  const missing = health("claude", { installed: false });
  const unauthenticated = health("codex", { auth_status: "unauthenticated" });
  const cooldown = { harness: "dsh", scope: "harness", code: "QUOTA_EXCEEDED", raw_error: "out of credits",
    failed_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z" } as const;

  function configWithModels(enabled: readonly string[] = models): ConfigSnapshot {
    const config = loadConfig();
    for (const [id, model] of Object.entries(config.models)) model.enabled = enabled.includes(id);
    return config;
  }

  it("is available when an enabled model has an installed and ready harness", () => {
    expect(delegationAvailability({
      config: configWithModels(models.slice(0, 2)),
      healthByHarness: { claude: missing, codex: health("codex") },
    })).toEqual({
      state: "available", usable_count: 1, unknown_count: 0, total_enabled_count: 2,
      blocked_by_harness: { claude: "not_installed" }, retryable: false,
    });
  });

  it("keeps availability unknown before any health probes have run", () => {
    expect(delegationAvailability({ config: configWithModels() })).toEqual({
      state: "unknown", usable_count: 0, unknown_count: 4, total_enabled_count: 4,
      blocked_by_harness: {}, retryable: false,
    });
  });

  it("keeps availability unknown when a blocked model and an unprobed model remain", () => {
    expect(delegationAvailability({
      config: configWithModels(models.slice(0, 2)), healthByHarness: { claude: missing },
    })).toEqual({
      state: "unknown", usable_count: 0, unknown_count: 1, total_enabled_count: 2,
      blocked_by_harness: { claude: "not_installed" }, retryable: false,
    });
  });

  it("reports all blocked harnesses without a retry time when a cooldown is only one of the blockers", () => {
    expect(delegationAvailability({
      config: configWithModels(),
      healthByHarness: { claude: missing, codex: unauthenticated, dsh: health("dsh"), antigravity: health("antigravity") },
      runtimeDegradations: [cooldown],
      excludeHarnesses: ["antigravity"],
    })).toEqual({
      state: "exhausted", usable_count: 0, unknown_count: 0, total_enabled_count: 4, retryable: false,
      blocked_by_harness: { claude: "not_installed", codex: "unauthenticated", dsh: "cooldown", antigravity: "excluded" },
    });
  });

  it("reports when the first model becomes usable again if all blocks are cooldowns", () => {
    expect(delegationAvailability({
      config: configWithModels(models.slice(0, 2)),
      healthByHarness: { claude: health("claude"), codex: health("codex") },
      runtimeDegradations: [
        { ...cooldown, harness: "claude" },
        { ...cooldown, harness: "claude", scope: "model", model: models[0], expires_at: "2099-01-03T00:00:00Z" },
        { ...cooldown, harness: "codex", expires_at: "2099-01-02T00:00:00Z" },
      ],
    })).toEqual({
      state: "exhausted", usable_count: 0, unknown_count: 0, total_enabled_count: 2,
      blocked_by_harness: { claude: "cooldown", codex: "cooldown" },
      earliest_retry_at: "2099-01-02T00:00:00.000Z", retryable: true,
    });
  });

  it("treats an inconclusive probe as unknown, never as a confirmed missing harness", () => {
    const inconclusive = health("claude", { installed: false, probe_inconclusive: true, note: "Probe failed: spawn EAGAIN" });
    expect(delegationAvailability({
      config: configWithModels(models.slice(0, 1)), healthByHarness: { claude: inconclusive },
    })).toEqual({
      state: "unknown", usable_count: 0, unknown_count: 1, total_enabled_count: 1, blocked_by_harness: {}, retryable: false,
    });
    const plan = buildPlanPreview({
      config: configWithModels(models.slice(0, 1)), healthByHarness: { claude: inconclusive },
      subtasks: [{ id: "review", title: "Review changes", task_type: "review" }],
    });
    expect(plan).toMatchObject({ launchable: true, delegation_status: "unknown" });
  });

  it("reports a confirmed unauthenticated or missing harness ahead of its cooldown, without a retry time", () => {
    const both = { ...cooldown, harness: "codex" };
    expect(delegationAvailability({
      config: configWithModels(models.slice(1, 2)), healthByHarness: { codex: unauthenticated }, runtimeDegradations: [both],
    })).toEqual({
      state: "exhausted", usable_count: 0, unknown_count: 0, total_enabled_count: 1,
      blocked_by_harness: { codex: "unauthenticated" }, retryable: false,
    });
    expect(delegationAvailability({
      config: configWithModels(models.slice(1, 2)), healthByHarness: { codex: health("codex", { installed: false }) },
      runtimeDegradations: [both],
    })).toMatchObject({ state: "exhausted", blocked_by_harness: { codex: "not_installed" }, retryable: false });
  });

  it("keeps a plan launchable when an explicit override targets a healthy harness that exclude_harnesses lists", () => {
    const config = configWithModels(models.slice(0, 2));
    const healthByHarness = { claude: health("claude"), codex: health("codex") };
    const subtasks = (override: { harness?: string; model?: string }) =>
      [{ id: "review", title: "Review changes", task_type: "review", override }];
    for (const override of [{ harness: "codex" }, { model: "gpt-6.2-sol" }]) {
      const plan = buildPlanPreview({ config, healthByHarness, excludeHarnesses: ["claude", "codex"], subtasks: subtasks(override) });
      expect(plan).toMatchObject({ launchable: true, delegation_status: "available" });
      expect(plan.items[0]).toMatchObject({ harness: "codex", selection_source: "override" });
    }
    // Without an override the same exclusions leave nothing to delegate to.
    expect(() => buildPlanPreview({ config, healthByHarness, excludeHarnesses: ["claude", "codex"], subtasks: subtasks({}) }))
      .toThrow(expect.objectContaining({ structured: expect.objectContaining({ code: "DELEGATION_UNAVAILABLE" }) }));
    // The overrides that earned the bypass are echoed so a saved plan can keep honouring them after a timeout.
    expect(buildPlanPreview({ config, healthByHarness, excludeHarnesses: ["claude", "codex"], subtasks: subtasks({ harness: "codex" }) }))
      .toMatchObject({ explicit_harnesses: ["codex"] });
    const modelPlan = buildPlanPreview({
      config, healthByHarness, excludeHarnesses: ["claude", "codex"],
      subtasks: [...subtasks({ model: "gpt-6.2-sol" }), { id: "again", title: "Again", task_type: "review", override: { model: "gpt-6.2-sol" } }],
    });
    expect(modelPlan.explicit_models).toEqual(["gpt-6.2-sol"]);
    expect(modelPlan).not.toHaveProperty("explicit_harnesses");
    expect(buildPlanPreview({ config, healthByHarness, subtasks: subtasks({}) })).not.toHaveProperty("explicit_models");
    // An override on a cooling-down harness is not rescued by the bypass.
    expect(buildPlanPreview({
      config, healthByHarness, excludeHarnesses: ["claude"], runtimeDegradations: [{ ...cooldown, harness: "codex" }],
      subtasks: subtasks({ harness: "codex" }),
    })).toMatchObject({ launchable: false, delegation_status: "exhausted" });
  });

  it.each([
    ["en", /STOP all main work, do not run these subtasks yourself, and notify the user/],
    ["ru", /ОСТАНОВИТЕ всю основную работу, не выполняйте эти подзадачи сами и сообщите пользователю/],
  ] as const)("returns an unlaunchable preview with a hard-stop warning in %s", (locale, warning) => {
    const plan = buildPlanPreview({
      locale, config: configWithModels(models.slice(0, 2)),
      healthByHarness: { claude: missing, codex: unauthenticated },
      subtasks: [{ id: "review", title: "Review changes", task_type: "review" }],
    });
    expect(plan).toMatchObject({
      launchable: false, delegation_status: "exhausted", blocked_reason: "DELEGATION_UNAVAILABLE",
      blocked_by_harness: { claude: "not_installed", codex: "unauthenticated" },
    });
    expect(plan.warnings.find((entry) => entry.startsWith("DELEGATION_UNAVAILABLE"))).toMatch(warning);
  });
});

describe("failover routing", () => {
  const subtask = { id: "a", title: "Architecture", task_type: "architecture" };
  const ready = { claude: health("claude"), codex: health("codex") };
  const quota = { harness: "claude", scope: "harness", code: "QUOTA_EXCEEDED", raw_error: "out of credits",
    failed_at: new Date().toISOString(), expires_at: "2099-01-01T00:00:00Z" } as const;

  it("does not offer runtime alternatives for TIMEOUT even when another harness is ready", () => {
    const input = { config: loadConfig(), healthByHarness: ready, failedHarness: "claude",
      failedModel: "claude-opus-5-5", mode: "readonly", failureScope: "harness" } as const;
    expect(suggestRuntimeAlternatives({ ...input, errorCode: "QUOTA_EXCEEDED" }))
      .toContainEqual(expect.objectContaining({ harness: "codex" }));
    expect(suggestRuntimeAlternatives({ ...input, errorCode: "TIMEOUT" })).toEqual([]);
  });

  it("skips excluded harnesses and models in selections and alternatives, honoring explicit overrides", () => {
    const config = loadConfig();
    const options = { config, healthByHarness: ready, subtasks: [subtask], excludeHarnesses: ["claude"], excludeModels: ["gpt-6.2-astra"] };
    const [chosen] = buildPlanPreview(options).items;
    expect(chosen.harness).toBe("codex");
    for (const item of [chosen, ...chosen.alternatives]) {
      expect(item.harness).not.toBe("claude");
      expect(item.model).not.toBe("gpt-6.2-astra");
    }
    expect(buildPlanPreview({ ...options, subtasks: [{ ...subtask, override: { model: "claude-opus-5-5" } }] })
      .items[0].model).toBe("claude-opus-5-5");
    expect(buildPlanPreview({ config, healthByHarness: ready, subtasks: [subtask], excludeModels: ["claude-opus-5-5"] })
      .items[0].model).not.toBe("claude-opus-5-5");
  });

  it.each([["en", "recently failed in this session"], ["ru", "недавно упал в этой сессии"]] as const)(
    "routes the pool around active quota cooldowns, and warns only for an explicit route kept despite one, in %s", (locale, warning) => {
      const input = { locale, config: loadConfig(), healthByHarness: ready, subtasks: [subtask] };
      const [chosen] = buildPlanPreview({ ...input, runtimeDegradations: [quota] }).items;
      expect(chosen).toMatchObject({ harness: "codex", selection_source: "pool" });
      expect(chosen.warnings.join(" ")).not.toContain(warning);
      expect(buildPlanPreview({ ...input, runtimeDegradations: [{ ...quota, expires_at: "2000-01-01T00:00:00Z" }] })
        .items[0].harness).toBe("claude");
      // An explicit model is never replaced: it is kept, and the row says it was selected despite the cooldown.
      const [pinned] = buildPlanPreview({ ...input, subtasks: [{ ...subtask, override: { model: "claude-opus-5-5" } }], runtimeDegradations: [quota] }).items;
      expect(pinned).toMatchObject({ harness: "claude", selection_source: "override" });
      expect(pinned.warnings.join(" ")).toContain(warning + " (QUOTA_EXCEEDED: out of credits)");
    });

  it("honors the saved plan's excluded harnesses and models in runtime alternatives", () => {
    const config = loadConfig();
    const eligible = ["gpt-6.2-astra", "gpt-6.2-sol", "deepseek-v4-pro"];
    const plan = buildPlanPreview({ config, subtasks: [subtask], excludeHarnesses: ["dsh"], excludeModels: ["gpt-6.2-astra"] });
    for (const [id, model] of Object.entries(config.models)) model.enabled = eligible.includes(id);
    const input = { config, healthByHarness: { ...ready, dsh: health("dsh") }, failedHarness: "claude",
      mode: "readonly", failureScope: "harness", errorCode: "QUOTA_EXCEEDED" } as const;
    expect(suggestRuntimeAlternatives(input).map((item) => item.model).sort()).toEqual([...eligible].sort());
    const filtered = suggestRuntimeAlternatives({ ...input, excludeHarnesses: plan.exclude_harnesses, excludeModels: plan.exclude_models });
    expect(filtered.map((item) => item.model)).toEqual(["gpt-6.2-sol"]);
  });

  it("removes argv-only alternatives specifically for local prompt byte limits", () => {
    const config = loadConfig();
    const models = ["agy-gemini-4-argon", "gpt-6.2-sol"];
    for (const [id, model] of Object.entries(config.models)) model.enabled = models.includes(id);
    const input = { config, healthByHarness: { codex: ready.codex, antigravity: health("antigravity") },
      failedHarness: "claude", mode: "readonly", failureScope: "model", errorCode: "PROMPT_TOO_LARGE" } as const;
    expect(suggestRuntimeAlternatives(input).map((item) => item.model).sort()).toEqual(models);
    const local = suggestRuntimeAlternatives({ ...input, errorDetails: { limit_bytes: 102_400 } });
    expect(local.map((item) => item.model)).toEqual(["gpt-6.2-sol"]);
  });

  it("ranks alternatives by role, scope, vendor independence and transport", () => {
    const config = loadConfig();
    const healthByHarness = { ...ready, pi: health("pi"), antigravity: health("antigravity") };
    const input = { config, healthByHarness, failedModel: "claude-opus-5-5", failedHarness: "claude",
      role: "review", mode: "readonly", failureScope: "harness", errorCode: "QUOTA_EXCEEDED" } as const;
    config.models["gpt-6.2-sol"].best_for = Array(8).fill("code review");
    const choices = suggestRuntimeAlternatives(input);
    expect(choices[0]).toMatchObject({ model: "gpt-6.2-sol", reason: expect.stringContaining("review") });
    expect(choices.every((item) => item.harness !== "claude")).toBe(true);
    const review = suggestRuntimeAlternatives({ ...input, avoidVendors: ["openai"] });
    expect(review.length).toBeGreaterThan(0);
    expect(review.every((item) => inferVendorFamily(config.models[item.model], config.harnesses[item.harness].driver) !== "openai")).toBe(true);
    const modelChoices = suggestRuntimeAlternatives({ ...input, healthByHarness: { claude: ready.claude }, failureScope: "model" });
    expect(modelChoices[0].harness).toBe("claude");
    expect(modelChoices.every((item) => item.model !== input.failedModel)).toBe(true);
    config.models["agy-gemini-4-argon"].best_for = Array(12).fill("code review");
    const larger = suggestRuntimeAlternatives({ ...input, errorCode: "PROMPT_TOO_LARGE", healthByHarness: {
      codex: ready.codex, antigravity: healthByHarness.antigravity }, failureScope: "model" });
    expect(larger[0].harness).toBe("codex");
  });
});

describe("sharding and concurrency summary", () => {
  const config = loadConfig();
  const info = (cap: number) => ({
    effective_cap: cap, global_cap: 8, limit_source: "cli_config" as const, fallback_used: false, native_subagents: "enabled" as const,
  });

  it("expands a subtask into numbered shards and forces write shards into worktrees", () => {
    const result = buildPlanPreview({
      config, subtasks: [{ id: "impl", title: "Backend", task_type: "implementation", shards: 3 }, { id: "rev", title: "Review", task_type: "review" }],
    });
    expect(result.items.map((item) => item.id)).toEqual(["impl#1", "impl#2", "impl#3", "rev"]);
    expect(result.items.map((item) => item.title).slice(0, 3)).toEqual(["Backend [shard 1/3]", "Backend [shard 2/3]", "Backend [shard 3/3]"]);
    expect(result.items.slice(0, 3).every((item) => item.mode === "write" && item.isolation === "worktree")).toBe(true);
    expect(result.parallel_write_detected).toBe(true);
  });

  it("replaces a requested shared isolation on write shards and says so", () => {
    const result = buildPlanPreview({
      config, subtasks: [{ id: "impl", title: "Backend", task_type: "implementation", shards: 2, isolation: "shared" }],
    });
    for (const item of result.items) {
      expect(item).toMatchObject({ isolation: "worktree", isolation_source: "recommended" });
      expect(item.warnings.join("\n")).toMatch(/replaced by "worktree"/);
    }
    expect(result.warnings.join("\n")).not.toMatch(/prohibited/);
  });

  it("keeps readonly shards shared and rejects out-of-range shard counts", () => {
    const readonly = buildPlanPreview({ config, subtasks: [{ id: "r", title: "Audit", task_type: "review", shards: 2 }] });
    expect(readonly.items.map((item) => item.isolation)).toEqual(["shared", "shared"]);
    for (const shards of [0, 9, 1.5]) {
      expectPlanError(() => buildPlanPreview({ config, subtasks: [{ id: "r", title: "Audit", task_type: "review", shards }] }), "PLAN_REQUIRED", /shards/);
    }
    // An expanded id may not collide with another subtask.
    expectPlanError(() => buildPlanPreview({
      config, subtasks: [{ id: "r", title: "Audit", task_type: "review", shards: 2 }, { id: "r#1", title: "Other", task_type: "review" }],
    }), "PLAN_REQUIRED", /Duplicate/);
  });

  it("reports the concurrency summary and warns when planned subtasks exceed a harness cap", () => {
    const subtasks = [{ id: "a", title: "Audit", task_type: "review", shards: 3 }];
    const capped = buildPlanPreview({ config, subtasks, concurrencyByHarness: { codex: info(2) } });
    expect(capped.concurrency).toMatchObject({
      global_max_concurrency: config.defaults.max_concurrency, max_queue_size: config.defaults.max_queue_size,
      per_harness: { codex: { planned_subtasks: 3, effective_cap: 2 } },
    });
    expect(capped.warnings.join("\n")).toMatch(/3 subtasks target harness codex.*at most 2.*queue/);
    const roomy = buildPlanPreview({ config, subtasks, concurrencyByHarness: { codex: info(3) } });
    expect(roomy.warnings.join("\n")).not.toMatch(/queue/);
    // Without discovery the catalog defaults apply: 5 per harness, capped by the global limit.
    expect(buildPlanPreview({ config, subtasks }).concurrency.per_harness.codex)
      .toMatchObject({ effective_cap: 5, limit_source: "fallback", fallback_used: true });
  });

  it("says the rest will hit QUEUE_FULL when the queue is disabled", () => {
    const subtasks = [{ id: "a", title: "Audit", task_type: "review", shards: 3 }];
    const noQueue = { ...config, defaults: { ...config.defaults, max_queue_size: 0 } };
    const text = (locale: "en" | "ru") => buildPlanPreview({ config: noQueue, locale, subtasks, concurrencyByHarness: { codex: info(2) } }).warnings.join("\n");
    expect(text("en")).toMatch(/at most 2 at a time.*max_queue_size = 0.*will hit QUEUE_FULL/);
    expect(text("en")).not.toMatch(/will queue/);
    expect(text("ru")).toMatch(/max_queue_size = 0.*QUEUE_FULL/);
    expect(text("ru")).not.toMatch(/встанут в очередь/);
  });

  it("localizes the queue warning", () => {
    const result = buildPlanPreview({
      config, locale: "ru", subtasks: [{ id: "a", title: "Audit", task_type: "review", shards: 2 }], concurrencyByHarness: { codex: info(1) },
    });
    expect(result.warnings.join("\n")).toMatch(/встанут в очередь/);
  });
});

describe("delegation availability under the sandbox policy", () => {
  const lockedWrites = (...enabled: string[]): ConfigSnapshot => {
    const config = loadConfig();
    for (const [id, model] of Object.entries(config.models)) model.enabled = enabled.includes(id);
    config.defaults.allow_unsandboxed_write = false;
    return config;
  };
  const unsandboxedWrite = health("codex", { security_guarantees: { readonly: "os_sandbox", write: "unsandboxed" } });
  const unsandboxedAll = health("codex", { security_guarantees: { readonly: "unsandboxed", write: "unsandboxed" } });
  const cooldown = { harness: "codex", scope: "harness", code: "QUOTA_EXCEEDED", raw_error: "out of credits",
    failed_at: "2026-01-01T00:00:00Z", expires_at: "2099-01-01T00:00:00Z" } as const;

  it("ignores the sandbox policy when no mode is required", () => {
    for (const modes of [undefined, []]) {
      expect(delegationAvailability({ config: lockedWrites("gpt-6.2-sol"), healthByHarness: { codex: unsandboxedWrite }, modes }))
        .toMatchObject({ state: "available", usable_count: 1, blocked_by_harness: {} });
    }
  });

  it("blocks a harness that cannot run any required mode and keeps the rest usable", () => {
    const config = lockedWrites("gpt-6.2-sol", "claude-opus-5-5");
    const healthByHarness = { codex: unsandboxedWrite, claude: health("claude") };
    expect(delegationAvailability({ config, healthByHarness, modes: ["write"] })).toMatchObject({
      state: "available", usable_count: 1, total_enabled_count: 2, blocked_by_harness: { codex: "sandbox_policy" },
    });
  });

  it("is exhausted when every enabled model is blocked solely by the sandbox policy for all required modes", () => {
    const config = lockedWrites("gpt-6.2-sol");
    const exhausted = delegationAvailability({ config, healthByHarness: { codex: unsandboxedWrite }, modes: ["write"] });
    expect(exhausted).toEqual({
      state: "exhausted", usable_count: 0, unknown_count: 0, total_enabled_count: 1,
      blocked_by_harness: { codex: "sandbox_policy" }, retryable: false,
    });
    // One runnable mode is enough; readonly work still has a home.
    for (const modes of [["readonly"], ["readonly", "write"]] as const) {
      expect(delegationAvailability({ config, healthByHarness: { codex: unsandboxedWrite }, modes }).state).toBe("available");
    }
    expect(delegationAvailability({ config, healthByHarness: { codex: unsandboxedAll }, modes: ["readonly", "write"] }).state).toBe("exhausted");
  });

  it("applies the driver's static guarantee to a harness that has not been probed yet", () => {
    const config = lockedWrites("pi-qwen3.8-max");
    const result = delegationAvailability({ config, modes: ["write"] });
    expect(result).toMatchObject({ state: "exhausted", blocked_by_harness: { pi: "sandbox_policy" }, retryable: false });
  });

  it("never reports a sandbox-blocked harness as retryable after a cooldown", () => {
    const result = delegationAvailability({
      config: lockedWrites("gpt-6.2-sol"), healthByHarness: { codex: unsandboxedWrite }, runtimeDegradations: [cooldown], modes: ["write"],
    });
    expect(result).toMatchObject({ state: "exhausted", blocked_by_harness: { codex: "sandbox_policy" }, retryable: false });
    expect(result).not.toHaveProperty("earliest_retry_at");
  });

  it("buildPlanPreview passes the plan's subtask modes, so a write plan with no sandboxed route is a hard stop", () => {
    const config = lockedWrites("gpt-6.2-sol");
    const healthByHarness = { codex: unsandboxedWrite };
    const write = [{ id: "impl", title: "Implement", task_type: "implementation", mode: "write" as const }];
    expect(() => buildPlanPreview({ config, healthByHarness, subtasks: write }))
      .toThrow(expect.objectContaining({ structured: expect.objectContaining({ code: "DELEGATION_UNAVAILABLE" }) }));
    const readonly = [{ id: "rev", title: "Review", task_type: "review", mode: "readonly" as const }];
    expect(buildPlanPreview({ config, healthByHarness, subtasks: readonly })).toMatchObject({ launchable: true, delegation_status: "available" });
  });
});

describe("host vendor normalization", () => {
  const config = loadConfig();
  const warningsFor = (hostVendor: string, advisorModel: string): string[] => buildPlanPreview({
    config, intent: "design_consult", host_vendor: hostVendor,
    subtasks: [
      { id: "arch", title: "Architecture", task_type: "architecture", override: { model: advisorModel } },
      { id: "second", title: "Second opinion", task_type: "second_opinion", override: { model: "claude-opus-5-5" } },
    ],
  }).items[0].warnings;

  it.each([
    ["codex", "gpt-6.2-sol", "openai"],
    [" CODEX ", "gpt-6.2-sol", "openai"],
    ["dsh", "deepseek-v4-pro", "deepseek"],
    ["antigravity", "agy-gemini-4-argon", "google"],
    ["agy", "agy-gemini-4-argon", "google"],
    ["gemini", "agy-gemini-4-argon", "google"],
    ["claude", "claude-sonnet-5-5", "anthropic"],
    ["grok", "pi-grok-4.7", "xai"],
    ["qwen", "pi-qwen3.8-max", "alibaba"],
    ["kimi", "pi-kimi-k3.1-pro", "moonshot"],
  ])("maps the driver or binary name %j to its native vendor, so a %s advisor shares the host vendor", (host, model, vendor) => {
    expect(warningsFor(host, model)).toContainEqual(expect.stringContaining(`same vendor (${vendor}) as the host agent`));
  });

  it("keeps drivers without a native vendor and unknown labels from matching an unrelated advisor", () => {
    for (const host of ["kiro-cli", "cursor-agent", "pi", "totally-unknown"]) {
      expect(warningsFor(host, "gpt-6.2-sol").join(" "), host).not.toContain("as the host agent");
    }
  });
});

describe("pool-routed implementation with independent review", () => {
  const config = loadConfig();
  const selfReview = (warnings: readonly string[]) => warnings.filter((warning) => warning.startsWith("self-review"));

  it.each(["review", "security"])("plans an implementation with an independent %s pass without self-review warnings", (reviewRole) => {
    const plan = buildPlanPreview({
      config,
      subtasks: [
        { id: "impl", title: "Implement", task_type: "implementation", mode: "write" },
        { id: "check", title: "Check", task_type: reviewRole },
      ],
    });
    expect(plan.items.flatMap((item) => selfReview(item.warnings))).toEqual([]);
    expect(selfReview(plan.warnings)).toEqual([]);
    expect(inferVendorFamily(config.models[plan.items[1].model], plan.items[1].driver))
      .not.toBe(inferVendorFamily(config.models[plan.items[0].model], plan.items[0].driver));
  });
});

describe("Fix Wave 2 planner contracts", () => {
  const config = loadConfig();
  const onlyModels = (enabled: readonly string[]): ConfigSnapshot => {
    const copy = loadConfig();
    for (const [id, model] of Object.entries(copy.models)) model.enabled = enabled.includes(id);
    return copy;
  };

  it("resolves exclude_models aliases to canonical IDs before filtering and echoes the canonical IDs", () => {
    expect(config.aliases["claude-opus"]).toBe("claude-opus-5-5");
    const subtasks = [{ id: "a", title: "Design", task_type: "architecture" }];
    expect(buildPlanPreview({ config, subtasks }).items[0].model).toBe("claude-opus-5-5");
    const plan = buildPlanPreview({ config, subtasks, excludeModels: ["claude-opus", "claude-opus-5-5"] });
    expect(plan.items[0].model).not.toBe("claude-opus-5-5");
    expect(plan.items[0].alternatives.map((alternative) => alternative.model)).not.toContain("claude-opus-5-5");
    expect(plan.exclude_models).toEqual(["claude-opus-5-5"]);

    const only = onlyModels(["claude-opus-5-5"]);
    expect(delegationAvailability({ config: only, excludeModels: ["claude-opus"] })).toMatchObject({
      state: "exhausted", blocked_by_harness: { claude: "excluded" },
    });
    const ready = (harness: string) => health(harness);
    const alternatives = suggestRuntimeAlternatives({
      config, healthByHarness: { claude: ready("claude"), codex: ready("codex") }, failedHarness: "codex", failedModel: "gpt-6.2-sol",
      mode: "readonly", failureScope: "model", errorCode: "QUOTA_EXCEEDED", excludeModels: ["claude-opus"],
    });
    expect(alternatives.map((alternative) => alternative.model)).not.toContain("claude-opus-5-5");
  });

  it("rejects a duplicate subtask id before shard expansion, even when the sharded ids would stay distinct", () => {
    // a#1, a#2 and a would all be distinct after expansion, so only a check on the requested ids can catch this.
    expectPlanError(() => buildPlanPreview({
      config, subtasks: [{ id: "a", title: "Sharded", task_type: "review", shards: 2 }, { id: "a", title: "Plain", task_type: "review" }],
    }), "PLAN_REQUIRED", /Duplicate subtask id "a"\./);
    expectPlanError(() => buildPlanPreview({
      config, subtasks: [{ id: "a", title: "One", task_type: "review", shards: 2 }, { id: "a", title: "Two", task_type: "review", shards: 2 }],
    }), "PLAN_REQUIRED", /Duplicate subtask id "a"\./);
  });

  it("names a collision with a generated shard id separately from a plain duplicate", () => {
    expectPlanError(() => buildPlanPreview({
      config, subtasks: [{ id: "r", title: "Audit", task_type: "review", shards: 3 }, { id: "r#2", title: "Other", task_type: "review" }],
    }), "PLAN_REQUIRED", /"r#2": it collides with a generated shard id/);
  });

  it("turns a row that no harness may run into a DELEGATION_UNAVAILABLE hard stop instead of a generic catalog error", () => {
    const locked = onlyModels(["gpt-6.2-sol"]);
    locked.defaults.allow_unsandboxed_write = false;
    const healthByHarness = { codex: health("codex", { security_guarantees: { readonly: "os_sandbox", write: "unsandboxed" } }) };
    const readonly = { id: "rev", title: "Review", task_type: "review", mode: "readonly" as const };
    const write = { id: "impl", title: "Implement", task_type: "implementation", mode: "write" as const };
    // The readonly row alone is fine, so the plan-wide availability is not exhausted.
    expect(buildPlanPreview({ config: locked, healthByHarness, subtasks: [readonly] })).toMatchObject({ launchable: true });
    expect(() => buildPlanPreview({ config: locked, healthByHarness, subtasks: [readonly, write] })).toThrow(expect.objectContaining({
      structured: expect.objectContaining({
        code: "DELEGATION_UNAVAILABLE",
        details: expect.objectContaining({ subtask_id: "impl", blocked_by_harness: { codex: "sandbox_policy" } }),
      }),
    }));
  });

  it("persists the effective intent and the normalized host vendor, and omits them when they do not apply", () => {
    const consult = [
      { id: "arch", title: "Architecture", task_type: "architecture", override: { model: "claude-opus-5-5" } },
      { id: "second", title: "Second opinion", task_type: "second_opinion", override: { model: "gpt-6.2-sol" } },
    ];
    expect(buildPlanPreview({ config, subtasks: consult, intent: "design_consult", host_vendor: "CODEX" }))
      .toMatchObject({ intent: "design_consult", host_vendor: "openai" });
    // Without an explicit intent the architecture + second_opinion pair is still a consultation.
    expect(buildPlanPreview({ config, subtasks: consult })).toMatchObject({ intent: "design_consult" });
    expect(buildPlanPreview({ config, subtasks: consult })).not.toHaveProperty("host_vendor");
    expect(buildPlanPreview({ config, subtasks: consult, intent: "general" })).toMatchObject({ intent: "general" });
    const plain = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Review", task_type: "review" }], host_vendor: "unknown" });
    expect(plain).not.toHaveProperty("intent");
    expect(plain).not.toHaveProperty("host_vendor");
  });

  it("ranks a ready alternative of a known, different vendor first when a replacement must stay independent", () => {
    const only = onlyModels([]);
    const card = (harness: string, vendor_family: string) => ({ ...structuredClone(config.models["claude-opus-5-5"]), harness, vendor_family, enabled: true });
    only.models["a-mystery"] = card("claude", "unknown");
    only.models["b-anthropic"] = card("claude", "anthropic");
    only.models["z-openai"] = card("codex", "openai");
    const failover = (independentFrom?: string[]) => suggestRuntimeAlternatives({
      config: only, healthByHarness: { claude: health("claude"), codex: health("codex") }, failedHarness: "codex", failedModel: "gpt-6.2-sol",
      mode: "readonly", failureScope: "model", errorCode: "QUOTA_EXCEEDED", independentFrom,
    }).map((alternative) => alternative.model);
    // Equal cards sort by ID; the constraint moves the known, different vendor ahead, and "unknown" never counts as different.
    expect(failover()).toEqual(["a-mystery", "b-anthropic", "z-openai"]);
    expect(failover(["anthropic"])).toEqual(["z-openai", "a-mystery", "b-anthropic"]);
    expect(failover(["openai"])).toEqual(["b-anthropic", "a-mystery", "z-openai"]);
  });
});

describe("plan DAG", () => {
  const config = loadConfig();
  const task = (id: string, fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput =>
    ({ id, title: id, task_type: "review", ...fields });
  const errorOf = (run: () => unknown): PlanPreviewError => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(PlanPreviewError);
      return error as PlanPreviewError;
    }
    throw new Error("expected buildPlanPreview to throw");
  };

  it("orders a diamond into waves, keeps the input order inside a wave, and adds a Wave column", () => {
    const plan = buildPlanPreview({ config, subtasks: [
      task("d", { depends_on: ["b", "c"] }), task("b", { depends_on: ["a"] }), task("a"), task("c", { depends_on: ["a"] }),
    ] });
    expect(plan.waves).toEqual([["a"], ["b", "c"], ["d"]]);
    expect(plan.items.map((item) => [item.id, item.wave, item.depends_on])).toEqual([
      ["d", 3, ["b", "c"]], ["b", 2, ["a"]], ["a", 1, undefined], ["c", 2, ["a"]],
    ]);
    const lines = plan.markdown_table.split("\n");
    expect(lines[0]).toBe("| # | Wave | Subtask | Harness / Model | Effort | Mode | Isolation | Tier / Cost | Sandbox | Pros & Risks |");
    expect(lines[1]).toBe("|---|------|-----------|------------------|--------|-------|----------|------------|-----------|---------------|");
    expect(lines[2]).toMatch(/^\| 1 \| 3 \| d \|/);
    expect(lines.slice(2).every((line) => line.replace(/\\\|/g, "").split("|").length - 1 === 11)).toBe(true);
    const russian = buildPlanPreview({ config, locale: "ru", subtasks: [task("a"), task("b", { depends_on: ["a"] })] });
    expect(russian.markdown_table.split("\n")[0])
      .toBe("| # | Волна | Подзадача | Харнесс / Модель | Effort | Режим | Изоляция | Тир / Цена | Песочница | Плюсы и риски |");
  });

  it("keeps the 9-column table and a single wave for a plan without dependencies", () => {
    const plan = buildPlanPreview({ config, subtasks: [task("a"), task("b")] });
    expect(plan.waves).toEqual([["a", "b"]]);
    expect(plan.items.map((item) => item.wave)).toEqual([1, 1]);
    expect(plan.items[0]).not.toHaveProperty("depends_on");
    expect(plan.markdown_table.split("\n")[0]).toBe("| # | Subtask | Harness / Model | Effort | Mode | Isolation | Tier / Cost | Sandbox | Pros & Risks |");
  });

  it.each([
    ["two nodes", [task("a", { depends_on: ["b"] }), task("b", { depends_on: ["a"] })], ["a", "b"], /a -> b -> a/],
    ["three nodes with a dependent outside the cycle", [
      task("tail", { depends_on: ["x"] }), task("x", { depends_on: ["z"] }), task("y", { depends_on: ["x"] }), task("z", { depends_on: ["y"] }),
    ], ["x", "z", "y"], /x -> z -> y -> x/],
    ["edges that come only from inputs and cwd_from", [
      task("a", { inputs: [{ from: "b", part: "summary" }] }), task("b", { cwd_from: "a" }),
    ], ["a", "b"], /a -> b -> a/],
  ])("rejects a dependency cycle of %s and names exactly the cycle", (_name, subtasks, cycle, message) => {
    const error = errorOf(() => buildPlanPreview({ config, subtasks }));
    expect(error.structured.code).toBe("PLAN_REQUIRED");
    expect(error.message).toMatch(/^Dependency cycle detected in plan subtasks: /);
    expect(error.message).toMatch(message);
    expect(error.structured.details).toEqual({ cycle });
  });

  it("rejects self-references and unknown subtask ids in every reference field", () => {
    for (const fields of [{ depends_on: ["a"] }, { inputs: [{ from: "a", part: "diff" as const }] }, { cwd_from: "a" }]) {
      expectPlanError(() => buildPlanPreview({ config, subtasks: [task("a", fields)] }), "PLAN_REQUIRED", /cannot depend on itself/);
    }
    const error = errorOf(() => buildPlanPreview({ config, subtasks: [task("a"), task("b", { depends_on: ["a", "zzz"] })] }));
    expect(error.message).toBe('Subtask "b": depends_on references unknown subtask id "zzz".');
    expect(error.structured.details).toMatchObject({ subtask_id: "b", field: "depends_on", reference: "zzz" });
    expectPlanError(() => buildPlanPreview({ config, subtasks: [task("a", { inputs: [{ from: "ghost", part: "summary" }] })] }),
      "PLAN_REQUIRED", /inputs\.from references unknown subtask id "ghost"/);
    // A shard that depends on its own base would wait for itself.
    expectPlanError(() => buildPlanPreview({ config, subtasks: [task("r", { shards: 2, depends_on: ["r#2"] })] }),
      "PLAN_REQUIRED", /cannot depend on itself/);
  });

  it("expands a dependency on a sharded subtask to all of its shards and copies upstream edges onto every shard", () => {
    const plan = buildPlanPreview({ config, subtasks: [
      task("setup"), task("impl", { task_type: "implementation", shards: 3, depends_on: ["setup"] }),
      task("check", { depends_on: ["impl"], inputs: [{ from: "impl", part: "diff" }] }),
    ] });
    expect(plan.waves).toEqual([["setup"], ["impl#1", "impl#2", "impl#3"], ["check"]]);
    expect(plan.items.find((item) => item.id === "impl#2")?.depends_on).toEqual(["setup"]);
    const check = plan.items.find((item) => item.id === "check")!;
    expect(check.depends_on).toEqual(["impl#1", "impl#2", "impl#3"]);
    expect(check.inputs).toEqual(["impl#1", "impl#2", "impl#3"].map((from) => ({ from, part: "diff" })));
  });

  it("requires cwd_from to name one checkout and folds inputs and cwd_from into the dependencies", () => {
    const shards = task("impl", { task_type: "implementation", shards: 2 });
    const error = errorOf(() => buildPlanPreview({ config, subtasks: [shards, task("verify", { cwd_from: "impl" })] }));
    expect(error.message).toMatch(/cwd_from "impl" expands to several subtasks \(impl#1, impl#2\); name exactly one of them/);
    expect(error.structured.details).toMatchObject({ candidates: ["impl#1", "impl#2"] });

    const plan = buildPlanPreview({ config, subtasks: [shards, task("verify", { cwd_from: "impl#2", inputs: [{ from: "impl#1", part: "summary" }] })] });
    expect(plan.items.find((item) => item.id === "verify")).toMatchObject({
      wave: 2, cwd_from: "impl#2", inputs: [{ from: "impl#1", part: "summary" }], depends_on: ["impl#1", "impl#2"],
    });
  });

  it("does not treat sequential writes as parallel, but flags writes that share a wave", () => {
    const sequential = buildPlanPreview({ config, subtasks: [
      task("first", { task_type: "implementation" }), task("second", { task_type: "implementation", depends_on: ["first"] }),
    ] });
    expect(sequential.parallel_write_detected).toBe(false);
    expect(sequential.items.map((item) => [item.mode, item.isolation, item.recommended_isolation])).toEqual([
      ["write", "shared", "shared"], ["write", "shared", "shared"],
    ]);
    expect(sequential.warnings.join("\n")).not.toMatch(/parallel shared write|write in parallel/);

    const mixed = buildPlanPreview({ config, subtasks: [
      task("a", { task_type: "implementation", isolation: "shared" }), task("b", { task_type: "implementation", isolation: "shared" }),
      task("c", { task_type: "implementation", isolation: "shared", depends_on: ["a", "b"] }),
    ] });
    expect(mixed.parallel_write_detected).toBe(true);
    expect(mixed.items.map((item) => item.recommended_isolation)).toEqual(["worktree", "worktree", "shared"]);
    expect(mixed.items[2].warnings.join("\n")).not.toContain("parallel shared write");
    expect(mixed.warnings).toContain("Subtasks #1, #2 write in parallel in shared mode — this is prohibited, use isolation: \"worktree\".");
  });

  it.each([
    ["en", /^scope_overlap \(a\/b\): parallel write subtasks in wave 1 declare overlapping scopes/],
    ["ru", /^scope_overlap \(a\/b\): параллельные пишущие подзадачи волны 1 объявили пересекающиеся scope/],
  ] as const)("flags overlapping scopes of same-wave writers (%s) and stays quiet for disjoint or sequential ones", (locale, warning) => {
    const writers = (first: string[], second: string[], dependsOn?: string[]) => buildPlanPreview({ config, locale, subtasks: [
      task("a", { task_type: "implementation", scope: first }),
      task("b", { task_type: "implementation", scope: second, ...(dependsOn ? { depends_on: dependsOn } : {}) }),
      task("c", { task_type: "implementation" }),
    ] }).warnings.filter((entry) => entry.startsWith("scope_overlap"));
    expect(writers(["src/planner/**"], ["./src/planner/preview.ts"])).toEqual([expect.stringMatching(warning)]);
    expect(writers(["src/planner"], ["tests/unit", "docs/*.md"])).toEqual([]);
    expect(writers(["src/planner/**"], ["src/planner/preview.ts"], ["a"])).toEqual([]);
  });

  it("flags writers in different waves that no dependency path orders, across waves", () => {
    // writer_b waits for reader only, so it may start while the slow writer_a (wave 1) is still running.
    const plan = buildPlanPreview({ config, subtasks: [
      task("writer_a", { task_type: "implementation", scope: ["src/net/**"] }),
      task("reader"),
      task("writer_b", { task_type: "implementation", scope: ["src/net/retry.ts"], depends_on: ["reader"] }),
    ] });
    expect(plan.waves).toEqual([["writer_a", "reader"], ["writer_b"]]);
    expect(plan.parallel_write_detected).toBe(true);
    const writers = plan.items.filter((item) => item.mode === "write");
    expect(writers.map((item) => [item.id, item.isolation, item.recommended_isolation])).toEqual([
      ["writer_a", "worktree", "worktree"], ["writer_b", "worktree", "worktree"],
    ]);
    expect(plan.warnings.filter((entry) => entry.startsWith("scope_overlap"))).toEqual([
      "scope_overlap (writer_a/writer_b): parallel write subtasks in waves 1 and 2 declare overlapping scopes, so their edits may conflict; " +
        "split the scopes or add depends_on to run them one after another.",
    ]);
    const russian = buildPlanPreview({ config, locale: "ru", subtasks: [
      task("writer_a", { task_type: "implementation", scope: ["src"] }), task("reader"),
      task("writer_b", { task_type: "implementation", scope: ["src"], depends_on: ["reader"] }),
    ] });
    expect(russian.warnings).toContainEqual(expect.stringMatching(/^scope_overlap \(writer_a\/writer_b\): параллельные пишущие подзадачи волн 1 и 2 /));

    const shared = buildPlanPreview({ config, subtasks: [
      task("writer_a", { task_type: "implementation", isolation: "shared" }), task("reader"),
      task("writer_b", { task_type: "implementation", isolation: "shared", depends_on: ["reader"] }),
    ] });
    expect(shared.items.find((item) => item.id === "writer_b")!.warnings).toContain("parallel shared write — edit conflict risk, use worktree");
    expect(shared.warnings).toContain("Subtasks #1, #3 write in parallel in shared mode — this is prohibited, use isolation: \"worktree\".");
  });

  it("never flags writers ordered by a dependency path, even a transitive one through a reader", () => {
    const plan = buildPlanPreview({ config, subtasks: [
      task("writer_a", { task_type: "implementation", scope: ["src/net/**"], isolation: "shared" }),
      task("reader", { depends_on: ["writer_a"] }),
      task("writer_b", { task_type: "implementation", scope: ["src/net/retry.ts"], isolation: "shared", depends_on: ["reader"] }),
    ] });
    expect(plan.waves).toEqual([["writer_a"], ["reader"], ["writer_b"]]);
    expect(plan.parallel_write_detected).toBe(false);
    expect(plan.items.filter((item) => item.mode === "write").map((item) => item.recommended_isolation)).toEqual(["shared", "shared"]);
    expect(plan.warnings.join("\n")).not.toMatch(/scope_overlap|parallel shared write|write in parallel/);
  });

  it("puts a cwd_from target without explicit isolation into a worktree so its reader has a checkout to inspect", () => {
    const plan = buildPlanPreview({ config, subtasks: [
      task("impl", { task_type: "implementation" }), task("audit"),
      task("verify", { cwd_from: "impl" }), task("inspect", { cwd_from: "audit" }),
    ] });
    expect(plan.parallel_write_detected).toBe(false);
    expect(plan.items.map((item) => [item.id, item.mode, item.isolation, item.recommended_isolation, item.isolation_source])).toEqual([
      ["impl", "write", "worktree", "worktree", "recommended"],
      ["audit", "readonly", "worktree", "worktree", "recommended"],
      ["verify", "readonly", "shared", "shared", "recommended"],
      ["inspect", "readonly", "shared", "shared", "recommended"],
    ]);
    const explicit = buildPlanPreview({ config, subtasks: [task("impl", { task_type: "implementation", isolation: "worktree" }), task("verify", { cwd_from: "impl" })] });
    expect(explicit.items[0]).toMatchObject({ isolation: "worktree", isolation_source: "user" });
  });

  it("rejects a cwd_from target that explicitly asks for shared isolation", () => {
    const error = errorOf(() => buildPlanPreview({ config, subtasks: [
      task("impl", { task_type: "implementation", isolation: "shared" }), task("verify", { cwd_from: "impl" }), task("check", { cwd_from: "impl" }),
    ] }));
    expect(error.structured.code).toBe("PLAN_REQUIRED");
    expect(error.message).toBe('Subtask "impl": isolation "shared" is not allowed because "verify", "check" inspect the worktree of "impl" ' +
      'through cwd_from; a cwd_from target must use isolation "worktree" (omit isolation to get it).');
    expect(error.structured.details).toEqual({ subtask_id: "impl", field: "isolation", isolation: "shared", cwd_from_readers: ["verify", "check"] });
    // A readonly shard named directly keeps its explicit shared isolation, so it is rejected the same way.
    expectPlanError(() => buildPlanPreview({ config, subtasks: [task("scan", { shards: 2, isolation: "shared" }), task("verify", { cwd_from: "scan#2" })] }),
      "PLAN_REQUIRED", /^Subtask "scan": isolation "shared" is not allowed because "verify" inspects the worktree of "scan#2"/);
  });

  it("echoes normalized scope, acceptance, output, inputs and prompt on the item", () => {
    const plan = buildPlanPreview({ config, subtasks: [
      task("a", { task_type: "implementation", scope: [".\\src\\planner\\", "."], acceptance: ["tests pass"], output: "patch_report", prompt: "Do it" }),
    ] });
    expect(plan.items[0]).toMatchObject({ scope: ["src/planner", "."], acceptance: ["tests pass"], output: "patch_report", prompt: "Do it" });
  });

  it.each([
    ["an unknown output contract", { output: "essay" }, /output must be one of findings, verdict, patch_report, plan, judge/],
    ["a scope that leaves the repository", { scope: ["../secrets"] }, /scope entries must be repo-relative/],
    ["an absolute scope", { scope: ["/etc"] }, /scope entries must be repo-relative/],
    ["a Windows drive scope", { scope: ["C:\\repo"] }, /scope entries must be repo-relative/],
    ["a blank scope entry", { scope: [" "] }, /scope must be a list of non-empty paths or globs/],
    ["an inverted character range in a scope glob", { scope: ["src", "src/[z-a].ts"] },
      /^Subtask "x": scope entry "src\/\[z-a\]\.ts" is not a valid glob: Range out of order in character class\.$/],
    ["an unclosed bracket in a scope glob", { scope: ["docs/[draft*"] },
      /^Subtask "x": scope entry "docs\/\[draft\*" is not a valid glob: "\[" is not closed by a "\]" in the same path segment\.$/],
    ["an invalid class inside a scope alternation", { scope: ["src/*.{ts,[9-0]}"] }, /scope entry "src\/\*\.\{ts,\[9-0\]\}" is not a valid glob/],
    ["an unknown input part", { inputs: [{ from: "x", part: "logs" }] }, /inputs must be a list of/],
    ["a blank dependency", { depends_on: [""] }, /depends_on must be a list of subtask ids/],
    ["a blank cwd_from", { cwd_from: " " }, /cwd_from must be a subtask id/],
    ["an unknown diversity", { candidates: 2, diversity: "random" }, /diversity must be one of vendor, model, same/],
    ["judge_permutations of 3", { candidates: 2, judge_permutations: 3 }, /judge_permutations must be 1 or 2/],
  ])("rejects %s", (_name, fields, message) => {
    expectPlanError(() => buildPlanPreview({ config, subtasks: [task("x", fields as Partial<PlanSubtaskInput>)] }), "PLAN_REQUIRED", message);
  });

  it("counts expanded subtasks against the auto_advance limit and echoes the flag", () => {
    const many = (count: number) => Array.from({ length: count }, (_unused, index) => task(`t${index}`));
    expect(buildPlanPreview({ config, auto_advance: true, subtasks: many(MAX_AUTO_ADVANCE_SUBTASKS) }).auto_advance).toBe(true);
    const error = errorOf(() => buildPlanPreview({ config, auto_advance: true, subtasks: many(MAX_AUTO_ADVANCE_SUBTASKS + 1) }));
    expect(error.structured).toMatchObject({ code: "PLAN_REQUIRED", details: { subtask_count: 17, max_subtasks: 16 } });
    expect(error.message).toMatch(/auto_advance supports at most 16 subtasks after expansion; this plan has 17/);
    expectPlanError(() => buildPlanPreview({ config, auto_advance: true, subtasks: [task("a", { shards: 8 }), task("b", { shards: 8 }), task("c")] }),
      "PLAN_REQUIRED", /this plan has 17/);
    // Without auto_advance the same plan is fine.
    expect(buildPlanPreview({ config, subtasks: many(MAX_AUTO_ADVANCE_SUBTASKS + 1) }).items).toHaveLength(17);
    expect(buildPlanPreview({ config, subtasks: many(1) })).not.toHaveProperty("auto_advance");
  });

  it("warns about a harness queue only for the busiest wave, not for the whole plan", () => {
    const info = (cap: number) => ({
      effective_cap: cap, global_cap: 8, limit_source: "cli_config" as const, fallback_used: false, native_subagents: "enabled" as const,
    });
    // Pinned to codex: the pool would otherwise spread chained reviews over several vendors.
    const onCodex = (id: string, fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput => task(id, { override: { harness: "codex" }, ...fields });
    const chain = [onCodex("a"), onCodex("b", { depends_on: ["a"] }), onCodex("c", { depends_on: ["b"] })];
    const sequential = buildPlanPreview({ config, subtasks: chain, concurrencyByHarness: { codex: info(1) } });
    expect(sequential.concurrency.per_harness.codex.planned_subtasks).toBe(3);
    expect(sequential.warnings.join("\n")).not.toMatch(/target harness codex/);
    const parallel = buildPlanPreview({ config, subtasks: [onCodex("a"), onCodex("b"), onCodex("c", { depends_on: ["a"] })], concurrencyByHarness: { codex: info(1) } });
    expect(parallel.warnings.join("\n")).toMatch(/2 subtasks target harness codex, which runs at most 1 at a time/);
  });
});

describe("scope ownership helpers", () => {
  it.each([
    ["  ./src/planner/  ", "src/planner"],
    ["src\\planner\\preview.ts", "src/planner/preview.ts"],
    ["src//planner///x", "src/planner/x"],
    ["././src/./a", "src/a"],
    [".", ""],
    ["./", ""],
    ["/abs/dir/", "/abs/dir"],
    ["src/**/*.ts", "src/**/*.ts"],
  ])("normalizes %j to %j", (raw, normalized) => {
    expect(normalizeScopePattern(raw)).toBe(normalized);
  });

  it.each([
    [["src/planner"], ["src/planner/preview.ts"], true],
    [["src/planner/"], ["./src/planner"], true],
    [["src/plan"], ["src/planner"], false],
    [["src/a/**"], ["src/b/*.ts"], false],
    [["src/**"], ["src/a/b.ts"], true],
    [["src/plan*"], ["src/planner/x.ts"], true],
    [["**"], ["docs/x.md"], true],
    [["*.ts"], ["src/a.ts"], true],
    [["*.md"], ["*.ts"], false],
    [["*.ts"], ["*.d.ts"], true],
    [["*.md"], ["*.MD"], true],
    [["**/*.md"], ["*.ts"], true],
    [["Src/Planner"], ["src/planner/x.ts"], true],
    [["docs", "src/a.ts"], ["tests", "src/a.ts"], true],
    [["docs"], [], false],
    [[" "], ["src"], false],
  ] as Array<[string[], string[], boolean]>)(
    "scopesOverlap(%j, %j) is %s and symmetric", (first, second, expected) => {
      expect(scopesOverlap(first, second)).toBe(expected);
      expect(scopesOverlap(second, first)).toBe(expected);
    });

  it.each([
    ["src/planner/preview.ts", ["src/planner"], true],
    ["src/planner/preview.ts", ["src/planner/"], true],
    ["src/planner/preview.ts", ["src/planner/preview.ts"], true],
    ["src/plannerx/preview.ts", ["src/planner"], false],
    ["src/planner/deep/nested/file.ts", ["src/planner/**"], true],
    ["src/planner/deep/nested/file.ts", ["src/**/file.ts"], true],
    ["src/file.ts", ["src/**/file.ts"], true],
    ["src/planner/preview.ts", ["src/*.ts"], false],
    ["src/preview.ts", ["src/*.ts"], true],
    ["README.md", ["*.md"], true],
    ["docs/README.md", ["*.md"], false],
    ["docs/README.md", ["**/*.md"], true],
    ["packages/core/src/index.ts", ["packages/*"], true],
    ["src/a1.ts", ["src/a?.ts"], true],
    ["src/a12.ts", ["src/a?.ts"], false],
    ["src/b.ts", ["src/[ab].ts"], true],
    ["src/c.ts", ["src/[!ab].ts"], true],
    ["src/a.ts", ["src/[!ab].ts"], false],
    ["src/x.tsx", ["src/*.{ts,tsx}"], true],
    ["src/x.js", ["src/*.{ts,tsx}"], false],
    ["src/a+b(1).ts", ["src/a+b(1).ts"], true],
    ["src\\win\\path.ts", ["src/win"], true],
    ["anything/at/all.ts", ["."], true],
    ["anything.ts", ["**"], true],
    ["src/Planner/x.ts", ["src/planner"], false],
    ["src/a.ts", [" "], false],
  ] as Array<[string, string[], boolean]>)("matchesScope(%j, %j) is %s", (file, scope, expected) => {
    expect(matchesScope(file, scope)).toBe(expected);
  });

  it("lists normalized, deduplicated changed files outside the scope and nothing for an empty scope", () => {
    const changed = ["src/planner/preview.ts", "./src/planner/workflows.ts", "tests/unit/workflows.test.ts", "src\\mcp\\tools.ts",
      "tests/unit/workflows.test.ts", "README.md", ""];
    expect(findScopeViolations(changed, ["src/planner", "tests/**/*.test.ts"])).toEqual(["src/mcp/tools.ts", "README.md"]);
    expect(findScopeViolations(changed, ["src/**"])).toEqual(["tests/unit/workflows.test.ts", "README.md"]);
    expect(findScopeViolations(changed, [])).toEqual([]);
    expect(findScopeViolations(changed, ["  "])).toEqual([]);
  });

  it("validateScopePatterns accepts every glob form the runtime matcher compiles", () => {
    const valid = ["src/**", "src/[ab].ts", "src/[!ab].ts", "src/*.{ts,tsx}", "src/a?.ts", "**/*.md", "plain/path", "src/a+b(1).ts", ".", "  "];
    expect(() => validateScopePatterns(valid)).not.toThrow();
    expect(() => validateScopePatterns([])).not.toThrow();
    // Each one also passes the post-write check, which compiles it lazily.
    for (const pattern of valid) expect(() => findScopeViolations(["lib/x.ts"], [pattern])).not.toThrow();
  });

  it.each([
    ["src/[z-a].ts", "Range out of order in character class"],
    ["src/{a,[9-0]}", "Range out of order in character class"],
    ["src/[", '"[" is not closed by a "]" in the same path segment'],
    ["src/[ab/c].ts", '"[" is not closed by a "]" in the same path segment'],
    ["src/{a,[b}", '"[" is not closed by a "]" in the same path segment'],
  ])("validateScopePatterns rejects %j with a PLAN_REQUIRED error naming it", (pattern, reason) => {
    let thrown: unknown;
    try {
      validateScopePatterns(["src", pattern]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlanPreviewError);
    const error = thrown as PlanPreviewError;
    expect(error.message).toBe(`Scope entry ${JSON.stringify(pattern)} is not a valid glob: ${reason}.`);
    expect(error.structured).toMatchObject({ code: "PLAN_REQUIRED", retryable: false, details: { field: "scope", scope_entry: pattern } });
    expect(() => validateScopePatterns([pattern], "impl")).toThrow(`Subtask "impl": scope entry ${JSON.stringify(pattern)} is not a valid glob`);
  });

  it("validateScopePatterns catches the pattern that would otherwise throw in the post-write scope check", () => {
    // The runtime check after a write job compiles the same glob; without upfront validation it throws a bare SyntaxError.
    expect(() => findScopeViolations(["src/a.ts"], ["src/[z-a].ts"])).toThrow(SyntaxError);
    expect(() => validateScopePatterns(["src/[z-a].ts"])).toThrow(PlanPreviewError);
  });
});

describe("Best-of-N tournaments", () => {
  const config = loadConfig();
  /** The config each plan was built from, so vendors are read from the same model cards the planner saw. */
  const configs = new WeakMap<PlanPreviewResult, ConfigSnapshot>();
  const vendorOf = (plan: PlanPreviewResult, id: string): string => {
    const used = configs.get(plan) ?? config;
    const item = plan.items.find((entry) => entry.id === id)!;
    return inferVendorFamily(used.models[item.model], item.driver, used.harnesses[item.harness].default_upstream_provider);
  };
  const preview = (subtask: Partial<PlanSubtaskInput>, options: { config?: ConfigSnapshot; locale?: "en" | "ru"; extra?: PlanSubtaskInput[];
    healthByHarness?: Record<string, HarnessHealth>; routes?: Record<string, { model: string }> } = {}): PlanPreviewResult => {
    const used = options.config ?? config;
    const plan = buildPlanPreview({ config: used, locale: options.locale, healthByHarness: options.healthByHarness, routes: options.routes,
      subtasks: [{ id: "solve", title: "Fix", task_type: "implementation", ...subtask }, ...(options.extra ?? [])] });
    configs.set(plan, used);
    return plan;
  };
  const onlyModels = (...enabled: string[]): ConfigSnapshot => {
    const copy = loadConfig();
    for (const [id, model] of Object.entries(copy.models)) model.enabled = enabled.includes(id);
    return copy;
  };

  it.each([2, 3, 4])("expands %i candidates into isolated write attempts plus one blind judge", (count) => {
    const plan = preview({ candidates: count, scope: ["src/net"], acceptance: ["retries 3 times"], prompt: "Add retries" });
    const candidates = Array.from({ length: count }, (_unused, index) => `solve@${index + 1}`);
    expect(plan.waves).toEqual([candidates, ["solve.judge"]]);
    expect(plan.parallel_write_detected).toBe(true);
    plan.items.slice(0, count).forEach((item, index) => expect(item).toMatchObject({
      id: candidates[index], title: `Fix [candidate ${index + 1}/${count}]`, mode: "write", isolation: "worktree", output: "patch_report",
      tournament_group: "solve", candidate_index: index + 1, scope: ["src/net"], acceptance: ["retries 3 times"], prompt: "Add retries",
    }));
    expect(plan.items[count]).toMatchObject({
      id: "solve.judge", title: "Fix [blind judge]", task_type: "judge", mode: "readonly", mode_source: "default", output: "judge",
      depends_on: candidates, is_judge: true, judge_candidates: candidates, judge_permutation: 1, tournament_group: "solve",
      acceptance: ["retries 3 times"],
    });
    expect(plan.items[count]).not.toHaveProperty("prompt");
    expect(plan.tournament_groups).toEqual({ solve: { candidates, judge_ids: ["solve.judge"], diversity: "vendor", cost_multiplier: count } });
    expect(plan.warnings.join("\n")).not.toMatch(/scope_overlap|tournament diversity/);
  });

  it("gives every candidate a distinct vendor and the judge a vendor none of them use", () => {
    const plan = preview({ candidates: 4 });
    const vendors = ["solve@1", "solve@2", "solve@3", "solve@4"].map((id) => vendorOf(plan, id));
    expect(new Set(vendors).size).toBe(4);
    expect(vendors).not.toContain("unknown");
    expect(vendors).not.toContain(vendorOf(plan, "solve.judge"));
    expect(plan.items.find((item) => item.id === "solve.judge")!.warnings.join("\n")).not.toMatch(/self-review|independence unverified/);
  });

  it("with model diversity picks distinct models, and with same diversity reuses one routing silently", () => {
    const models = preview({ candidates: 3, diversity: "model" });
    expect(new Set(models.items.slice(0, 3).map((item) => item.model)).size).toBe(3);
    expect(models.tournament_groups?.solve.diversity).toBe("model");
    const same = preview({ candidates: 3, diversity: "same" });
    expect(new Set(same.items.slice(0, 3).map((item) => item.model)).size).toBe(1);
    expect(same.warnings.join("\n")).not.toContain("tournament diversity");
  });

  it("skips a candidate harness that is not installed when looking for another vendor", () => {
    const healthByHarness = Object.fromEntries(Object.keys(config.harnesses).map((id) => [id, health(id)]));
    const first = preview({ candidates: 2 }, { healthByHarness });
    const secondHarness = first.items[1].harness;
    const plan = preview({ candidates: 2 }, { healthByHarness: { ...healthByHarness, [secondHarness]: health(secondHarness, { installed: false }) } });
    expect(plan.items[1].harness).not.toBe(secondHarness);
    expect(vendorOf(plan, "solve@2")).not.toBe(vendorOf(plan, "solve@1"));
  });

  it.each([
    ["en", "tournament diversity — candidate solve@2 is not from a distinct vendor (anthropic)",
      "tournament diversity — candidate solve@2 reuses model claude-sonnet-5-5"],
    ["ru", "разнообразие турнира — кандидат solve@2 не от отдельного вендора (anthropic)",
      "разнообразие турнира — кандидат solve@2 повторяет модель claude-sonnet-5-5"],
  ] as const)("degrades gracefully with one vendor (%s): another model first, the same model last", (locale, sharedVendor, sameModel) => {
    const singleVendor = preview({ candidates: 2 }, { locale, config: onlyModels("claude-sonnet-5-5", "claude-opus-5-5") });
    expect(singleVendor.items.slice(0, 2).map((item) => item.model)).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(singleVendor.items[1].warnings).toContainEqual(expect.stringContaining(sharedVendor));
    // The judge cannot leave the candidates' vendor either, so the existing self-review check flags it.
    expect(singleVendor.items[2].warnings).toContainEqual(expect.stringMatching(locale === "en" ? /^self-review/ : /^саморевью/));
    expect(singleVendor.launchable).toBe(true);

    const singleModel = preview({ candidates: 2 }, { locale, config: onlyModels("claude-sonnet-5-5") });
    expect(singleModel.items.map((item) => item.model)).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5"]);
    expect(singleModel.items[1].warnings).toContainEqual(expect.stringContaining(sameModel));
    expect(singleModel.items[0].warnings.join("\n")).not.toContain(locale === "en" ? "tournament diversity" : "разнообразие турнира");
  });

  it("keeps an explicit model override on every candidate and says the attempts are not independent", () => {
    const plan = preview({ candidates: 2, override: { model: "gpt-6.2-sol" } });
    expect(plan.items.slice(0, 2).map((item) => item.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect(plan.items[1].warnings).toContainEqual(expect.stringContaining("reuses model gpt-6.2-sol"));
    expect(plan.items[2].model).not.toBe("gpt-6.2-sol");
    expect(vendorOf(plan, "solve.judge")).not.toBe("openai");
  });

  it("lets routes[author role] seed candidate 1 while the other candidates still find a distinct vendor, with no false warning", () => {
    const plan = preview({ candidates: 3 }, { routes: { implementation: { model: "gpt-6.2-sol" } } });
    const candidates = plan.items.slice(0, 3);
    expect(candidates[0]).toMatchObject({ model: "gpt-6.2-sol", selection_source: "route" });
    expect(new Set(["solve@1", "solve@2", "solve@3"].map((id) => vendorOf(plan, id))).size).toBe(3);
    expect(plan.warnings.join("\n")).not.toMatch(/tournament diversity/);
    expect(candidates.flatMap((item) => item.warnings).join("\n")).not.toMatch(/reuses model|not from a distinct vendor/);
  });

  it("keeps the plan route for every candidate when no other model exists, and says so", () => {
    const plan = preview({ candidates: 2 }, { config: onlyModels("gpt-6.2-sol"), routes: { implementation: { model: "gpt-6.2-sol" } } });
    expect(plan.items.slice(0, 2).map((item) => item.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect(plan.items[1].warnings).toContainEqual(expect.stringContaining("reuses model gpt-6.2-sol"));
  });

  it("adds a second reversed-order judge and points downstream dependencies at both judges", () => {
    const plan = preview({ candidates: 2, judge_permutations: 2 }, { extra: [
      { id: "merge", title: "Merge", task_type: "review", depends_on: ["solve"] },
      { id: "inspect", title: "Inspect", task_type: "review", cwd_from: "solve@2" },
    ] });
    expect(plan.waves).toEqual([["solve@1", "solve@2"], ["solve.judge", "solve.judge#2", "inspect"], ["merge"]]);
    expect(plan.items.find((item) => item.id === "solve.judge#2")).toMatchObject({
      title: "Fix [blind judge, reversed order]", is_judge: true, judge_permutation: 2, judge_candidates: ["solve@1", "solve@2"],
    });
    expect(plan.items.find((item) => item.id === "merge")?.depends_on).toEqual(["solve.judge", "solve.judge#2"]);
    expect(plan.items.find((item) => item.id === "inspect")).toMatchObject({ cwd_from: "solve@2", depends_on: ["solve@2"] });
    expect(plan.tournament_groups?.solve.judge_ids).toEqual(["solve.judge", "solve.judge#2"]);
  });

  it("forces shared candidates into worktrees and rejects invalid tournament shapes", () => {
    const forced = preview({ candidates: 2, isolation: "shared" });
    for (const item of forced.items.slice(0, 2)) {
      expect(item).toMatchObject({ isolation: "worktree", isolation_source: "recommended" });
      expect(item.warnings).toContain('tournament candidates cannot share a checkout — isolation "shared" was replaced by "worktree"');
    }
    expectPlanError(() => preview({ candidates: 2, shards: 2 }), "PLAN_REQUIRED", /shards and candidates cannot be combined/);
    expectPlanError(() => preview({ candidates: MAX_CANDIDATES + 1 }), "PLAN_REQUIRED", /candidates must be an integer from 1 to 4/);
    for (const candidates of [0, 2.5]) expectPlanError(() => preview({ candidates }), "PLAN_REQUIRED", /candidates must be an integer/);
    expectPlanError(() => preview({ candidates: 2, mode: "readonly" }), "PLAN_REQUIRED", /cannot be combined with mode "readonly"/);
    expectPlanError(() => preview({ candidates: 2 }, { extra: [{ id: "x", title: "x", task_type: "review", cwd_from: "solve" }] }),
      "PLAN_REQUIRED", /cwd_from "solve" expands to several subtasks \(solve@1, solve@2\)/);
    expectPlanError(() => preview({ candidates: 2 }, { extra: [{ id: "solve@1", title: "x", task_type: "review" }] }),
      "PLAN_REQUIRED", /"solve@1": it collides with a generated .*candidate id/);
    expectPlanError(() => preview({ candidates: 2 }, { extra: [{ id: "solve.judge", title: "x", task_type: "review" }] }),
      "PLAN_REQUIRED", /"solve\.judge": it collides/);
  });

  it("treats candidates: 1 as an ordinary subtask", () => {
    const plan = preview({ candidates: 1 });
    expect(plan.items.map((item) => item.id)).toEqual(["solve"]);
    expect(plan).not.toHaveProperty("tournament_groups");
    expect(plan.items[0]).not.toHaveProperty("tournament_group");
  });

  it("does not flag the shared scope of one tournament's candidates as an overlap", () => {
    const plan = preview({ candidates: 3, scope: ["src/**"] }, { extra: [
      { id: "other", title: "Other", task_type: "implementation", scope: ["src/a.ts"] },
    ] });
    const overlaps = plan.warnings.filter((warning) => warning.startsWith("scope_overlap"));
    expect(overlaps).toEqual(["solve@1", "solve@2", "solve@3"].map((id) => expect.stringContaining(`scope_overlap (${id}/other)`)));
  });
});

describe("explicit routing: direct subtask route and plan-level routes", () => {
  const config = loadConfig();
  const task = (fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput => ({ id: "t", title: "t", task_type: "implementation", ...fields });
  const only = (subtask: PlanSubtaskInput, extra: Partial<Parameters<typeof buildPlanPreview>[0]> = {}) =>
    buildPlanPreview({ config, subtasks: [subtask], ...extra }).items[0];

  it("takes a direct model, harness and effort as an override, exactly like override.*", () => {
    expect(only(task({ model: "gpt-6.2-sol", effort: "high" }))).toMatchObject({ harness: "codex", model: "gpt-6.2-sol", effort: "high", selection_source: "override" });
    expect(only(task({ harness: "codex" }))).toMatchObject({ harness: "codex", selection_source: "override" });
    expect(only(task({ harness: "codex", model: "gpt-6.2-sol", effort: "low" }))).toMatchObject({ model: "gpt-6.2-sol", effort: "low", selection_source: "override" });
    const viaOverride = only(task({ override: { model: "gpt-6.2-sol", effort: "high" } }));
    const direct = only(task({ model: "gpt-6.2-sol", effort: "high" }));
    expect({ ...direct, warnings: [] }).toEqual({ ...viaOverride, warnings: [] });
  });

  it("refuses a model that does not belong to the named harness", () => {
    expectPlanError(() => only(task({ harness: "claude", model: "gpt-6.2-sol" })), "MODEL_UNSUPPORTED", /belongs to harness/);
  });

  it.each([
    ["model", { model: "gpt-6.2-sol", override: { model: "claude-opus-5-5" } }, /model "gpt-6\.2-sol" conflicts with override\.model/],
    ["effort", { effort: "low", override: { effort: "high" } }, /effort "low" conflicts with override\.effort/],
    ["harness", { harness: "codex", override: { harness: "claude" } }, /harness "codex" conflicts with override\.harness/],
  ] satisfies Array<[string, Partial<PlanSubtaskInput>, RegExp]>)("refuses a direct %s that disagrees with override as INVALID_INPUT", (field, fields, message) => {
    expectPlanError(() => only(task(fields)), "INVALID_INPUT", message);
    try {
      only(task(fields));
    } catch (error) {
      expect((error as PlanPreviewError).structured.details).toMatchObject({ subtask_id: "t", field });
    }
  });

  it("accepts the same value named in both places, a blank value is refused", () => {
    expect(only(task({ model: "gpt-6.2-sol", effort: "high", override: { model: "gpt-6.2-sol", effort: "high" } }))).toMatchObject({
      model: "gpt-6.2-sol", effort: "high", selection_source: "override",
    });
    expectPlanError(() => only(task({ model: "  " })), "INVALID_INPUT", /model must be a non-empty string/);
  });

  it("routes a role through routes[role], resolves aliases to the canonical role and keeps the pool for every other role", () => {
    const routes = { backend: { model: "gpt-6.2-sol", effort: "medium" } };
    const plan = buildPlanPreview({ config, routes, subtasks: [
      task(),
      task({ id: "alias", task_type: "backend" }),
      task({ id: "other", task_type: "codebase_qa", mode: "readonly" }),
    ] });
    for (const id of ["t", "alias"]) {
      expect(plan.items.find((entry) => entry.id === id)).toMatchObject({ harness: "codex", model: "gpt-6.2-sol", effort: "medium", selection_source: "route" });
    }
    expect(plan.items.find((entry) => entry.id === "other")?.selection_source).toBe("pool");
    // The same route written under the canonical role name is the identical plan.
    const canonical = buildPlanPreview({ config, routes: { implementation: routes.backend }, subtasks: [task()] });
    expect(canonical.items[0]).toEqual(buildPlanPreview({ config, routes, subtasks: [task()] }).items[0]);
  });

  it("lets a subtask's effort refine its role's route and its own model outrank the route", () => {
    const routes = { implementation: { model: "gpt-6.2-sol", effort: "low" } };
    expect(only(task({ effort: "high" }), { routes })).toMatchObject({ model: "gpt-6.2-sol", effort: "high", selection_source: "route" });
    expect(only(task({ model: "claude-opus-5-5" }), { routes })).toMatchObject({ model: "claude-opus-5-5", selection_source: "override" });
  });

  it("refuses two route keys that name one canonical role, an unknown role and an unknown model", () => {
    const duplicate = { backend: { model: "gpt-6.2-sol" }, implementation: { model: "claude-opus-5-5" } };
    expectPlanError(() => only(task(), { routes: duplicate }), "INVALID_INPUT", /both name the role "implementation"/);
    expectPlanError(() => only(task(), { routes: { wizardry: { model: "gpt-6.2-sol" } } }), "INVALID_INPUT", /unknown role "wizardry"/);
    expectPlanError(() => only(task(), { routes: { implementation: { model: "no-such-model-9" } } }), "MODEL_UNSUPPORTED", /unknown model "no-such-model-9"/);
    expectPlanError(() => only(task(), { routes: [] as never }), "INVALID_INPUT", /routes must be an object/);
  });
});

describe("route admission on the effort an Antigravity model name pins", () => {
  const NEON = "agy-gemini-4-neon";
  /** The catalog config with the Antigravity model renamed to a CLI model that pins `suffix`, plus extra `[defaults]` lines. */
  async function pinnedConfig(suffix: string, defaults = ""): Promise<ConfigSnapshot> {
    const directory = await mkdtemp(join(tmpdir(), "orch-pinned-effort-"));
    try {
      const userPath = join(directory, "models.toml");
      await writeFile(userPath, `[defaults]\n${defaults}\n[models.${JSON.stringify(NEON)}]\ncli_model = "gemini-4-neon-${suffix}"\n`);
      const snapshot = new ConfigManager({ defaultPath: CATALOG_PATH, userPath, now: () => FRESH_DATE }).load();
      expect(snapshot.config_warnings).toEqual([]);
      return snapshot;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it("refuses a pinned max under defaults.max_effort, exactly like the runtime gate, and reports the native effort", async () => {
    const config = await pinnedConfig("max", 'max_effort = "medium"');
    const [row] = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Design", task_type: "architecture", model: NEON, effort: "medium" }] }).items;
    expect(row).toMatchObject({
      model: NEON, effort: "medium", native_effort: "max", launchable: false, blocked_reason: "CAPABILITY_MISMATCH",
      missing_capabilities: ["policy:max_effort"],
    });
    expect(row.warnings.join("\n")).toContain("effort max above the ceiling medium");

    // Negative control: a pinned effort inside the ceiling is launchable and reports no separate native effort.
    const [allowed] = buildPlanPreview({
      config: await pinnedConfig("low", 'max_effort = "medium"'),
      subtasks: [{ id: "a", title: "Design", task_type: "architecture", model: NEON, effort: "medium" }],
    }).items;
    expect(allowed).toMatchObject({ model: NEON, effort: "medium", native_effort: "low" });
    expect(allowed).not.toHaveProperty("launchable");
  });

  /** Only `soleId` stays enabled, so the pool has nothing else to pick and a skipped card can only come back through the fallback. */
  function onlyEnabled(config: ConfigSnapshot, soleId: string): ConfigSnapshot {
    for (const [id, model] of Object.entries(config.models)) model.enabled = id === soleId;
    return config;
  }

  it("never revives a card that runs at max natively through the empty-pool fallback: the row is blocked, not launched at max", async () => {
    const architecture = { id: "a", title: "Design", task_type: "architecture" } as const;
    // An Antigravity card advertising medium whose CLI model name pins -max: the pool skips it, the fallback still shows it.
    const advertisingMedium = await pinnedConfig("max");
    advertisingMedium.models[NEON] = { ...advertisingMedium.models[NEON], efforts: ["medium"], default_effort: "medium" };
    const [pinned] = buildPlanPreview({ config: onlyEnabled(advertisingMedium, NEON), subtasks: [architecture] }).items;
    expect(pinned).toMatchObject({
      model: NEON, effort: "medium", native_effort: "max", selection_source: "pool", launchable: false,
      blocked_reason: "CAPABILITY_MISMATCH", missing_capabilities: ["implicit_effort:max"],
    });
    expect(pinned.warnings.join("\n")).toContain("implicit_max_effort");

    // A card whose only effort is max: the same.
    const maxOnly = await pinnedConfig("medium");
    maxOnly.models[NEON] = { ...maxOnly.models[NEON], cli_model: "gemini-4-neon", efforts: ["max"], default_effort: "max" };
    const plan = buildPlanPreview({ config: onlyEnabled(maxOnly, NEON), subtasks: [architecture] });
    expect(plan.items[0]).toMatchObject({
      model: NEON, effort: "max", selection_source: "pool", launchable: false, missing_capabilities: ["implicit_effort:max"],
    });
    expect(plan.launchable).toBe(false);

    // An explicit request for max is the caller's own choice and still works: the same card, named, at effort max.
    const [explicit] = buildPlanPreview({
      config: onlyEnabled(maxOnly, NEON), subtasks: [{ ...architecture, model: NEON, effort: "max" }],
    }).items;
    expect(explicit).toMatchObject({ model: NEON, effort: "max", selection_source: "override" });
    expect(explicit).not.toHaveProperty("launchable");
    const [explicitPinned] = buildPlanPreview({
      config: onlyEnabled(await pinnedConfig("max"), NEON), subtasks: [{ ...architecture, model: NEON, effort: "medium" }],
    }).items;
    expect(explicitPinned).toMatchObject({ model: NEON, native_effort: "max", selection_source: "override" });
    expect(explicitPinned).not.toHaveProperty("launchable");
  });

  it("judges the adapter's effort aliases natively: `maximum` is max (Antigravity, Claude) and `off` is low (Antigravity)", async () => {
    const architecture = { id: "a", title: "Design", task_type: "architecture" } as const;
    const withEfforts = async (modelId: string, efforts: string[], defaults = ""): Promise<ConfigSnapshot> => {
      const config = await pinnedConfig("medium", defaults);
      config.models[NEON] = { ...config.models[NEON], cli_model: "gemini-4-neon", efforts: ["medium"], default_effort: "medium" };
      config.models[modelId] = { ...config.models[modelId], efforts, default_effort: efforts[0] };
      return onlyEnabled(config, modelId);
    };
    for (const modelId of [NEON, "claude-opus-5-5"]) {
      // Held to defaults.max_effort as the max it runs at, and reported as the native effort.
      const [capped] = buildPlanPreview({
        config: await withEfforts(modelId, ["maximum", "medium"], 'max_effort = "medium"'),
        subtasks: [{ ...architecture, model: modelId, effort: "maximum" }],
      }).items;
      expect(capped, modelId).toMatchObject({
        effort: "maximum", native_effort: "max", launchable: false, blocked_reason: "CAPABILITY_MISMATCH", missing_capabilities: ["policy:max_effort"],
      });
      // Never an implicit pick: a card whose only effort is `maximum` is blocked, not launched at max...
      const [implicit] = buildPlanPreview({ config: await withEfforts(modelId, ["maximum"]), subtasks: [architecture] }).items;
      expect(implicit, modelId).toMatchObject({
        model: modelId, native_effort: "max", selection_source: "pool", launchable: false, missing_capabilities: ["implicit_effort:max"],
      });
      // ...while the caller's own explicit choice of that effort still works.
      const [explicit] = buildPlanPreview({
        config: await withEfforts(modelId, ["maximum"]), subtasks: [{ ...architecture, model: modelId, effort: "maximum" }],
      }).items;
      expect(explicit, modelId).toMatchObject({ native_effort: "max", selection_source: "override" });
      expect(explicit).not.toHaveProperty("launchable");
    }
    // `off` on Antigravity runs at low, so a verdict role's medium floor is judged on low.
    const [off] = buildPlanPreview({
      config: await withEfforts(NEON, ["off", "medium"]), subtasks: [{ id: "a", title: "Audit", task_type: "review", model: NEON, effort: "off" }],
    }).items;
    expect(off).toMatchObject({
      effort: "off", native_effort: "low", launchable: false, missing_capabilities: [expect.stringContaining("role_floor: effort low below medium")],
    });
  });

  it("refuses a pinned low suffix on a verdict role below its medium floor, whatever effort the row names", async () => {
    const config = await pinnedConfig("low");
    const [row] = buildPlanPreview({ config, subtasks: [{ id: "a", title: "Audit", task_type: "review", model: NEON, effort: "high" }] }).items;
    expect(row).toMatchObject({
      model: NEON, effort: "high", native_effort: "low", launchable: false, blocked_reason: "CAPABILITY_MISMATCH",
      missing_capabilities: [expect.stringContaining("role_floor: effort low below medium")],
    });
    const [ok] = buildPlanPreview({
      config: await pinnedConfig("high"), subtasks: [{ id: "a", title: "Audit", task_type: "review", model: NEON, effort: "medium" }],
    }).items;
    expect(ok).not.toHaveProperty("launchable");
  });
});

describe("optional readonly leaves", () => {
  const config = loadConfig();
  const leaf = (fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput =>
    ({ id: "extra", title: "Extra recon", task_type: "codebase_qa", mode: "readonly", optional: true, ...fields });
  const writer: PlanSubtaskInput = { id: "w", title: "Write", task_type: "implementation", mode: "write", isolation: "worktree" };
  const refused = (subtasks: PlanSubtaskInput[], message: RegExp) => {
    expectPlanError(() => buildPlanPreview({ config, subtasks }), "INVALID_INPUT", message);
    try {
      buildPlanPreview({ config, subtasks });
    } catch (error) {
      expect((error as PlanPreviewError).structured.details).toMatchObject({ field: "optional" });
    }
  };

  it("accepts optional: true on an independent readonly leaf and reports it on the item", () => {
    const plan = buildPlanPreview({ config, subtasks: [writer, leaf()] });
    expect(plan.items.find((entry) => entry.id === "extra")).toMatchObject({ optional: true });
    expect(plan.items.find((entry) => entry.id === "w")?.optional).toBeUndefined();
    expect(plan.launchable).toBe(true);
    expect(buildPlanPreview({ config, subtasks: [leaf({ optional: false })] }).items[0].optional).toBeUndefined();
  });

  it("refuses it on a write subtask, a tournament candidate, a judge and a verdict gate", () => {
    refused([leaf({ mode: "write", isolation: "worktree" })], /only on a readonly subtask/);
    refused([{ ...writer, id: "solve", candidates: 2, diversity: "same", optional: true }], /readonly subtask|tournament/);
    refused([leaf({ task_type: "judge" })], /judge or a verdict gate/);
    refused([leaf({ output: "verdict" })], /judge or a verdict gate/);
    refused([leaf({ optional: "yes" as never })], /optional must be true or false/);
  });

  it.each([
    ["depends_on", { depends_on: ["extra"] }],
    ["inputs", { inputs: [{ from: "extra", part: "structured" as const }] }],
    ["cwd_from", { cwd_from: "extra" }],
  ] satisfies Array<[string, Partial<PlanSubtaskInput>]>)("refuses it on a node another subtask reaches through %s", (_edge, link) => {
    refused([leaf(), { id: "reader", title: "Read it", task_type: "review", mode: "readonly", ...link }], /subtask "reader" depends on it/);
  });

  it.each([
    ["depends_on", { depends_on: ["extra#1"] }],
    ["inputs", { inputs: [{ from: "extra#2", part: "structured" as const }] }],
  ] satisfies Array<[string, Partial<PlanSubtaskInput>]>)("refuses it on a node another subtask reaches by an expanded shard id through %s", (_edge, link) => {
    refused([leaf({ shards: 2 }), { id: "reader", title: "Read it", task_type: "review", mode: "readonly", ...link }], /subtask "reader" depends on it/);
  });

  it("persists the flag and leaves an optional review out of the writer's integration gates", () => {
    const review: PlanSubtaskInput = { id: "nice_to_have", title: "Extra review", task_type: "review", mode: "readonly", depends_on: ["w"], optional: true };
    const gated = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [writer, { ...review, optional: undefined }] }));
    expect(gated.integration_gates?.by_writer.w.required_reviews).toEqual(["nice_to_have"]);
    const record = buildPersistedPlanRecord(buildPlanPreview({ config, subtasks: [writer, review, leaf()] }));
    expect(record.nodes.nice_to_have.optional).toBe(true);
    expect(record.nodes.extra.optional).toBe(true);
    expect(record.nodes.w.optional).toBeUndefined();
    expect(record.integration_gates?.by_writer.w.required_reviews).toEqual([]);
  });
});

describe("historical v1 plan ledgers", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-v1-ledger-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("loads a plan saved with a preset, its selection record and preset-era selection sources, and a new plan records none of them", async () => {
    const config = loadConfig();
    const plan = buildPlanPreview({ config, subtasks: [
      { id: "a", title: "Design", task_type: "architecture" },
      { id: "b", title: "Write", task_type: "implementation", mode: "write", isolation: "worktree" },
      { id: "c", title: "Check", task_type: "review", depends_on: ["b"] },
    ] });
    const fresh = buildPersistedPlanRecord(plan);
    expect(fresh).not.toHaveProperty("preset");
    expect(fresh).not.toHaveProperty("preset_selection");
    expect(Object.values(fresh.nodes).every((node) => node.selection_source === "pool")).toBe(true);

    const legacy = structuredClone(fresh) as unknown as Record<string, unknown> & { nodes: Record<string, Record<string, unknown>> };
    legacy.preset = "balanced";
    legacy.preset_selection = {
      mode: "auto", requested: "auto", preset: "balanced", rule: "default_preset", reason: "saved before presets were retired",
      skipped: [{ preset: "open-weights", rule: "auto", reason: "not ready" }],
      signals: {
        roles: ["architecture", "implementation", "review"], write_roles: ["implementation"], scope_floor: "fast", visual_review: false,
        complexities: ["standard"], all_subtasks_fast: false,
      },
    };
    legacy.nodes.a.selection_source = "preset";
    legacy.nodes.b.selection_source = "catalog_match";
    legacy.nodes.c.selection_source = "fallback";
    const plansDir = join(root, "plans");
    await mkdir(plansDir, { recursive: true });
    await writeFile(join(plansDir, `${fresh.plan_id}.json`), JSON.stringify(legacy));

    const loaded = await new PlanLedger(plansDir).loadPlan(fresh.plan_id);
    expect(loaded).toBeDefined();
    expect(loaded).toMatchObject({ schema_version: 1, plan_id: fresh.plan_id, preset: "balanced" });
    expect(loaded?.preset_selection).toMatchObject({ mode: "auto", preset: "balanced", rule: "default_preset", skipped: [{ preset: "open-weights" }] });
    expect(["a", "b", "c"].map((id) => loaded?.nodes[id].selection_source)).toEqual(["preset", "catalog_match", "fallback"]);
    expect(loaded?.node_order).toEqual(fresh.node_order);
  });
});
