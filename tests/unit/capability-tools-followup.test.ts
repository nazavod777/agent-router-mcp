import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import type { AdapterRegistryLike } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { OrchestratorRunner } from "../../src/runtime/runner.js";
import type { HarnessHealth } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const REAL_ADAPTERS = new AdapterRegistry();
const WRAPPED_READONLY = { read_scope: "unknown", shell: "unknown", verified: "unverified" };

describe("capability fields at the MCP tool layer: budgets, workflows, wrappers and effective readiness", () => {
  let root: string;
  let cwd: string;
  let client: Client | undefined;
  let closeServer: (() => Promise<void>) | undefined;
  let runner: OrchestratorRunner;
  let notReady: Set<string>;

  /** Starts a server on the stock catalog plus `overrideToml`; probes report stock envelopes, as a real stock probe would. */
  async function start(overrideToml = "", healthOverrides: Record<string, Partial<HarnessHealth>> = {}): Promise<void> {
    const health = (harness: string, driver: HarnessHealth["driver"]): HarnessHealth => ({
      harness, driver, enabled: true, installed: !notReady.has(harness), auth_status: "ready",
      security_guarantees: { ...REAL_ADAPTERS.get(driver).securityGuarantees },
      execution_envelopes: structuredClone(REAL_ADAPTERS.get(driver).executionEnvelopes), checked_at: new Date().toISOString(),
      ...(healthOverrides[harness] ?? {}),
    });
    const registry: AdapterRegistryLike = {
      get: (driver) => REAL_ADAPTERS.get(driver),
      probeHarness: async (id, harness) => health(id, harness.driver),
      getCachedHealth: () => undefined,
    };
    const configPath = join(root, "override.toml");
    await writeFile(configPath, overrideToml);
    const configManager = new ConfigManager({ defaultPath: CATALOG_PATH, userPath: configPath });
    runner = new OrchestratorRunner({
      configManager, adapterRegistry: registry, runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"), allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: registry, runner, settleMs: 0 });
    const connected = new Client({ name: "capability-tools-followup", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await connected.connect(clientTransport);
    client = connected;
    closeServer = async () => {
      await connected.close();
      await server.close();
    };
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-capability-tools-followup-")));
    cwd = join(root, "project");
    await mkdir(cwd);
    notReady = new Set();
  });

  afterEach(async () => {
    await closeServer?.();
    client = undefined;
    closeServer = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function raw(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const reply = await client!.callTool({ name, arguments: args });
    return { isError: reply.isError === true, text: (reply.content as Array<{ text: string }>)[0].text };
  }

  async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any }> {
    const { isError, text } = await raw(name, args);
    return { isError, data: JSON.parse(text) };
  }

  const subtask = (fields: Record<string, unknown> = {}) => ({ id: "a", title: "a", task_type: "codebase_qa", mode: "readonly", ...fields });
  const claudeRun = (extra: Record<string, unknown> = {}) => ({
    harness: "claude", model: "claude-opus-5-5", effort: "low", task_type: "codebase_qa", mode: "readonly", prompt: "read the log", cwd, ...extra,
  });

  describe("orch_catalog keeps its byte ceilings whatever max_mcp_output_bytes is", () => {
    it("holds brief at 8 KB and full at 24 KB even when the configured limit is raised to 48 KB", async () => {
      await start("[defaults]\nmax_mcp_output_bytes = 48000\n");
      const brief = await raw("orch_catalog", { detail: "brief" });
      expect(Buffer.byteLength(brief.text)).toBeLessThanOrEqual(8_000);
      const full = await raw("orch_catalog", { detail: "full" });
      expect(Buffer.byteLength(full.text)).toBeLessThanOrEqual(24_000);
      expect(full.isError).toBe(false);
      const data = JSON.parse(full.text);
      expect(Array.isArray(data.models)).toBe(true);
      // A raised limit is only a ceiling: other tools may still use it, but the catalog's 24 KB page is what the host reads.
      expect(data.models.length).toBeGreaterThan(0);
    });
  });

  describe("a capability refusal survives tight byte budgets", () => {
    const mismatch = (extra: Record<string, unknown> = {}) => claudeRun({ requires: { shell: "readonly" }, ...extra });

    it("keeps the typed CAPABILITY_MISMATCH under a tight max_mcp_output_bytes instead of an INTERNAL_ERROR", async () => {
      for (const limit of [4_000, 1_200, 600, 300, 100]) {
        await closeServer?.();
        await start(`[defaults]\nmax_mcp_output_bytes = ${limit}\n`);
        const reply = await call("orch_run", mismatch());
        expect(reply.isError, `limit ${limit}`).toBe(true);
        const error = reply.data.error ?? reply.data;
        expect(error.code, `limit ${limit}`).toBe("CAPABILITY_MISMATCH");
        expect(error.retryable).toBe(false);
      }
    });

    it("keeps the refusal when a large valid requires payload is echoed back", async () => {
      await start("[defaults]\nmax_mcp_output_bytes = 1500\n");
      const paths = Array.from({ length: 16 }, (_unused, index) => join(root, `external-${"x".repeat(180)}-${index}`));
      const reply = await call("orch_run", claudeRun({ requires: { external_read_paths: paths, shell: "readonly" } }));
      expect(reply.isError).toBe(true);
      expect((reply.data.error ?? reply.data).code).toBe("CAPABILITY_MISMATCH");
    });
  });

  describe("workflow.requires presence", () => {
    it("rejects workflow.requires on a tournament and on a kind without readonly recipients, even when it is empty", async () => {
      await start();
      for (const requires of [{}, { external_read_paths: [] }, { shell: "readonly" }]) {
        const tournament = await call("orch_plan_preview", {
          cwd, workflow: { kind: "tournament", subject: "pick", prompt: "build it", requires },
        });
        expect(tournament.isError, JSON.stringify(requires)).toBe(true);
        expect(JSON.stringify(tournament.data)).toContain("INVALID_INPUT");
        expect(JSON.stringify(tournament.data)).toContain("workflow.requires");
        const review = await call("orch_plan_preview", {
          cwd, workflow: { kind: "two_stage_review", subject: "s", scope: ["src"], requires },
        });
        expect(review.isError, JSON.stringify(requires)).toBe(true);
        expect(JSON.stringify(review.data)).toContain("workflow.requires");
      }
    });
  });

  describe("custom wrapper binaries fail closed in the catalog and in routing", () => {
    const WRAPPER_CONFIG = '[harnesses.codex]\nbinary = "/custom/bin/codex"\n';

    it("publishes a stock harness's envelope but a path-overridden built-in harness's as unknown/unverified (catalog full and brief)", async () => {
      await start(WRAPPER_CONFIG);
      const full = await call("orch_catalog", { detail: "full" });
      const byHarness = (data: any, id: string) => data.harnesses.find((entry: { harness: string }) => entry.harness === id);
      expect(byHarness(full.data, "codex").execution_envelopes.readonly).toEqual(WRAPPED_READONLY);
      expect(byHarness(full.data, "codex").execution_envelopes.write).toEqual(WRAPPED_READONLY);
      expect(byHarness(full.data, "claude").execution_envelopes.readonly).toMatchObject({ read_scope: "cwd_only", verified: "flags" });
      const brief = await call("orch_catalog", { detail: "brief" });
      const codexBrief = byHarness(brief.data, "codex");
      expect(JSON.stringify(codexBrief)).not.toContain("host_readable");
      expect(codexBrief.readonly_envelope).toEqual({ read_scope: "unknown", shell: "unknown" });
      expect(byHarness(brief.data, "claude").readonly_envelope).toBeDefined();
    });

    it("never routes a hard requirement to the wrapper, and blocks a pin on it, without declaring delegation exhausted", async () => {
      await start(WRAPPER_CONFIG);
      const routed = await call("orch_plan_preview", { cwd, subtasks: [subtask({ requires: { shell: "readonly" } })] });
      expect(routed.isError).toBe(false);
      expect(routed.data.items[0].harness).toBe("dsh");
      const pinned = await call("orch_plan_preview", { cwd, subtasks: [subtask({ override: { harness: "codex" }, requires: { shell: "readonly" } })] });
      expect(pinned.isError).toBe(true);
      expect(pinned.data.items[0]).toMatchObject({
        harness: "codex", launchable: false, blocked_reason: "CAPABILITY_MISMATCH", execution_envelope: WRAPPED_READONLY,
      });
      expect(pinned.data.delegation_status ?? "available").toBe("available");
    });

    it("refuses a direct run on the wrapper before any spawn", async () => {
      await start(WRAPPER_CONFIG);
      const reply = await call("orch_run", {
        harness: "codex", model: "gpt-6.2-sol", task_type: "codebase_qa", mode: "readonly", prompt: "x", cwd, requires: { shell: "readonly" },
      });
      expect(reply.isError).toBe(true);
      expect((reply.data.error ?? reply.data).code).toBe("CAPABILITY_MISMATCH");
    });
  });

  describe("orch_plan_preview rows report effective readiness", () => {
    it("reports harness_ready false for a probe-ready harness that the plan excludes", async () => {
      await start();
      const open = await call("orch_plan_preview", { cwd, subtasks: [subtask({ override: { harness: "codex" } })] });
      expect(open.data.items[0]).toMatchObject({ harness: "codex", harness_ready: true });
      const excluded = await call("orch_plan_preview", {
        cwd, exclude_harnesses: ["codex"], subtasks: [subtask({ override: { harness: "codex" } })],
      });
      expect(excluded.data.items[0]).toMatchObject({ harness: "codex", harness_ready: false });
    });

    it("reports harness_ready false while the harness cools down after a failure", async () => {
      await start();
      const cooldown = {
        harness: "codex", code: "RATE_LIMITED", raw_error: "slow down", scope: "harness" as const,
        failed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(),
      };
      (runner as unknown as { degradations: Map<string, unknown> }).degradations.set(JSON.stringify(["codex"]), cooldown);
      const reply = await call("orch_plan_preview", { cwd, subtasks: [subtask({ override: { harness: "codex" } })] });
      expect(reply.data.items[0]).toMatchObject({ harness: "codex", harness_ready: false });
    });

    it("preserves CAPABILITY_MISMATCH on blocked previews even under an ultra-tight max_mcp_output_bytes budget", async () => {
      await start("[defaults]\nmax_mcp_output_bytes = 100\n");
      const reply = await call("orch_plan_preview", {
        cwd,
        subtasks: [subtask({ override: { harness: "claude" }, requires: { shell: "readonly" } })],
      });
      expect(reply.isError).toBe(true);
      expect(reply.data).toMatchObject({
        plan_id: null,
        launchable: false,
        delegation_status: "available",
        blocked_reason: "CAPABILITY_MISMATCH",
        error: { code: "CAPABILITY_MISMATCH", retryable: false },
      });
    });

    it("uses model-adjusted Pi readiness on preview rows instead of raw default-provider harness auth", async () => {
      await start(
        '[harnesses.pi]\nenabled = true\ndriver = "pi"\ndisplay_name = "Pi"\nbinary = "pi"\ndefault_upstream_provider = "openai"\n' +
        '[models."pi-default"]\nharness = "pi"\ncli_model = "openai/gpt-5"\ndisplay_name = "Pi Default"\n' +
        'tier = "standard"\nefforts = ["medium"]\ndefault_effort = "medium"\ncost_tier = "medium"\ncontext_window = 200000\nchecked_at = "2026-11-29"\n' +
        '[models."pi-other"]\nharness = "pi"\ncli_model = "anthropic/claude-sonnet"\ndisplay_name = "Pi Other"\n' +
        'tier = "standard"\nefforts = ["medium"]\ndefault_effort = "medium"\ncost_tier = "medium"\ncontext_window = 200000\nchecked_at = "2026-11-29"\n',
        { pi: { auth_status: "unauthenticated" } },
      );
      const reply = await call("orch_plan_preview", {
        cwd,
        subtasks: [
          subtask({ id: "other", override: { harness: "pi", model: "pi-other" } }),
          subtask({ id: "same", override: { harness: "pi", model: "pi-default" } }),
        ],
      });
      expect(reply.isError).toBe(false);
      expect(reply.data.items.find((item: { id: string }) => item.id === "other")).toMatchObject({ harness: "pi", model: "pi-other", harness_ready: true });
      expect(reply.data.items.find((item: { id: string }) => item.id === "same")).toMatchObject({ harness: "pi", model: "pi-default", harness_ready: false });
    });
  });
});
