import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNoSelectiveMcpAllowlist, isOrchestratorMcpServer, isOrchestratorMcpServerName, mcpRunPolicy, resolveEffectiveMcpPolicy,
  sanitizeMcpAllowlist, selectMcpServers, type ResolveMcpPolicyInput,
} from "../../src/adapters/mcp-policy.js";
import { getDefaultCatalogPath } from "../../src/config/paths.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { DefaultsSchema, HarnessSchema, HARNESS_UNSETTABLE_FIELDS, MAX_MCP_ALLOWLIST_ENTRIES } from "../../src/config/schema.js";
import { ConfigWriter } from "../../src/config/writer.js";

const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION", retryable: false };
const INVALID = { code: "INVALID_INPUT" };

function policy(overrides: Partial<ResolveMcpPolicyInput>) {
  return resolveEffectiveMcpPolicy({
    mode: "write", harnessId: "codex", configInheritMcp: false, allowUnsandboxedWrite: true, ...overrides,
  });
}

function refusal(run: () => unknown): Record<string, unknown> {
  try {
    run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("expected a refusal");
}

describe("resolveEffectiveMcpPolicy: a run may only tighten the configured MCP policy", () => {
  it("keeps MCP off by default and lets config enable it for write runs", () => {
    expect(policy({})).toEqual({ inheritMcp: false });
    expect(policy({ configInheritMcp: true })).toEqual({ inheritMcp: true });
    expect(policy({ configInheritMcp: true, configAllowlist: ["github", "docs"] })).toEqual({ inheritMcp: true, mcpAllowlist: ["github", "docs"] });
    expect(policy({ configInheritMcp: true, configAllowlist: [] })).toEqual({ inheritMcp: false });
  });

  it("forces config-level MCP off in readonly mode and refuses an explicit request for it", () => {
    expect(policy({ mode: "readonly", configInheritMcp: true, configAllowlist: ["github"] })).toEqual({ inheritMcp: false });
    expect(policy({ mode: "readonly", configInheritMcp: true, requestInheritMcp: false, requestAllowlist: [] })).toEqual({ inheritMcp: false });
    expect(() => policy({ mode: "readonly", configInheritMcp: true, requestInheritMcp: true })).toThrowError(expect.objectContaining(VIOLATION));
    expect(() => policy({ mode: "readonly", configInheritMcp: true, configAllowlist: ["github"], requestAllowlist: ["github"] }))
      .toThrowError(expect.objectContaining(VIOLATION));
  });

  it("always allows inherit_mcp: false and mcp_allowlist: [] to switch MCP off", () => {
    expect(policy({ configInheritMcp: true, requestInheritMcp: false })).toEqual({ inheritMcp: false });
    expect(policy({ configInheritMcp: true, configAllowlist: ["github"], requestAllowlist: [] })).toEqual({ inheritMcp: false });
    // Off wins even when a list is passed with it, and even when unsandboxed writes are forbidden.
    expect(policy({ configInheritMcp: true, requestInheritMcp: false, requestAllowlist: ["github"], allowUnsandboxedWrite: false }))
      .toEqual({ inheritMcp: false });
  });

  it("refuses inherit_mcp: true when config does not enable MCP", () => {
    const error = refusal(() => policy({ configInheritMcp: false, requestInheritMcp: true }));
    expect(error).toMatchObject({ ...VIOLATION, message: expect.stringContaining("cannot widen") });
    expect(policy({ configInheritMcp: true, requestInheritMcp: true })).toEqual({ inheritMcp: true });
    // A configured allowlist still narrows an explicit inherit_mcp: true.
    expect(policy({ configInheritMcp: true, configAllowlist: ["docs"], requestInheritMcp: true })).toEqual({ inheritMcp: true, mcpAllowlist: ["docs"] });
  });

  it("accepts a request allowlist only as a subset of the configured allowlist", () => {
    expect(policy({ configInheritMcp: true, configAllowlist: ["github", "docs"], requestAllowlist: ["docs"] }))
      .toEqual({ inheritMcp: true, mcpAllowlist: ["docs"] });
    const error = refusal(() => policy({ configInheritMcp: true, configAllowlist: ["github"], configAllowlistSource: "harnesses.codex.mcp_allowlist", requestAllowlist: ["github", "shell"] }));
    expect(error).toMatchObject({ ...VIOLATION, details: { not_configured: ["shell"] } });
    expect(String(error.message)).toContain("harnesses.codex.mcp_allowlist");
  });

  it("lets a request allowlist narrow a configured inherit, but never enable MCP that config keeps off", () => {
    expect(policy({ configInheritMcp: true, requestAllowlist: ["github"] })).toEqual({ inheritMcp: true, mcpAllowlist: ["github"] });
    expect(() => policy({ configInheritMcp: false, requestAllowlist: ["github"] })).toThrowError(expect.objectContaining(VIOLATION));
    expect(() => policy({ configInheritMcp: false, configAllowlist: ["github"], requestAllowlist: ["github"] }))
      .toThrowError(expect.objectContaining(VIOLATION));
  });

  it("refuses effective MCP in a write run when allow_unsandboxed_write is false", () => {
    for (const input of [
      { configInheritMcp: true },
      { configInheritMcp: true, requestInheritMcp: true },
      { configInheritMcp: true, configAllowlist: ["github"] },
      { configInheritMcp: true, requestAllowlist: ["github"] },
    ]) {
      expect(() => policy({ ...input, allowUnsandboxedWrite: false }), JSON.stringify(input))
        .toThrowError(expect.objectContaining({ ...VIOLATION, message: expect.stringContaining("allow_unsandboxed_write") }));
    }
    expect(policy({ configInheritMcp: true, allowUnsandboxedWrite: false, requestInheritMcp: false })).toEqual({ inheritMcp: false });
    expect(policy({ configInheritMcp: false, allowUnsandboxedWrite: false })).toEqual({ inheritMcp: false });
  });

  it("refuses an orchestrator name in a request or in an effective configured allowlist", () => {
    expect(() => policy({ configInheritMcp: true, requestAllowlist: ["github", "agent-router"] })).toThrowError(expect.objectContaining(VIOLATION));
    expect(() => policy({ configInheritMcp: true, configAllowlist: ["Agent_Router"] })).toThrowError(expect.objectContaining(VIOLATION));
    // Even a readonly run refuses the name rather than silently ignoring it.
    expect(() => policy({ mode: "readonly", requestAllowlist: ["orchestrator"] })).toThrowError(expect.objectContaining(VIOLATION));
  });

  it("reports a malformed request list as INVALID_INPUT", () => {
    expect(() => policy({ configInheritMcp: true, requestAllowlist: [" "] })).toThrowError(expect.objectContaining(INVALID));
    expect(() => policy({ configInheritMcp: true, requestAllowlist: ["x".repeat(129)] })).toThrowError(expect.objectContaining(INVALID));
    expect(() => policy({ configInheritMcp: true, requestAllowlist: Array.from({ length: MAX_MCP_ALLOWLIST_ENTRIES + 1 }, (_, i) => `s${i}`) }))
      .toThrowError(expect.objectContaining(INVALID));
  });
});

describe("orchestrator MCP server detection", () => {
  it.each(["orchestrator", "Orchestrator-MCP", "mcp_orchestrator", "agent-router", "agent router", "AGENT.ROUTER.MCP", "agrmcp", "mcp-agrmcp"])(
    "recognizes %j by name", (name) => {
      expect(isOrchestratorMcpServerName(name)).toBe(true);
      expect(isOrchestratorMcpServer(name)).toBe(true);
    },
  );

  it.each([
    ["a node entry point", { command: "/usr/bin/node", args: ["/home/u/src/agent-router-mcp/dist/cli/main.js", "mcp"] }],
    ["the bare CLI entry point", { command: "node", args: ["C:\\tools\\router\\dist\\cli\\main.js"] }],
    ["the agrmcp command", { command: "agrmcp", args: ["mcp"] }],
    ["a Windows agrmcp shim", { command: "C:\\Users\\u\\AppData\\Roaming\\npm\\agrmcp.cmd" }],
    ["the legacy command", { command: "/usr/local/bin/orchestrator-mcp" }],
    ["an npx package", { command: "npx", args: ["-y", "agent-router-mcp"] }],
    ["a versioned npx command", { command: "npx", args: ["-y", "agrmcp@latest", "mcp"] }],
    ["a nested launcher", { type: "stdio", launch: { argv: ["sh", "-c", "node dist/cli/mcp.js"] } }],
    ["the legacy dist/cli/mcp.js launcher", { command: "node", args: ["/srv/router/dist/cli/mcp.js"] }],
    ["a Windows dist\\cli\\mcp.js launcher", { command: "node.exe", args: ["D:\\router\\dist\\cli\\mcp.js"] }],
    ["any layer of a multi-layer definition", [{ command: "helper" }, { command: "node", args: ["/opt/x/dist/cli/main.js"] }]],
  ])("recognizes an alias such as \"my-custom-orch\" by its definition (%s)", (_label, definition) => {
    expect(isOrchestratorMcpServer("my-custom-orch", definition)).toBe(true);
  });

  it("does not inspect env or headers and does not flag ordinary servers", () => {
    expect(isOrchestratorMcpServer("github", { command: "gh", args: ["mcp"], env: { NOTE: "agent-router-mcp" } })).toBe(false);
    expect(isOrchestratorMcpServer("docs", { url: "https://docs.example.test/mcp", headers: { "X-Client": "agrmcp" } })).toBe(false);
    expect(isOrchestratorMcpServer("router-docs", { command: "router-docs-server" })).toBe(false);
  });

  it("always switches an orchestrator alias off and refuses one that an allowlist names", () => {
    const servers = [
      { name: "github", definition: { command: "gh" } },
      { name: "my-custom-orch", definition: { command: "node", args: ["/opt/agent-router-mcp/dist/cli/main.js"] } },
      { name: "docs", definition: { url: "https://docs.example.test" } },
    ];
    expect(selectMcpServers("Codex", servers, undefined)).toEqual({ keep: ["github", "docs"], disable: ["my-custom-orch"], missing: [] });
    expect(selectMcpServers("Codex", servers, ["docs", "absent"])).toEqual({ keep: ["docs"], disable: ["github", "my-custom-orch"], missing: ["absent"] });
    expect(() => selectMcpServers("Codex", servers, ["my-custom-orch"])).toThrowError(expect.objectContaining(VIOLATION));
  });
});

describe("MCP allowlist helpers and schema", () => {
  it("trims and deduplicates an allowlist in order", () => {
    expect(sanitizeMcpAllowlist([" github ", "docs", "github"])).toEqual(["github", "docs"]);
  });

  it("derives the adapter policy: readonly and inheritMcp: false are always off", () => {
    expect(mcpRunPolicy({ mode: "readonly", inheritMcp: true, mcpAllowlist: ["github"] })).toEqual({ kind: "off" });
    expect(mcpRunPolicy({ mode: "write", inheritMcp: false, mcpAllowlist: ["github"] })).toEqual({ kind: "off" });
    expect(mcpRunPolicy({ mode: "write", inheritMcp: true })).toEqual({ kind: "inherit" });
    expect(mcpRunPolicy({ mode: "write", inheritMcp: true, mcpAllowlist: [] })).toEqual({ kind: "off" });
    expect(mcpRunPolicy({ mode: "write", inheritMcp: true, mcpAllowlist: ["github"] })).toEqual({ kind: "allowlist", names: ["github"] });
  });

  it("lets a non-selective driver run off or inherit, but refuses an active allowlist", () => {
    expect(() => assertNoSelectiveMcpAllowlist("Pi", { mode: "write", inheritMcp: true })).not.toThrow();
    expect(() => assertNoSelectiveMcpAllowlist("Pi", { mode: "readonly", inheritMcp: true, mcpAllowlist: ["github"] })).not.toThrow();
    expect(() => assertNoSelectiveMcpAllowlist("Pi", { mode: "write", inheritMcp: true, mcpAllowlist: ["github"] }))
      .toThrowError(expect.objectContaining(VIOLATION));
  });

  it("accepts mcp_allowlist in [defaults] and per harness, deduplicated, and lets a harness unset it", () => {
    expect(DefaultsSchema.parse({ mcp_allowlist: ["github", " github "] }).mcp_allowlist).toEqual(["github"]);
    expect(DefaultsSchema.parse({}).mcp_allowlist).toBeUndefined();
    const harness = HarnessSchema.parse({ driver: "codex", display_name: "Codex", binary: "codex", mcp_allowlist: ["docs"] });
    expect(harness.mcp_allowlist).toEqual(["docs"]);
    expect(() => HarnessSchema.parse({ driver: "codex", display_name: "Codex", binary: "codex", mcp_allowlist: [""] })).toThrow();
    expect(() => DefaultsSchema.parse({ mcp_allowlist: Array.from({ length: MAX_MCP_ALLOWLIST_ENTRIES + 1 }, (_, i) => `s${i}`) })).toThrow();
    expect(HARNESS_UNSETTABLE_FIELDS).toContain("mcp_allowlist");
  });
});

describe("harnesses.<id>.mcp_allowlist through the real ConfigManager", () => {
  it("resolves an inherited allowlist, and _unset clears it without warnings or quarantine", async () => {
    const directory = mkdtempSync(join(tmpdir(), "orch-mcp-unset-"));
    try {
      const defaultPath = join(directory, "catalog.toml");
      const catalog = readFileSync(getDefaultCatalogPath(), "utf8");
      expect(catalog).toContain("[harnesses.codex]\n");
      writeFileSync(defaultPath, catalog.replace("[harnesses.codex]\n", '[harnesses.codex]\nmcp_allowlist = ["github", "docs"]\n'));
      const userPath = join(directory, "models.toml");
      const manager = new ConfigManager({ defaultPath, userPath });
      expect(manager.load().harnesses.codex.mcp_allowlist).toEqual(["github", "docs"]);

      // A hand-written _unset.
      writeFileSync(userPath, '[harnesses.codex]\n_unset = ["mcp_allowlist"]\n');
      const unset = manager.load();
      expect(unset.harnesses.codex.mcp_allowlist).toBeUndefined();
      expect(unset.config_warnings).toEqual([]);
      expect(unset.quarantined).toEqual([]);

      // The writer's path: set a narrower list, then clear it again.
      rmSync(userPath);
      const writer = new ConfigWriter(manager);
      let snapshot = await writer.upsertHarnessOverride("codex", { mcp_allowlist: ["docs"] });
      expect(snapshot.harnesses.codex.mcp_allowlist).toEqual(["docs"]);
      snapshot = await writer.upsertHarnessOverride("codex", { _unset: ["mcp_allowlist"] });
      expect(snapshot.harnesses.codex.mcp_allowlist).toBeUndefined();
      expect(snapshot.config_warnings).toEqual([]);
      expect(snapshot.quarantined).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
