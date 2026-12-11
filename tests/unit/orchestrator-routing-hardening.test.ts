import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import type { AdapterRegistryLike } from "../../src/adapters/types.js";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import { DRIVER_METADATA } from "../../src/drivers.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import {
  buildPlanPreview, normalizeHostVendor, type PlanPreviewItem, type PlanPreviewResult, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import { inferVendorFamily } from "../../src/roles/registry.js";
import { MAX_SYSTEM_CONTEXT_BYTES, OrchestratorRunner, assertSystemContextFits } from "../../src/runtime/runner.js";
import type { DriverKind, HarnessHealth } from "../../src/types.js";

/**
 * Routing diagnostics and hardening: the retired preset-era diagnostics stay gone, the narrowed design consultation
 * advisors (partial vendor duplication, peer-aware alternatives), `requires` composed with reviewer independence, the
 * Antigravity readonly MCP warning, quorum vendor normalization and the system_context byte cap.
 */

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");
const HARNESSES = ["claude", "codex", "dsh", "pi", "antigravity"] as const;

function loadConfig(): ConfigSnapshot {
  return new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load();
}

function health(harness: string, fields: Partial<HarnessHealth> = {}): HarnessHealth {
  return {
    harness, driver: harness as DriverKind, enabled: true, installed: true, auth_status: "ready",
    security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: FRESH_DATE.toISOString(), ...fields,
  };
}

function allHealth(overrides: Partial<Record<string, Partial<HarnessHealth>>> = {}): Record<string, HarnessHealth> {
  return Object.fromEntries(HARNESSES.map((id) => [id, health(id, overrides[id])]));
}

function preview(subtasks: PlanSubtaskInput[], extra: Partial<Parameters<typeof buildPlanPreview>[0]> = {}): PlanPreviewResult {
  return buildPlanPreview({ config: loadConfig(), healthByHarness: allHealth(), subtasks, ...extra });
}

const row = (id: string, task_type: string, fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput =>
  ({ id, title: id, task_type, mode: "readonly", ...fields });

function item(plan: PlanPreviewResult, id: string): PlanPreviewItem {
  const found = plan.items.find((entry) => entry.id === id);
  if (!found) throw new Error(`no item ${id}`);
  return found;
}

function vendorOf(config: ConfigSnapshot, harness: string, modelId: string): string {
  return inferVendorFamily(config.models[modelId], config.harnesses[harness].driver, config.harnesses[harness].default_upstream_provider);
}

const HOST_VENDOR_WARNING = /advisor is from the same vendor/;
const PARTIAL_DUPLICATION = /several advisors resolve to one vendor \(anthropic\)/;
const MCP_VISIBLE = /configured MCP servers may remain visible to this readonly worker/;

describe("retired preset-era plan diagnostics", () => {
  it("no longer reports unrouted ready harnesses: every ready model is already in the pool", () => {
    // Antigravity is ready and no preset role routes there; under pool-first routing that is no longer a diagnostic at all.
    const plan = preview([row("q", "codebase_qa")]);
    expect(plan).not.toHaveProperty("unrouted_ready_harnesses");
    expect(plan).not.toHaveProperty("preset");
    expect(plan).not.toHaveProperty("preset_selection");
    expect(plan.items.every((entry) => entry.selection_source === "pool")).toBe(true);
    const pinned = preview([row("q", "codebase_qa", { override: { harness: "antigravity", model: "agy-gemini-4-argon" } })]);
    expect(pinned).not.toHaveProperty("unrouted_ready_harnesses");
    expect(item(pinned, "q")).toMatchObject({ harness: "antigravity", selection_source: "override" });
    expect(preview([row("q", "codebase_qa")], { healthByHarness: undefined })).not.toHaveProperty("unrouted_ready_harnesses");
  });

  it("lets a legacy preset argument through with a deprecation notice and never as a routing input", () => {
    const plain = preview([row("q", "codebase_qa")]);
    const legacy = preview([row("q", "codebase_qa")], { preset: "open-weights" });
    expect(legacy.deprecations).toEqual([{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }]);
    expect(item(legacy, "q")).toMatchObject({ harness: item(plain, "q").harness, model: item(plain, "q").model, selection_source: "pool" });
  });
});

describe("design consultation advisors", () => {
  it("never flags research, ui_review, spec_review or judge rows as advisors on the host vendor", () => {
    const config = loadConfig();
    const plan = preview([
      row("arch", "architecture"),
      row("facts", "research"),
      row("look", "ui_review"),
      row("spec", "spec_review"),
      row("pick", "judge"),
    ], { intent: "design_consult", host_vendor: "google" });
    for (const id of ["facts", "look", "spec", "pick"]) {
      expect(item(plan, id).warnings.some((warning) => HOST_VENDOR_WARNING.test(warning)), id).toBe(false);
    }
    // Negative control: the research row really is on the host's vendor, and an advisor role there is still flagged.
    expect(vendorOf(config, item(plan, "facts").harness, item(plan, "facts").model)).toBe("google");
    const advisorOnHost = preview([
      row("arch", "architecture", { override: { harness: "pi", model: "pi-gemini-4-argon" } }), row("second", "second_opinion"),
    ], { intent: "design_consult", host_vendor: "google" });
    expect(item(advisorOnHost, "arch").warnings.some((warning) => HOST_VENDOR_WARNING.test(warning))).toBe(true);
  });

  it("flags every advisor sharing a vendor in a three-advisor consultation, and replaces them with none of the peers' vendors", () => {
    const config = loadConfig();
    // Two advisors are pinned to one vendor (the pool would otherwise spread them over three), the third is routed by the pool.
    const plan = preview([
      row("arch", "architecture", { override: { model: "claude-opus-5-5" } }),
      row("cause", "root_cause", { override: { model: "claude-sonnet-5-5" } }),
      row("second", "second_opinion"),
    ], { intent: "design_consult" });
    const vendors = Object.fromEntries(plan.items.map((entry) => [entry.id, vendorOf(config, entry.harness, entry.model)]));
    expect(vendors.arch).toBe("anthropic");
    expect(vendors.cause).toBe("anthropic");
    expect(vendors.second).not.toBe("anthropic");
    for (const id of ["arch", "cause"]) {
      expect(item(plan, id).warnings.some((warning) => PARTIAL_DUPLICATION.test(warning)), id).toBe(true);
      const alternatives = item(plan, id).alternatives;
      expect(alternatives.length, id).toBeGreaterThan(0);
      for (const alternative of alternatives) {
        const vendor = vendorOf(config, alternative.harness, alternative.model);
        expect([vendors.arch, vendors.second], `${id} -> ${alternative.model}`).not.toContain(vendor);
      }
    }
    expect(item(plan, "second").warnings.some((warning) => /advisors resolve to one vendor/.test(warning))).toBe(false);
  });
});

describe("requires composed with reviewer independence", () => {
  it("routes a unified delta review with requires to a capable vendor independent of its author", () => {
    const config = loadConfig();
    const plan = preview([
      row("author", "frontend", { mode: "write", prompt: "Build the page.", scope: ["src/page.ts"], override: { model: "gpt-6.2-sol" } }),
      row("unified_review_r2", "review", { depends_on: ["author"], requires: { shell: "readonly" } }),
    ]);
    const author = item(plan, "author");
    const reviewer = item(plan, "unified_review_r2");
    expect(vendorOf(config, author.harness, author.model)).toBe("openai");
    expect(vendorOf(config, reviewer.harness, reviewer.model)).not.toBe("openai");
    // Capable of a readonly shell (only codex and dsh are), and not the author's codex.
    expect(reviewer.harness).toBe("dsh");
    expect(reviewer.missing_capabilities ?? []).toEqual([]);
    expect(reviewer.blocked_reason).toBeUndefined();
    expect(plan.launchable).toBe(true);
    expect(reviewer.warnings.some((warning) => /not independent|same vendor/i.test(warning))).toBe(false);
  });
});

describe("Antigravity readonly rows", () => {
  it("warn that configured MCP servers may stay visible, and other drivers do not", () => {
    const plan = preview([
      row("agy", "codebase_qa", { override: { harness: "antigravity", model: "agy-gemini-4-argon" } }),
      row("codex", "codebase_qa", { override: { harness: "codex", model: "gpt-6.2-sol" } }),
    ]);
    expect(DRIVER_METADATA.antigravity.mcpIsolation).toBe("none");
    expect(item(plan, "agy").warnings.some((warning) => MCP_VISIBLE.test(warning))).toBe(true);
    expect(item(plan, "codex").warnings.some((warning) => MCP_VISIBLE.test(warning))).toBe(false);
  });
});

describe("vendor normalization for quorum", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-quorum-vendor-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("maps agy, antigravity and Google to the google family in preview and quorum alike", async () => {
    for (const label of ["agy", "antigravity", " Google "]) expect(normalizeHostVendor(label), label).toBe("google");
    expect(normalizeHostVendor("codex")).toBe("openai");
    const runner = new OrchestratorRunner({
      configManager: new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH }),
      adapterRegistry: new AdapterRegistry(), runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    try {
      const policy = (runner as unknown as {
        quorumPolicy(options: object, states: unknown[], saved?: string): { hostVendor?: string; requiredVendors: string[] };
      }).quorumPolicy({ hostVendor: "agy", requiredVendors: ["antigravity", "codex", "Claude", "google"] }, []);
      expect(policy.hostVendor).toBe("google");
      // The host's own family is never a required independent vendor, whatever alias named it.
      expect(policy.requiredVendors).toEqual(["openai", "anthropic"]);
    } finally {
      await runner.shutdown();
    }
  });
});

describe("caller system_context byte cap", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-system-context-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("accepts exactly 32 KiB of UTF-8 and refuses one byte more before admission, naming the limit and the size", async () => {
    expect(MAX_SYSTEM_CONTEXT_BYTES).toBe(32 * 1024);
    const atLimit = "é".repeat(MAX_SYSTEM_CONTEXT_BYTES / 2);
    expect(Buffer.byteLength(atLimit)).toBe(MAX_SYSTEM_CONTEXT_BYTES);
    expect(() => assertSystemContextFits(atLimit)).not.toThrow();
    expect(() => assertSystemContextFits(undefined)).not.toThrow();
    const over = `${atLimit}x`;
    expect(() => assertSystemContextFits(over)).toThrow(expect.objectContaining({
      code: "INVALID_INPUT", message: expect.stringContaining(`system_context is ${MAX_SYSTEM_CONTEXT_BYTES + 1} bytes`),
    }));

    const runner = new OrchestratorRunner({
      configManager: new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH }),
      adapterRegistry: new AdapterRegistry(), runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    try {
      await expect(runner.run({ harness: "codex", model: "gpt-6.2-sol", mode: "readonly", cwd: root, prompt: "hi", system_context: over }))
        .rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining(`limit is ${MAX_SYSTEM_CONTEXT_BYTES} bytes`) });
      expect(runner.listJobs()).toEqual([]);
    } finally {
      await runner.shutdown();
    }
  });
});

describe("orch_catalog full: no preset routing surface", () => {
  let root: string;
  let client: Client;
  let close: () => Promise<void>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-catalog-routes-"));
    const configPath = join(root, "override.toml");
    await writeFile(configPath, "");
    const configManager = new ConfigManager({ userPath: configPath });
    const registry = new AdapterRegistry();
    const fake: AdapterRegistryLike = {
      get: (driver) => registry.get(driver),
      probeHarness: async (id, harness) => ({
        ...health(id, { driver: harness.driver }), installed: (HARNESSES as readonly string[]).includes(id),
        contract: DRIVER_METADATA[harness.driver].contract,
      }),
      getCachedHealth: () => undefined,
    };
    const runner = new OrchestratorRunner({
      configManager, adapterRegistry: fake, runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: fake, runner, settleMs: 0 });
    client = new Client({ name: "catalog-routes", version: "1.0.0" });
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

  it("no longer maps presets to the roles they route to a harness: the model pool is the only routing surface", async () => {
    const reply = await client.callTool({ name: "orch_catalog", arguments: { detail: "full", include_unavailable: true } });
    const data = JSON.parse((reply.content as Array<{ text: string }>)[0].text) as { harnesses: Array<Record<string, unknown>>; presets?: unknown };
    expect(data.harnesses.length).toBeGreaterThan(0);
    for (const entry of data.harnesses) expect(entry, String(entry.harness)).not.toHaveProperty("routed_roles_by_preset");
    expect(data).not.toHaveProperty("presets");
  });
});
