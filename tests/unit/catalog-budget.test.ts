import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import type { AdapterRegistryLike } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { DRIVER_METADATA } from "../../src/drivers.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { OrchestratorRunner } from "../../src/runtime/runner.js";
import type { HarnessHealth } from "../../src/types.js";

const BRIEF_BUDGET_BYTES = 8_000;
const FULL_BUDGET_BYTES = 24_000;
const LONG_BINARY_DIRECTORY = "/home/someone/.nvm/versions/node/v22.12.0/lib/node_modules/@vendor/cli/bin";
const CONFIG_FILE_NAME = "override.toml";
const REPORTED_CONFIG_ROOT = "/synthetic/orch-catalog-budget";

/** The brief pool: every string column holds a position in `dict` (see POOL_COLUMNS in src/mcp/tools.ts). */
interface BriefPool {
  cols: string[];
  rows: Array<[string, number | null, number | null, number | null, number | null, number | null, number[], Array<[number, number]>, number[], number | null, number | null, number | null]>;
}

interface CatalogReply {
  harnesses: Array<Record<string, unknown> & { harness: string }>;
  models: Array<{ id: string }>;
  cards?: Array<Record<string, unknown> & { id: string }>;
  pool: BriefPool;
  dict: Record<string, string[]>;
  pool_version?: number;
  total: number;
  returned: number;
  offset: number;
  truncated: boolean;
  omitted_models: number;
  next_offset?: number;
  role_floors: Record<string, string>;
  available_roles?: string[];
  presets?: unknown;
  config_deprecations?: Array<{ code: string; keys: string[]; keys_total?: number; message?: string }>;
}

const POOL_COLUMNS = ["id", "h", "v", "t", "c", "d", "e", "fit", "avoid", "s", "ctx", "f"];
const DEFAULT_MODEL_COUNT = 45;
const DEFAULT_HARNESS_COUNT = 18;

/** One decoded brief pool row. */
interface PoolModel {
  id: string;
  harness: string;
  vendor?: string;
  tier: string;
  cost: string;
  defaultEffort: string;
  efforts: string[];
  fit: Record<string, number>;
  avoid: string[];
  speed?: string;
  contextK?: number;
  freshness: string;
}

/** Decodes the dictionary-interned rows back into plain objects. */
function decodePool(data: Pick<CatalogReply, "pool" | "dict">): PoolModel[] {
  const at = (key: string, index: number | null): string | undefined => (index === null ? undefined : data.dict[key][index]);
  return data.pool.rows.map(([id, h, v, t, c, d, e, fit, avoid, s, ctx, f]) => ({
    id, harness: at("h", h) as string, vendor: at("v", v), tier: at("t", t) as string, cost: at("c", c) as string,
    defaultEffort: at("e", d) as string, efforts: e.map((index) => data.dict.e[index]),
    fit: Object.fromEntries(fit.map(([role, score]) => [data.dict.r[role], score])), avoid: avoid.map((role) => data.dict.r[role]),
    speed: at("s", s), ...(ctx === null ? {} : { contextK: ctx }), freshness: at("f", f) as string,
  }));
}

describe("catalog byte budgets with every harness ready", () => {
  let root: string;
  let client: Client;
  let closeServer: () => Promise<void>;
  const registry = new AdapterRegistry();
  let ready: (id: string) => boolean;

  /** Extra probe diagnostics merged into every probe result (a very long binary path and note, for example). */
  let noisy: Partial<HarnessHealth> = {};

  /** A realistic probe result: long binary path, version string, MCP isolation, and the adapter's real tables. */
  function probed(id: string, driver: HarnessHealth["driver"], installed: boolean): HarnessHealth {
    const adapter = registry.get(driver);
    return {
      ...noisy,
      harness: id, driver, enabled: true, installed, auth_status: installed ? "ready" : "unknown",
      ...(installed ? { binary_path: `${LONG_BINARY_DIRECTORY}/${id}`, version: `${id} 12.34.567 (build 2026-11-29.abcdef0)` } : {}),
      security_guarantees: { ...adapter.securityGuarantees },
      execution_envelopes: structuredClone(adapter.executionEnvelopes),
      contract: DRIVER_METADATA[driver].contract, mcp_isolation: DRIVER_METADATA[driver].mcpIsolation,
      checked_at: new Date().toISOString(),
      ...(installed && noisy.binary_path ? { binary_path: `${noisy.binary_path}/${id}` } : {}),
      ...(installed && noisy.version ? { version: noisy.version } : {}),
    };
  }

  /** Starts an in-memory server over a short config path, with an optional synthetic path for catalog metadata. */
  async function start(toml = "", reportedUserPath?: string): Promise<void> {
    const configPath = join(root, CONFIG_FILE_NAME);
    await writeFile(configPath, toml);
    const configManager = new ConfigManager({ userPath: configPath });
    const fake: AdapterRegistryLike = {
      get: (driver) => registry.get(driver),
      probeHarness: async (id, harness) => probed(id, harness.driver, ready(id)),
      getCachedHealth: () => undefined,
    };
    const runner = new OrchestratorRunner({
      configManager, adapterRegistry: fake, runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
      allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    const catalogConfigManager = reportedUserPath === undefined ? configManager : new Proxy(configManager, {
      get(target, property) {
        if (property === "userPath") return reportedUserPath;
        // Loading and reloading must use the real manager's on-disk path.
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const server = createOrchestratorMcpServer({ configManager: catalogConfigManager, adapterRegistry: fake, runner, settleMs: 0 });
    client = new Client({ name: "catalog-budget", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeServer = async () => {
      await client.close();
      await server.close();
    };
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-catalog-budget-"));
    ready = () => true;
    noisy = {};
    closeServer = async () => undefined;
  });

  afterEach(async () => {
    await closeServer();
    await rm(root, { recursive: true, force: true });
  });

  async function catalog(args: Record<string, unknown>): Promise<{ isError: boolean; text: string; data: CatalogReply }> {
    const reply = await client.callTool({ name: "orch_catalog", arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { isError: reply.isError === true, text, data: JSON.parse(text) as CatalogReply };
  }

  it.each([{}, { limit: 1 }, { include_unavailable: true }, { limit: 100 }])("serves a brief catalog of all 18 ready harnesses within the byte budget (%j)", async (args) => {
    await start();
    const reply = await catalog(args);
    expect(reply.isError).toBe(false);
    expect(reply.data.harnesses).toHaveLength(18);
    expect(reply.data.pool.rows.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    for (const entry of reply.data.harnesses) expect(entry).toHaveProperty("readonly_envelope");
  });

  it("shows the inferred vendor_family and any avoid_roles on brief cards, on every page within the byte budget", async () => {
    const avoided = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol", "deepseek-v4-pro"];
    await start(avoided.map((id) => `[models."${id}"]\navoid_roles = ["ui", "ui_design", "writing"]\n`).join("\n"));
    const seen = new Map<string, PoolModel>();
    let offset = 0;
    for (let page = 0; page < 100; page += 1) {
      const reply = await catalog({ limit: 5, offset });
      expect(reply.isError).toBe(false);
      expect(Buffer.byteLength(reply.text), `page ${page}`).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(reply.data.pool.rows.length, `page ${page}`).toBeGreaterThan(0);
      for (const row of decodePool(reply.data)) seen.set(row.id, row);
      const next = reply.data.next_offset;
      if (next === undefined) break;
      expect(next).toBeGreaterThan(offset);
      offset = next;
    }
    expect(seen.size).toBe(DEFAULT_MODEL_COUNT);
    for (const [id, row] of seen) {
      expect(typeof row.vendor, id).toBe("string");
      if (avoided.includes(id)) expect(row.avoid, id).toEqual(["ui", "ui_design", "writing"]);
      else expect(row.avoid, id).toEqual([]);
    }
    // Inferred, not configured: the stock cards carry no vendor_family of their own.
    expect(seen.get("claude-opus-5-5")).toMatchObject({ vendor: "anthropic" });
    expect(seen.get("gpt-6.2-sol")).toMatchObject({ vendor: "openai" });
  });

  it("exposes the inferred vendor_family on a full card that omits it, and keeps an explicit one", async () => {
    await start('[models."claude-opus-5-5"]\navoid_roles = ["ui"]\n[models."gpt-6.2-sol"]\nvendor_family = "acme"\n');
    const reply = await catalog({ detail: "full", models: ["claude-opus-5-5", "gpt-6.2-sol", "claude-sonnet-5-5"] });
    expect(reply.isError).toBe(false);
    const cards = new Map((reply.data.models as Array<Record<string, unknown> & { id: string }>).map((card) => [card.id, card]));
    expect(cards.get("claude-opus-5-5")).toMatchObject({ vendor_family: "anthropic", avoid_roles: ["ui"] });
    expect(cards.get("gpt-6.2-sol")).toMatchObject({ vendor_family: "acme" });
    expect(cards.get("claude-sonnet-5-5")).toMatchObject({ vendor_family: "anthropic" });
  });

  it("keeps every full page within its budget and carries both mode envelopes and the ecosystem tables on each harness", async () => {
    await start();
    const reply = await catalog({ detail: "full", limit: 100 });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data.harnesses).toHaveLength(18);
    expect(reply.data.models.length).toBeGreaterThan(0);
    for (const entry of reply.data.harnesses) expect(entry.execution_envelopes).toEqual(expect.objectContaining({ readonly: expect.anything(), write: expect.anything() }));
    // 18 ready harnesses with long probe paths: the ecosystem tables stay on every row, and no preset map ever competes for the page.
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    expect(reply.data).not.toHaveProperty("presets");
    expect(reply.data).not.toHaveProperty("presets_compacted");
    for (const entry of reply.data.harnesses) {
      expect(entry.ecosystem_envelopes, entry.harness).toEqual({
        readonly: expect.objectContaining({ instructions: expect.any(String), skills: expect.any(String), native_subagents: expect.any(String), mcp_isolation: expect.any(String) }),
        write: expect.objectContaining({ mcp_isolation: expect.any(String) }),
      });
    }
  });

  it("carries ecosystem_envelopes on unavailable stubs of a full catalog too", async () => {
    ready = (id) => !["pi", "kimi", "copilot"].includes(id);
    await start();
    const reply = await catalog({ detail: "full", include_unavailable: true, limit: 100 });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    const byId = Object.fromEntries(reply.data.harnesses.map((entry) => [entry.harness, entry]));
    expect(byId.pi).toMatchObject({ installed: false, ecosystem_envelopes: { write: { instructions: "stripped", mcp_isolation: "enforced" } } });
    expect(byId.copilot).toMatchObject({ ecosystem_envelopes: { readonly: { mcp_isolation: "unverified" }, write: { mcp_isolation: "unverified" } } });
    expect(byId.kimi).toHaveProperty("ecosystem_envelopes");
  });

  it.each([
    ["all ready", () => true],
    ["some unavailable", (id: string) => !["pi", "kimi", "copilot"].includes(id)],
  ])("trims probe diagnostics and model prose before the ecosystem tables when they do not fit (%s)", async (_label, isReady) => {
    ready = isReady;
    noisy = { binary_path: `${LONG_BINARY_DIRECTORY}/${"deeply-nested-wrapper-directory/".repeat(8)}bin`, note: "Probe note. ".repeat(60) };
    await start();
    const reply = await catalog({ detail: "full", include_unavailable: true, limit: 100 });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data.harnesses).toHaveLength(18);
    expect(reply.data.models.length).toBeGreaterThan(0);
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    expect(reply.data).toHaveProperty("diagnostics_trimmed", expect.stringContaining("agrmcp doctor"));
    for (const entry of reply.data.harnesses) {
      expect(entry.ecosystem_envelopes, entry.harness).toEqual({
        readonly: expect.objectContaining({ mcp_isolation: expect.any(String) }), write: expect.objectContaining({ mcp_isolation: expect.any(String) }),
      });
      expect(entry, entry.harness).not.toHaveProperty("binary_path");
      expect(entry, entry.harness).not.toHaveProperty("note");
      expect(entry.concurrency ?? {}, entry.harness).not.toHaveProperty("config_files");
    }
    for (const card of reply.data.models) expect(card).not.toHaveProperty("strengths");
    // The brief view keeps its compact eco code on every row within its own budget under the same diagnostics.
    const brief = await catalog({ include_unavailable: true, limit: 100 });
    expect(Buffer.byteLength(brief.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    for (const entry of brief.data.harnesses) expect(entry, entry.harness).toHaveProperty("eco", expect.stringMatching(/^[a-z?]{4}\/[a-z?]{4}$/));
  });

  it.each([
    ["all ready", () => true],
    ["some unavailable", (id: string) => !["pi", "kimi", "copilot"].includes(id)],
  ])("clips long version strings and cooldown warnings before ever dropping ecosystem_envelopes or eco (%s)", async (_label, isReady) => {
    ready = isReady;
    noisy = {
      binary_path: `${LONG_BINARY_DIRECTORY}/${"deeply-nested-wrapper-directory/".repeat(8)}bin`, note: "Probe note. ".repeat(60),
      version: `cli ${"1.2.3-nightly+build.abcdef0123456789 ".repeat(40)}`,
      runtime_warning: Array.from({ length: 12 }, (_, index) => `model-${index}: RATE_LIMITED (${"429 too many requests ".repeat(6)}), until 2026-11-30T12:00:00.000Z.`).join(" "),
    };
    await start();
    const reply = await catalog({ detail: "full", include_unavailable: true, limit: 100 });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data.harnesses).toHaveLength(18);
    expect(reply.data.models.length).toBeGreaterThan(0);
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    for (const entry of reply.data.harnesses) {
      expect(entry.ecosystem_envelopes, entry.harness).toEqual({
        readonly: expect.objectContaining({ mcp_isolation: expect.any(String) }), write: expect.objectContaining({ mcp_isolation: expect.any(String) }),
      });
      // The cooldown is still flagged on every row, only clipped.
      expect(entry.runtime_warning, entry.harness).toEqual(expect.stringMatching(/^model-0: RATE_LIMITED.*\.\.\.$/));
      expect(Buffer.byteLength(String(entry.runtime_warning)), entry.harness).toBeLessThanOrEqual(160);
      if (typeof entry.version === "string") expect(Buffer.byteLength(entry.version), entry.harness).toBeLessThanOrEqual(64);
    }
    const brief = await catalog({ include_unavailable: true, limit: 100 });
    expect(brief.isError, brief.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(brief.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    expect(brief.data.harnesses).toHaveLength(18);
    for (const entry of brief.data.harnesses) {
      expect(entry, entry.harness).toHaveProperty("eco", expect.stringMatching(/^[a-z?]{4}\/[a-z?]{4}$/));
      expect(entry.runtime_warning, entry.harness).toEqual(expect.stringMatching(/^model-0: RATE_LIMITED/));
    }
  });

  it("keeps the probe diagnostics when the full page fits without trimming", async () => {
    ready = (id) => ["codex", "claude", "pi"].includes(id);
    await start();
    const reply = await catalog({ detail: "full", limit: 100 });
    expect(reply.data).not.toHaveProperty("diagnostics_trimmed");
    expect(reply.data.harnesses.find((entry) => entry.harness === "codex")).toHaveProperty("binary_path", `${LONG_BINARY_DIRECTORY}/codex`);
  });

  it("accepts the retired preset arguments, reports them as ignored, and never returns a preset map or per-harness preset routes", async () => {
    await start();
    const plain = await catalog({ detail: "full", limit: 100 });
    expect(plain.data).not.toHaveProperty("deprecations");
    for (const args of [{ preset: "balanced" }, { include_preset_roles: true }, { preset: "balanced", include_preset_roles: false }]) {
      const reply = await catalog({ detail: "full", limit: 100, ...args });
      expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
      expect(reply.data).toHaveProperty("deprecations", [{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: Object.keys(args) }]);
      expect(reply.data).not.toHaveProperty("ignored_arguments");
      expect(reply.data).not.toHaveProperty("presets");
      expect(reply.data).not.toHaveProperty("presets_compacted");
      for (const entry of reply.data.harnesses) expect(entry, entry.harness).not.toHaveProperty("routed_roles_by_preset");
      expect(reply.data.models.length).toBe(plain.data.models.length);
    }
  });

  it("carries ecosystem_envelopes on every full row when they fit, without an omission note", async () => {
    ready = (id) => ["codex", "claude", "pi"].includes(id);
    await start();
    const reply = await catalog({ detail: "full", include_unavailable: false, limit: 100 });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    const byId = Object.fromEntries(reply.data.harnesses.map((entry) => [entry.harness, entry]));
    expect(Object.keys(byId).sort()).toEqual(["claude", "codex", "pi"]);
    expect(byId.codex.ecosystem_envelopes).toEqual({
      readonly: { instructions: "native", skills: "native", native_subagents: "enforced_clamp", mcp_isolation: "enforced" },
      write: { instructions: "native", skills: "native", native_subagents: "enforced_clamp", mcp_isolation: "selective_allowlist" },
    });
    expect(byId.claude.ecosystem_envelopes).toMatchObject({ readonly: { skills: "readonly_disabled", native_subagents: "disabled_in_mode" } });
    expect(byId.pi.ecosystem_envelopes).toMatchObject({ write: { instructions: "stripped", native_subagents: "always_off", mcp_isolation: "enforced" } });
  });

  it("keeps ecosystem_envelopes when a full catalog of all 18 harnesses is filtered to one", async () => {
    await start();
    const reply = await catalog({ detail: "full", harness: "dsh", limit: 5 });
    expect(reply.isError).toBe(false);
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    expect(reply.data.harnesses).toHaveLength(1);
    expect(reply.data.harnesses[0]).toMatchObject({ harness: "dsh", ecosystem_envelopes: { write: { mcp_isolation: "selective_allowlist" } } });
  });

  it("gives every brief row a compact eco code with a legend, and never the full ecosystem tables", async () => {
    await start();
    const reply = await catalog({ limit: 100 });
    expect(reply.isError).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    expect(reply.data).toHaveProperty("eco_legend", expect.stringContaining("readonly/write"));
    const byId = Object.fromEntries(reply.data.harnesses.map((entry) => [entry.harness, entry]));
    for (const entry of reply.data.harnesses) {
      expect(entry).not.toHaveProperty("ecosystem_envelopes");
      expect(entry.eco, entry.harness).toMatch(/^[nsrcdoea?]{4}\/[nsrcdoea?]{4}$/);
    }
    expect(byId.codex.eco).toBe("nnce/nnca");
    expect(byId.pi.eco).toBe("ssoe/ssoe");
    expect(byId.copilot.eco).toBe("n???/n???");
  });

  it("keeps execution_envelopes on an unavailable harness that a full catalog asks for by name", async () => {
    ready = (id) => id !== "pi";
    await start();
    const reply = await catalog({ detail: "full", harness: "pi", include_unavailable: true, limit: 1 });
    expect(reply.isError).toBe(false);
    expect(reply.data.harnesses).toHaveLength(1);
    expect(reply.data.harnesses[0]).toMatchObject({ harness: "pi", installed: false, execution_envelopes: { readonly: expect.anything(), write: expect.anything() } });
  });

  it("drops the static brief facts instead of failing when long paths leave no room for a model card", async () => {
    const segments = Array.from({ length: 5 }, (_, index) => String.fromCharCode(97 + index).repeat(200));
    const reportedUserPath = posix.join(REPORTED_CONFIG_ROOT, ...segments, CONFIG_FILE_NAME);
    expect(reportedUserPath.length).toBeGreaterThan(1_024);
    // A compact pool row is small enough to fit beside the long path, so long cooldown notes make the richest rows overflow.
    noisy = {
      runtime_warning: Array.from({ length: 12 }, (_, index) => `model-${index}: RATE_LIMITED (${"429 too many requests ".repeat(6)}), until 2026-11-30T12:00:00.000Z.`).join(" "),
    };
    await start("", reportedUserPath);
    const filtered = await catalog({ harness: "codex", limit: 1 });
    expect(filtered.isError, filtered.text.slice(0, 600)).toBe(false);
    expect(filtered.data).toHaveProperty("user_config_path", reportedUserPath);

    const reply = await catalog({ limit: 1 });
    expect(reply.isError).toBe(false);
    // Empty pages (zero search matches or offset past end) must also compact instead of returning INTERNAL_ERROR.
    for (const emptyArgs of [{ search: "definitely-no-model-matches-xyz" }, { offset: 9999 }]) {
      const empty = await catalog(emptyArgs);
      expect(empty.isError, JSON.stringify(emptyArgs)).toBe(false);
      expect(Buffer.byteLength(empty.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(empty.data.pool.rows).toEqual([]);
    }
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    expect(reply.data.harnesses).toHaveLength(18);
    expect(reply.data.pool.rows).toHaveLength(1);
    for (const entry of reply.data.harnesses) {
      expect(entry).toHaveProperty("readonly_envelope");
      expect(entry).toHaveProperty("auth_status");
      expect(entry).not.toHaveProperty("security_guarantees");
    }
  });

  it.each([648, 1_600])(
    "keeps all 18 eco codes and ecosystem tables with long versions, cooldown warnings and a %i-character config path at once", async (configPathChars) => {
      noisy = {
        binary_path: `${LONG_BINARY_DIRECTORY}/${"deeply-nested-wrapper-directory/".repeat(8)}bin`, note: "Probe note. ".repeat(60),
        version: `cli ${"1.2.3-nightly+build.abcdef0123456789 ".repeat(40)}`,
        runtime_warning: Array.from({ length: 12 }, (_, index) => `model-${index}: RATE_LIMITED (${"429 too many requests ".repeat(6)}), until 2026-11-30T12:00:00.000Z.`).join(" "),
      };
      const padding = configPathChars - REPORTED_CONFIG_ROOT.length - CONFIG_FILE_NAME.length - 2;
      const segments = Array.from({ length: Math.ceil(padding / 101) }, (_, index) => String.fromCharCode(97 + index).repeat(100));
      const directory = segments.join("/").slice(0, padding).replace(/\/$/, "x");
      const reportedUserPath = posix.join(REPORTED_CONFIG_ROOT, directory, CONFIG_FILE_NAME);
      expect(reportedUserPath).toHaveLength(configPathChars);
      await start("", reportedUserPath);

      const filtered = await catalog({ detail: "full", harness: "codex", limit: 1 });
      expect(filtered.isError, filtered.text.slice(0, 600)).toBe(false);
      expect(filtered.data).toHaveProperty("user_config_path", reportedUserPath);

      for (const args of [{}, { limit: 1 }, { include_unavailable: true, limit: 100 }]) {
        const brief = await catalog(args);
        expect(brief.isError, brief.text.slice(0, 600)).toBe(false);
        expect(Buffer.byteLength(brief.text), JSON.stringify(args)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
        expect(brief.data.harnesses).toHaveLength(18);
        expect(brief.data.pool.rows.length).toBeGreaterThan(0);
        expect(brief.data).toHaveProperty("eco_legend");
        for (const entry of brief.data.harnesses) expect(entry, entry.harness).toHaveProperty("eco", expect.stringMatching(/^[a-z?]{4}\/[a-z?]{4}$/));
        // A single-row page leaves room for the path; the pages that carry all 45 rows must shed it.
        if (configPathChars === 1_600 && !("limit" in args && args.limit === 1)) expect(brief.data).not.toHaveProperty("user_config_path");
        // When the metadata had to go, the page says where to find it, and config warnings stay a list.
        if (!("user_config_path" in brief.data)) {
          expect(brief.data).toHaveProperty("metadata_trimmed", expect.stringContaining("agrmcp config show"));
          expect(brief.data).toHaveProperty("config_warnings", []);
        } else {
          expect(brief.data).toHaveProperty("user_config_path", reportedUserPath);
        }
      }

      const full = await catalog({ detail: "full", include_unavailable: true, limit: 100 });
      expect(full.isError, full.text.slice(0, 600)).toBe(false);
      expect(Buffer.byteLength(full.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
      expect(full.data.harnesses).toHaveLength(18);
      expect(full.data).not.toHaveProperty("ecosystem_envelopes_omitted");
      for (const entry of full.data.harnesses) expect(entry, entry.harness).toHaveProperty("ecosystem_envelopes");
    });

  it("reports a custom wrapper binary as unknown, in the brief and in the full view", async () => {
    await start(`schema_version = 1

[harnesses.codex-wrapper]
custom = true
driver = "codex"
display_name = "Codex (custom wrapper)"
binary = "/usr/local/bin/codex-wrapper"
enabled = true
extra_args = []
`);
    const brief = await catalog({ include_unavailable: true });
    expect(brief.isError).toBe(false);
    const stock = brief.data.harnesses.find((entry) => entry.harness === "codex");
    const wrapper = brief.data.harnesses.find((entry) => entry.harness === "codex-wrapper");
    expect(stock).toMatchObject({ readonly_envelope: { read_scope: "host_readable", shell: "readonly_sandboxed" } });
    expect(wrapper).toMatchObject({ readonly_envelope: { read_scope: "unknown", shell: "unknown" } });

    const full = await catalog({ detail: "full", harness: "codex-wrapper" });
    const entry = full.data.harnesses.find((row) => row.harness === "codex-wrapper");
    const readonly = (entry?.execution_envelopes as { readonly: Record<string, unknown> }).readonly;
    expect(readonly).toMatchObject({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
    expect(readonly).not.toHaveProperty("host_secrets_readable");
    const unverified = { instructions: "unknown", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" };
    expect(entry?.ecosystem_envelopes).toEqual({ readonly: unverified, write: unverified });
  });

  describe("model-first brief pool", () => {
    const VERBOSE_PRESET_COUNT = 10;
    const VERBOSE_PRESET_ROLES = ["architecture", "review", "implementation"];
    /** Most retired keys a tool reply names in `config_deprecations` (TOOL_DEPRECATION_KEYS in src/mcp/tools.ts). */
    const MAX_NOTICE_KEYS = 8;

    /** Ten retired user preset tables whose prose would starve the model table if the brief view still carried it. */
    function verbosePresets(): string {
      return Array.from({ length: VERBOSE_PRESET_COUNT }, (_, index) => {
        const roles = VERBOSE_PRESET_ROLES.map((role) =>
          `[presets.synthetic-${index}.roles.${role}]\nharness = "claude"\nmodel = "claude-sonnet-5-5"\neffort = "medium"\n`).join("\n");
        return `[presets.synthetic-${index}]\ndescription = "${`Synthetic preset ${index} with a long description that restates routing policy. `.repeat(8)}"\nenabled = true\n\n${roles}`;
      }).join("\n");
    }

    it("returns all 45 built-in models of 18 ready harnesses in one call within the byte budget", async () => {
      await start();
      const reply = await catalog({});
      expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(reply.data.harnesses).toHaveLength(DEFAULT_HARNESS_COUNT);
      expect(reply.data).toMatchObject({ pool_version: 2, total: DEFAULT_MODEL_COUNT, returned: DEFAULT_MODEL_COUNT, omitted_models: 0, truncated: false, offset: 0 });
      expect(reply.data).not.toHaveProperty("next_offset");
      expect(reply.data.pool.cols).toEqual(POOL_COLUMNS);
      expect(reply.data.pool.rows).toHaveLength(DEFAULT_MODEL_COUNT);
      expect(reply.data).not.toHaveProperty("models");
      expect(reply.data.role_floors).toMatchObject({ review: "deep", security: "deep" });
      // No preset prose ever competes with the pool, and a clean config spends no bytes on a deprecation notice.
      expect(reply.data).not.toHaveProperty("presets");
      expect(reply.data).not.toHaveProperty("config_deprecations");
      for (const entry of reply.data.harnesses) {
        expect(entry, entry.harness).toHaveProperty("readonly_envelope");
        expect(entry, entry.harness).toHaveProperty("eco");
      }
    });

    it("still returns all 45 models in one call when the config path is long and probes are noisy", async () => {
      noisy = {
        binary_path: `${LONG_BINARY_DIRECTORY}/${"deeply-nested-wrapper-directory/".repeat(8)}bin`, note: "Probe note. ".repeat(60),
        version: `cli ${"1.2.3-nightly+build.abcdef0123456789 ".repeat(40)}`,
      };
      const reportedUserPath = posix.join(REPORTED_CONFIG_ROOT, ...Array.from({ length: 3 }, (_, index) => String.fromCharCode(97 + index).repeat(100)), CONFIG_FILE_NAME);
      await start("", reportedUserPath);
      const reply = await catalog({});
      expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(reply.data).toMatchObject({ total: DEFAULT_MODEL_COUNT, returned: DEFAULT_MODEL_COUNT, omitted_models: 0, truncated: false });
      for (const entry of reply.data.harnesses) expect(entry, entry.harness).toHaveProperty("eco");
    });

    it("interns every string and lists only the values the page uses, never a max effort the card avoids", async () => {
      await start();
      const { data } = await catalog({});
      const rows = decodePool(data);
      expect(new Set(rows.map((row) => row.id))).toEqual(new Set(Object.keys(data.pool.rows.map((row) => row[0]).reduce<Record<string, true>>((all, id) => ({ ...all, [id]: true }), {}))));
      for (const [key, values] of Object.entries(data.dict)) expect(new Set(values).size, key).toBe(values.length);
      const referenced = new Set(rows.flatMap((row) => row.efforts));
      expect(new Set(data.dict.e)).toEqual(new Set([...referenced, ...rows.map((row) => row.defaultEffort)]));
      const opus = rows.find((row) => row.id === "claude-opus-5-5");
      expect(opus).toMatchObject({ harness: "claude", vendor: "anthropic", tier: "deep", cost: "high", defaultEffort: "high", speed: "medium", contextK: 200, freshness: expect.any(String) });
      expect(opus?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
      expect(opus?.fit).toMatchObject({ architecture: 3, review: 3 });
      for (const row of rows) for (const score of Object.values(row.fit)) expect(score).toBeGreaterThanOrEqual(2);
      // Every built-in card that supports max keeps it out of the row's effort list.
      for (const row of rows) if (row.id !== "gpt-6-luna") expect(row.efforts, row.id).not.toContain("max");
    });

    it("keeps all ready models in one call even with ten verbose user presets, and ignores a preset it is asked for", async () => {
      await start(verbosePresets());
      const reply = await catalog({});
      expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
      expect(reply.data).toMatchObject({ total: DEFAULT_MODEL_COUNT, returned: DEFAULT_MODEL_COUNT, omitted_models: 0, truncated: false });
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(reply.data).not.toHaveProperty("presets");
      expect(reply.data).toHaveProperty("config_warnings", []);
      // The retired tables are a notice, never a warning: the code, a capped key list and the total, inside the same budget.
      const deprecations = reply.data.config_deprecations ?? [];
      expect(deprecations).toHaveLength(1);
      expect(deprecations[0]).toMatchObject({ code: "LEGACY_PRESETS_IGNORED", keys_total: VERBOSE_PRESET_COUNT });
      expect(deprecations[0].keys[0]).toBe("presets.synthetic-0");
      expect(deprecations[0].keys.length).toBeLessThanOrEqual(MAX_NOTICE_KEYS);
      expect(JSON.stringify(deprecations)).not.toContain("restates routing policy");

      const asked = await catalog({ preset: "synthetic-3" });
      expect(asked.isError, asked.text.slice(0, 600)).toBe(false);
      expect(Buffer.byteLength(asked.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(asked.data).not.toHaveProperty("presets");
      expect(asked.data).toHaveProperty("deprecations", [{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }]);
      expect(asked.data).toMatchObject({ total: DEFAULT_MODEL_COUNT, returned: DEFAULT_MODEL_COUNT });
    });

    it("ranks the pool per role with roles and top, in a deterministic union order", async () => {
      await start();
      const review = await catalog({ roles: ["review"], top: 3 });
      expect(review.isError, review.text.slice(0, 600)).toBe(false);
      const ids = (reply: typeof review) => decodePool(reply.data).map((row) => row.id);
      expect(ids(review)).toHaveLength(3);
      expect(review.data).toMatchObject({ total: 3, returned: 3, omitted_models: 0 });
      // A verdict role only ever sees deep-tier models.
      for (const row of decodePool(review.data)) expect(row.tier).toBe("deep");
      const again = await catalog({ roles: ["code_review"], top: 3 });
      expect(ids(again)).toEqual(ids(review));

      const several = await catalog({ roles: ["review", "quick"], top: 2 });
      const union = ids(several);
      expect(new Set(union).size).toBe(union.length);
      expect(union.length).toBeGreaterThanOrEqual(2);
      expect(union.length).toBeLessThanOrEqual(4);
      expect(union.slice(0, 2)).toEqual(ids(review).slice(0, 2));

      const unranked = await catalog({ roles: ["quick"] });
      expect(decodePool(unranked.data).length).toBeGreaterThan(top(unranked));
      expect(Buffer.byteLength(unranked.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);

      function top(reply: typeof review): number {
        return reply.data.returned > 3 ? 3 : 0;
      }
    });

    it("returns full cards for named models, in the order asked, with aliases resolved", async () => {
      await start();
      const reply = await catalog({ models: ["gpt-sol", "claude-opus-5-5"] });
      expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
      expect(reply.data).not.toHaveProperty("pool");
      expect(reply.data.cards?.map((card) => card.id)).toEqual(["gpt-6.2-sol", "claude-opus-5-5"]);
      expect(reply.data.cards?.[0]).toMatchObject({
        description: expect.any(String), role_fit: expect.objectContaining({ debugging: 3 }), capabilities: expect.arrayContaining(["code"]),
        modalities: ["text"], speed_tier: "fast", effort_profile: { max: { avoid: true } }, freshness: expect.any(String), vendor_family: "openai",
      });
      // Only the harnesses of the named models are listed.
      expect(reply.data.harnesses.map((entry) => entry.harness).sort()).toEqual(["claude", "codex"]);
    });

    it.each([
      [{ roles: ["definitely-not-a-role"] }, /Unknown role/],
      [{ top: 3 }, /needs roles/],
      [{ models: ["definitely-not-a-model"] }, /Unknown model/],
      [{ roles: Array.from({ length: 26 }, () => "review") }, /at most 25 roles/],
      [{ models: Array.from({ length: 13 }, (_, index) => `claude-opus-5-5-${index}`) }, /at most 12 models/],
    ])("refuses a bad filter as INVALID_INPUT (%j)", async (args, message) => {
      await start();
      const reply = await catalog(args);
      expect(reply.isError).toBe(true);
      expect(reply.data).toMatchObject({ error: { code: "INVALID_INPUT", message: expect.stringMatching(message) } });
    });

    it("exposes the pool metadata and freshness on full cards", async () => {
      await start();
      const reply = await catalog({ detail: "full", harness: "claude", models: ["claude-haiku-5-5"] });
      expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
      expect(reply.data.models).toHaveLength(1);
      expect(reply.data.models[0]).toMatchObject({
        id: "claude-haiku-5-5", description: expect.any(String), role_fit: { quick: 3 }, capabilities: expect.any(Array), modalities: ["text"],
        speed_tier: "fast", freshness: expect.stringMatching(/^(fresh|stale|unknown)$/), vendor_family: "anthropic", harness_ready: true,
      });
      expect(reply.data).not.toHaveProperty("presets");
    });

    it("pages a huge custom catalog onward with an advancing next_offset and never an empty page", async () => {
      const MODEL_COUNT = 300;
      const models = Array.from({ length: MODEL_COUNT }, (_, index) => {
        const id = `synthetic-pool-model-${String(index).padStart(3, "0")}-${"x".repeat(40)}`;
        return `[models."${id}"]\ncustom = true\nharness = "codex"\ncli_model = "gpt-6.2-sol"\ndisplay_name = "Synthetic ${index}"\ntier = "standard"\n` +
          'efforts = ["low", "high"]\ndefault_effort = "high"\ncost_tier = "low"\ncontext_window = 128000\nchecked_at = "2026-11-25"\nenabled = true\n';
      }).join("\n");
      await start(models);
      const seen = new Set<string>();
      let offset = 0;
      let pages = 0;
      for (; pages < MODEL_COUNT + DEFAULT_MODEL_COUNT; pages += 1) {
        const reply = await catalog({ offset });
        expect(reply.isError, reply.text.slice(0, 400)).toBe(false);
        expect(Buffer.byteLength(reply.text), `offset ${offset}`).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
        expect(reply.data.pool.rows.length, `offset ${offset}`).toBeGreaterThan(0);
        expect(reply.data.total).toBe(MODEL_COUNT + DEFAULT_MODEL_COUNT);
        for (const row of decodePool(reply.data)) seen.add(row.id);
        if (reply.data.next_offset === undefined) {
          expect(reply.data).toMatchObject({ truncated: false, omitted_models: 0 });
          break;
        }
        expect(reply.data.truncated).toBe(true);
        expect(reply.data.next_offset).toBe(offset + reply.data.pool.rows.length);
        offset = reply.data.next_offset;
      }
      expect(pages).toBeGreaterThan(1);
      expect(seen.size).toBe(MODEL_COUNT + DEFAULT_MODEL_COUNT);
    });
  });
});
