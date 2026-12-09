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
  "preset-role.toml": (config) => {
    const preset = config.presets.balanced;
    expect(preset.roles.quick).toEqual({ harness: "claude", model: "claude-sonnet-5-5", effort: "medium" });
    expect(preset.provenance).toBe("overridden");
    // Other roles stay inherited from the built-in catalog.
    expect(preset.roles.implementation).toEqual({ harness: "claude", model: "claude-sonnet-5-5", effort: "high" });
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

  it.each(exampleFiles)("%s loads with zero config_warnings and applies its override", (name) => {
    const config = loadWithUserConfig(join(EXAMPLES_DIR, name));
    expect(config.config_warnings).toEqual([]);
    EXPECTATIONS[name](config);
  });

  describe("negative control", () => {
    let scratch: string | undefined;
    afterEach(() => {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      scratch = undefined;
    });

    it("reports a config warning when a preset role breaks the harness/model invariant", () => {
      scratch = mkdtempSync(join(tmpdir(), "orch-docs-examples-"));
      const broken = join(scratch, "models.toml");
      const source = readFileSync(join(EXAMPLES_DIR, "preset-role.toml"), "utf8");
      writeFileSync(broken, source.replace('harness = "claude"', 'harness = "codex"'));
      const config = loadWithUserConfig(broken);
      expect(config.config_warnings).toHaveLength(1);
      expect(config.config_warnings[0]).toMatch(/does not match model/);
      expect(config.presets.balanced.roles.quick.model).toBe("claude-haiku-5-5");
    });
  });
});
