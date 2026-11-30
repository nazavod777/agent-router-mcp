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

interface CatalogReply {
  harnesses: Array<Record<string, unknown> & { harness: string }>;
  models: Array<{ id: string }>;
  omitted_models: number;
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

  it.each([{}, { limit: 1 }, { include_unavailable: true }, { limit: 100 }])("serves a brief catalog of all 17 ready harnesses within the byte budget (%j)", async (args) => {
    await start();
    const reply = await catalog(args);
    expect(reply.isError).toBe(false);
    expect(reply.data.harnesses).toHaveLength(17);
    expect(reply.data.models.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    for (const entry of reply.data.harnesses) expect(entry).toHaveProperty("readonly_envelope");
  });

  it("keeps every full page within its budget and carries both mode envelopes and the ecosystem tables on each harness", async () => {
    await start();
    const reply = await catalog({ detail: "full", limit: 100 });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data.harnesses).toHaveLength(17);
    expect(reply.data.models.length).toBeGreaterThan(0);
    for (const entry of reply.data.harnesses) expect(entry.execution_envelopes).toEqual(expect.objectContaining({ readonly: expect.anything(), write: expect.anything() }));
    // 17 ready harnesses with long probe paths: the preset prose is compacted first, so the ecosystem tables stay on every row.
    expect(reply.data).not.toHaveProperty("ecosystem_envelopes_omitted");
    expect(reply.data).toHaveProperty("presets_compacted", expect.stringContaining('preset: "<id>"'));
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
    expect(reply.data.harnesses).toHaveLength(17);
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
    expect(reply.data.harnesses).toHaveLength(17);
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
    expect(brief.data.harnesses).toHaveLength(17);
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

  it("returns the full presets when they are asked for, dropping the ecosystem tables explicitly if both do not fit", async () => {
    await start();
    const reply = await catalog({ detail: "full", limit: 100, preset: "balanced" });
    expect(reply.isError, reply.text.slice(0, 600)).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
    expect(reply.data).not.toHaveProperty("presets_compacted");
    if (!("ecosystem_envelopes_omitted" in reply.data)) {
      for (const entry of reply.data.harnesses) expect(entry).toHaveProperty("ecosystem_envelopes");
    } else {
      expect(reply.data).toHaveProperty("ecosystem_envelopes_omitted", expect.stringContaining('harness: "<id>"'));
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

  it("keeps ecosystem_envelopes when a full catalog of all 17 harnesses is filtered to one", async () => {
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
      expect(empty.data.models).toEqual([]);
    }
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(BRIEF_BUDGET_BYTES);
    expect(reply.data.harnesses).toHaveLength(17);
    expect(reply.data.models).toHaveLength(1);
    for (const entry of reply.data.harnesses) {
      expect(entry).toHaveProperty("readonly_envelope");
      expect(entry).toHaveProperty("auth_status");
      expect(entry).not.toHaveProperty("security_guarantees");
    }
  });

  it.each([648, 1_600])(
    "keeps all 17 eco codes and ecosystem tables with long versions, cooldown warnings and a %i-character config path at once", async (configPathChars) => {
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
        expect(brief.data.harnesses).toHaveLength(17);
        expect(brief.data.models.length).toBeGreaterThan(0);
        expect(brief.data).toHaveProperty("eco_legend");
        for (const entry of brief.data.harnesses) expect(entry, entry.harness).toHaveProperty("eco", expect.stringMatching(/^[a-z?]{4}\/[a-z?]{4}$/));
        if (configPathChars === 1_600) expect(brief.data).not.toHaveProperty("user_config_path");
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
      expect(full.data.harnesses).toHaveLength(17);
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
});
