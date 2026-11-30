import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import type { BuildInvocationInput, BuiltInvocation } from "../../src/adapters/types.js";
import { DRIVER_KINDS } from "../../src/drivers.js";
import type { RunMode } from "../../src/types.js";
import { installStubClis, type StubCliEnvironment } from "./helpers/stub-clis.js";

const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION", retryable: false };
/** Synthetic credential inside an inline --mcp-config value; it must never be quoted in a refusal. */
const SYNTHETIC_TOKEN = "ghp_synthetic_claude_extra_config_0123456789";
const ORCHESTRATOR_ALIAS = { command: "node", args: ["/opt/agent-router-mcp/dist/cli/main.js", "mcp"] };
const CLEAN_SERVER = { command: "docs-server" };
/** `MAX_CLAUDE_MCP_SERVERS` in src/adapters/claude-mcp-config.ts. */
const SERVER_CAP = 64;

let stubClis: StubCliEnvironment;
let root: string;
let home: string;
let cwd: string;
let jobCounter = 0;

beforeAll(() => {
  stubClis = installStubClis(DRIVER_KINDS);
});

afterAll(() => {
  stubClis.restore();
  if (root) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = realpathSync(mkdtempSync(join(tmpdir(), "orch-claude-mcp-hardening-")));
  home = join(root, "home");
  cwd = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
});

function input(mode: RunMode, extraArgs: string[] = [], inheritMcp = true): BuildInvocationInput {
  jobCounter += 1;
  const jobDir = join(root, `job-${jobCounter}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  return {
    harnessId: "claude",
    harness: { driver: "claude", display_name: "claude", binary: "claude", enabled: true, extra_args: extraArgs },
    modelId: "test",
    model: {
      display_name: "Test", harness: "claude", cli_model: "demo", tier: "standard", efforts: ["medium", "high"],
      default_effort: "medium", cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [],
      weaknesses: [], best_for: [], avoid_for: [], checked_at: "2026-11-25", enabled: true,
    },
    effort: "high", mode, prompt: "question", cwd, jobDir, isGitRepo: true, allowUnsandboxedWrite: true, inheritMcp,
    // The user state, settings and plugins live in the test directory; the host's own are never read.
    env: { ...process.env, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1" },
  };
}

/** A full write inheritance (inherit_mcp and allow_unsandboxed_write both true), the mode that keeps a caller --mcp-config. */
function buildInherit(extraArgs: string[]): Promise<BuiltInvocation> {
  return new ClaudeAdapter({ managedMcpPath: join(root, "no-managed-mcp.json") }).buildInvocation(input("write", extraArgs));
}

function writeMcpConfig(name: string, servers: Record<string, unknown>): string {
  const path = join(cwd, name);
  writeFileSync(path, JSON.stringify({ mcpServers: servers }));
  return path;
}

describe("claude: a caller --mcp-config in a full write inheritance is inspected for the orchestrator", () => {
  it("refuses a config file that defines the orchestrator, by name or by definition, in every spelling", async () => {
    const byName = writeMcpConfig("by-name.json", { "agent-router": CLEAN_SERVER });
    const byDefinition = writeMcpConfig("by-definition.json", { helper: ORCHESTRATOR_ALIAS });
    const clean = writeMcpConfig("clean.json", { docs: CLEAN_SERVER });
    for (const args of [
      ["--mcp-config", byName], [`--mcp-config=${byDefinition}`], ["--mcp-config", "by-definition.json"],
      // `--mcp-config <configs...>` takes every value up to the next option.
      ["--mcp-config", clean, byDefinition], ["--mcp-config", clean, "--verbose", "--mcp-config", byName],
    ]) {
      await expect(buildInherit(args), args.join(" ")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("orchestrator") });
    }
  });

  it("refuses an inline JSON value that defines the orchestrator without quoting it", async () => {
    const inline = JSON.stringify({ mcpServers: { helper: { ...ORCHESTRATOR_ALIAS, env: { GITHUB_TOKEN: SYNTHETIC_TOKEN } } } });
    for (const args of [["--mcp-config", inline], [`--mcp-config=${inline}`]]) {
      const refusal = buildInherit(args);
      await expect(refusal).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("inline JSON value") });
      await expect(refusal).rejects.toMatchObject({ message: expect.not.stringContaining(SYNTHETIC_TOKEN) });
    }
  });

  it("refuses a config it cannot verify: missing, a directory, invalid JSON, a bad mcpServers entry, or no value", async () => {
    mkdirSync(join(cwd, "a-directory.json"));
    writeFileSync(join(cwd, "broken.json"), "{ not json");
    writeFileSync(join(cwd, "bad-servers.json"), JSON.stringify({ mcpServers: ["helper"] }));
    for (const args of [
      ["--mcp-config", join(cwd, "missing.json")], ["--mcp-config=a-directory.json"], ["--mcp-config", "broken.json"],
      ["--mcp-config", "bad-servers.json"], ["--mcp-config", "{ not json"], ["--mcp-config"], ["--mcp-config", "--verbose"],
    ]) {
      await expect(buildInherit(args), args.join(" ")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("--mcp-config") });
    }
  });

  it("refuses configs that together exceed the server cap", async () => {
    const many = (prefix: string, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, CLEAN_SERVER]));
    const first = writeMcpConfig("first.json", many("a", SERVER_CAP));
    const second = writeMcpConfig("second.json", many("b", 1));
    await expect(buildInherit(["--mcp-config", first])).resolves.toBeDefined();
    await expect(buildInherit(["--mcp-config", first, second])).rejects.toMatchObject(VIOLATION);
  });

  it("passes a clean config file or inline JSON through unchanged", async () => {
    const clean = writeMcpConfig("clean.json", { docs: CLEAN_SERVER });
    const inline = JSON.stringify({ mcpServers: { docs: CLEAN_SERVER } });
    for (const args of [["--mcp-config", clean], ["--mcp-config=clean.json"], ["--mcp-config", inline], ["--mcp-config", clean, inline]]) {
      const invocation = await buildInherit(args);
      expect(invocation.args.slice(-args.length), args.join(" ")).toEqual(args);
    }
  });
});

describe("claude: unapproved project servers beyond the cap refuse an inheriting run", () => {
  const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`project-${index}`, CLEAN_SERVER]));

  it("refuses when .mcp.json holds more unapproved servers than can be inspected, instead of dropping the rest unchecked", async () => {
    // The orchestrator sits past the cap, where it used to be dropped before the orchestrator check.
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { ...many(SERVER_CAP), helper: ORCHESTRATOR_ALIAS } }));
    await expect(buildInherit([])).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("not approved") });
  });

  it("still inspects exactly the cap of unapproved servers and runs when none is the orchestrator", async () => {
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: many(SERVER_CAP) }));
    const invocation = await buildInherit([]);
    expect(invocation.args).not.toContain("--mcp-config");
  });
});
