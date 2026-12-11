import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";

const EXAMPLES_DIR = fileURLToPath(new URL("../../docs/examples/", import.meta.url));

// Every example file must have an entry here, so a new example cannot ship unchecked.
const EXPECTATIONS: Record<string, (config: ConfigSnapshot) => void> = {
  "models.minimal.toml": (config) => {
    expect(config.defaults.locale).toBe("en");
    expect(config.defaults.max_concurrency).toBe(2);
    expect(config.defaults.default_timeout_sec).toBe(600);
    expect(config.defaults_provenance.default_timeout_sec).toBe("overridden");
    expect(config.harnesses.kiro.enabled).toBe(false);
    expect(config.harnesses.kiro.provenance).toBe("overridden");
    expect(config.harnesses.kiro.binary).toBe("kiro-cli");
  },
  "custom-harness.toml": (config) => {
    const harness = config.harnesses["claude-custom"];
    expect(harness).toMatchObject({
      driver: "claude",
      binary: "/usr/local/bin/claude-wrapper",
      enabled: true,
      provenance: "custom",
    });
    const model = config.models["claude-custom-sonnet"];
    expect(model).toMatchObject({
      harness: "claude-custom",
      cli_model: "claude-sonnet-5-5",
      default_effort: "high",
      provenance: "custom",
    });
    expect(model.efforts).toContain(model.default_effort);
  },
  "freehand-multi-provider.toml": (config) => {
    const harnesses = {
      "freehand-chatgpt": { default_upstream_provider: "openai-responses", auth_mode: "chatgpt" },
      "freehand-anthropic": {
        default_upstream_provider: "anthropic", api_base: "https://api.z.ai/api/anthropic", api_key_env: "ZAI_API_KEY", max_concurrency: 1,
      },
      "freehand-deepseek": {
        default_upstream_provider: "openai-chat", api_base: "https://api.deepseek.com/v1", api_key_env: "DEEPSEEK_API_KEY",
      },
      "freehand-ollama": { default_upstream_provider: "openai-chat", api_base: "http://localhost:11434/v1", auth_mode: "none" },
    };
    expect(Object.keys(config.harnesses).filter((id) => config.harnesses[id].provenance === "custom").sort())
      .toEqual(Object.keys(harnesses).sort());
    for (const [id, endpoint] of Object.entries(harnesses)) {
      expect(config.harnesses[id]).toMatchObject({ driver: "freehand", binary: "freehand", enabled: true, extra_args: [], ...endpoint });
      expect(config.harnesses[id]).not.toHaveProperty("custom", true);
    }
    const models = {
      "freehand-chatgpt-sol": { harness: "freehand-chatgpt", cli_model: "gpt-6.2-sol", vendor_family: "openai", context_window: 256000, default_effort: "medium" },
      "freehand-anthropic-glm": { harness: "freehand-anthropic", cli_model: "glm-5.4", vendor_family: "zhipu", context_window: 200000, default_effort: "high" },
      "freehand-deepseek-chat": { harness: "freehand-deepseek", cli_model: "deepseek-chat", vendor_family: "deepseek", context_window: 128000 },
      "freehand-ollama-local": { harness: "freehand-ollama", cli_model: "qwen3-coder", vendor_family: "alibaba", context_window: 32768 },
    };
    expect(Object.keys(config.models).filter((id) => config.models[id].provenance === "custom").sort()).toEqual(Object.keys(models).sort());
    for (const [id, route] of Object.entries(models)) {
      expect(config.models[id]).toMatchObject({ custom: true, enabled: true, default_effort: "default", ...route });
      expect(config.models[id].efforts).toContain(config.models[id].default_effort);
    }
    for (const [id, harness] of Object.entries(config.harnesses)) {
      if (harness.provenance !== "custom" || !harness.enabled) continue;
      expect(Object.values(config.models).some((model) =>
        model.harness === id && model.enabled && model.efforts.includes(model.default_effort)), id).toBe(true);
    }
  },
  "evolution-defaults.toml": (config) => {
    expect(config.defaults.stuck_detection).toBe("terminate");
    expect(config.defaults.allow_integrate_apply).toBe(false);
    expect(config.defaults_provenance.stuck_detection).toBe("overridden");
    expect(config.defaults_provenance.allow_integrate_apply).toBe("overridden");
    // Untouched defaults stay inherited.
    expect(config.defaults.default_timeout_sec).toBe(900);
    expect(config.defaults_provenance.default_timeout_sec).not.toBe("overridden");
  },
  "pool-routing.toml": (config) => {
    expect(config.defaults).toMatchObject({
      enforce_role_floors: true,
      max_node_reroutes: 4,
      max_cost_tier: "high",
      max_effort: "xhigh",
      allowed_vendors: ["anthropic", "openai", "google"],
      role_personas: "configured",
    });
    expect(config.defaults_provenance.max_cost_tier).toBe("overridden");
    expect(config.defaults_provenance.allowed_vendors).toBe("overridden");
    const sonnet = config.models["claude-sonnet-5-5"];
    expect(sonnet).toMatchObject({
      provenance: "overridden",
      role_fit: { implementation: 3, testing: 3, frontend: 2, debugging: 2, review: 1 },
      speed_tier: "medium",
      avoid_roles: ["security", "judge"],
      effort_profile: { max: { avoid: true }, xhigh: { rel_cost: 1.8, rel_latency: 1.5 } },
    });
    expect(config.models["claude-haiku-5-5"]).toMatchObject({
      provenance: "overridden",
      role_fit: { quick: 3, repo_recon: 3, codebase_qa: 2 },
      speed_tier: "fast",
      avoid_roles: ["security", "review", "spec_review", "judge"],
    });
    expect(config.roles).toEqual({
      review: {
        prefer_models: ["gpt-6.2-sol", "claude-opus-5-5"],
        persona: "file",
        persona_file: "~/.config/orchestrator-mcp/personas/review.md",
        skill_hints: ["delivery-verification"],
      },
      implementation: { prefer_models: ["claude-sonnet-5-5", "gpt-6.2-sol"], persona: "builtin", skill_hints: ["pattern-transfer"] },
      quick: { prefer_models: ["claude-haiku-5-5"], persona: "none" },
    });
    // Every preferred model is a real, enabled catalog entry.
    for (const role of Object.values(config.roles)) {
      for (const id of role.prefer_models ?? []) expect(config.models[id]?.enabled, id).toBe(true);
    }
    // Untouched defaults stay inherited.
    expect(config.defaults.default_timeout_sec).toBe(900);
  },
};

const exampleFiles = readdirSync(EXAMPLES_DIR).filter((name) => name.endsWith(".toml")).sort();

function loadWithUserConfig(userPath: string): ConfigSnapshot {
  return new ConfigManager({ userPath }).load();
}

describe("docs/examples TOML files", () => {
  it("covers every example file with an expectation", () => {
    expect(exampleFiles.length).toBeGreaterThan(0);
    expect(exampleFiles).toEqual(Object.keys(EXPECTATIONS).sort());
  });

  it.each(exampleFiles)("%s loads with zero config_warnings, quarantine, and deprecations and applies its override", (name) => {
    const config = loadWithUserConfig(join(EXAMPLES_DIR, name));
    expect(config.cold_start_fallback).toBe(false);
    expect(config.config_warnings).toEqual([]);
    expect(config.quarantined).toEqual([]);
    expect(config.config_deprecations).toEqual([]);
    EXPECTATIONS[name](config);
  });

  it("ships no example that still teaches the retired routing presets", () => {
    for (const name of exampleFiles) {
      const source = readFileSync(join(EXAMPLES_DIR, name), "utf8");
      expect(source, name).not.toMatch(/^\s*\[presets[.\]]|^\s*(default_preset|auto_presets)\s*=|^\s*\[defaults\.auto_presets\]/m);
    }
  });

  describe("negative control", () => {
    let scratch: string | undefined;
    afterEach(() => {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      scratch = undefined;
    });

    it("reports a config warning and quarantines the role when a role table of the pool example is broken", () => {
      scratch = mkdtempSync(join(tmpdir(), "orch-docs-examples-"));
      const broken = join(scratch, "models.toml");
      const source = readFileSync(join(EXAMPLES_DIR, "pool-routing.toml"), "utf8");
      const edited = source.replace('persona = "none"', 'persona = "bogus"');
      expect(edited).not.toBe(source);
      writeFileSync(broken, edited);
      const config = loadWithUserConfig(broken);
      expect(config.config_warnings).toHaveLength(1);
      expect(config.config_warnings[0]).toMatch(/Quarantined roles\.quick/);
      expect(config.quarantined).toEqual([expect.objectContaining({ section: "roles", id: "quick" })]);
      // Only the broken table is dropped; the rest of the example still applies.
      expect(config.roles.quick).toBeUndefined();
      expect(config.roles.review.prefer_models).toEqual(["gpt-6.2-sol", "claude-opus-5-5"]);
      expect(config.defaults.max_cost_tier).toBe("high");
    });
  });
});
