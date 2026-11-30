import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CopilotAdapter } from "../../src/adapters/ecosystem.js";
import type { BuildInvocationInput, BuiltInvocation } from "../../src/adapters/types.js";
import { DRIVER_KINDS } from "../../src/drivers.js";
import type { RunMode } from "../../src/types.js";
import { installStubClis, type StubCliEnvironment } from "./helpers/stub-clis.js";

const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION", retryable: false };
const FLAG = "--additional-mcp-config";
/** Synthetic credential inside an inline value; it must never be quoted in a refusal. */
const SYNTHETIC_TOKEN = "ghp_synthetic_copilot_additional_0123456789";
const ORCHESTRATOR_ALIAS = { command: "node", args: ["/opt/agent-router-mcp/dist/cli/main.js", "mcp"] };
const CLEAN_SERVER = { command: "docs-server" };
/** `MAX_DENIED_MCP_SERVERS` in src/adapters/ecosystem.ts. */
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "orch-copilot-mcp-hardening-")));
  home = join(root, "copilot-home");
  cwd = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
});

function input(mode: RunMode, extraArgs: string[], inheritMcp = true): BuildInvocationInput {
  jobCounter += 1;
  const jobDir = join(root, `job-${jobCounter}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  return {
    harnessId: "copilot",
    harness: { driver: "copilot", display_name: "copilot", binary: "copilot", enabled: true, extra_args: extraArgs },
    modelId: "test",
    model: {
      display_name: "Test", harness: "copilot", cli_model: "demo", tier: "standard", efforts: ["medium", "high"],
      default_effort: "medium", cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [],
      weaknesses: [], best_for: [], avoid_for: [], checked_at: "2026-11-25", enabled: true,
    },
    effort: "high", mode, prompt: "question", cwd, jobDir, isGitRepo: true, allowUnsandboxedWrite: true, inheritMcp,
    env: { ...process.env, COPILOT_HOME: home },
  };
}

function build(extraArgs: string[], inheritMcp = true): Promise<BuiltInvocation> {
  return new CopilotAdapter().buildInvocation(input("write", extraArgs, inheritMcp));
}

function writeConfig(name: string, servers: Record<string, unknown>): string {
  const path = join(cwd, name);
  writeFileSync(path, JSON.stringify({ mcpServers: servers }));
  return path;
}

describe("copilot: --additional-mcp-config in a write inheritance is inspected for the orchestrator", () => {
  it("refuses an additional config that defines the orchestrator, from a file or inline", async () => {
    const byName = writeConfig("by-name.json", { "agent-router": CLEAN_SERVER });
    const byDefinition = writeConfig("by-definition.json", { helper: ORCHESTRATOR_ALIAS });
    const clean = writeConfig("clean.json", { docs: CLEAN_SERVER });
    for (const args of [
      [FLAG, `@${byName}`], [`${FLAG}=@by-definition.json`], [FLAG, `@${clean}`, FLAG, `@${byDefinition}`],
      [FLAG, JSON.stringify({ mcpServers: { helper: ORCHESTRATOR_ALIAS } })],
    ]) {
      await expect(build(args), args.join(" ")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("orchestrator") });
    }
  });

  it("never quotes an inline value in its refusal", async () => {
    const inline = JSON.stringify({ servers: { helper: { ...ORCHESTRATOR_ALIAS, env: { GITHUB_TOKEN: SYNTHETIC_TOKEN } } } });
    const refusal = build([`${FLAG}=${inline}`]);
    await expect(refusal).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("inline JSON value") });
    await expect(refusal).rejects.toMatchObject({ message: expect.not.stringContaining(SYNTHETIC_TOKEN) });
  });

  it("refuses an additional config it cannot verify: missing, a directory, invalid, oversized in servers, or no value", async () => {
    mkdirSync(join(cwd, "a-directory.json"));
    writeFileSync(join(cwd, "broken.json"), "{ not json");
    const many = writeConfig("many.json", Object.fromEntries(Array.from({ length: SERVER_CAP + 1 }, (_, index) => [`s${index}`, CLEAN_SERVER])));
    for (const args of [
      [FLAG, "@missing.json"], [FLAG, "@a-directory.json"], [FLAG, "@broken.json"], [FLAG, "{ not json"], [FLAG, "not-json-or-a-file"],
      [FLAG, `@${many}`], [FLAG], [FLAG, "--model"],
    ]) {
      await expect(build(args), args.join(" ")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining(FLAG) });
    }
  });

  it("passes a clean additional config through unchanged", async () => {
    const clean = writeConfig("clean.json", { docs: CLEAN_SERVER });
    for (const args of [[FLAG, `@${clean}`], [`${FLAG}=@clean.json`], [FLAG, JSON.stringify({ mcpServers: { docs: CLEAN_SERVER } })]]) {
      const invocation = await build(args);
      expect(invocation.args.slice(-args.length - 1, -1), args.join(" ")).toEqual(args);
    }
  });
});

describe("copilot: --additional-mcp-config is refused when MCP must be off", () => {
  it("refuses it in a write run with inherit_mcp = false without echoing an inline JSON value", async () => {
    const clean = writeConfig("clean.json", { docs: CLEAN_SERVER });
    const inline = JSON.stringify({ mcpServers: { docs: { ...CLEAN_SERVER, env: { GITHUB_TOKEN: SYNTHETIC_TOKEN } } } });
    for (const args of [[FLAG, `@${clean}`], [`${FLAG}=@clean.json`], [`${FLAG}=${inline}`]]) {
      const refusal = build(args, false);
      await expect(refusal, args.join(" ")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("inherit_mcp is false") });
      await expect(refusal, args.join(" ")).rejects.toMatchObject({ message: expect.not.stringContaining(SYNTHETIC_TOKEN) });
    }
    // Without the flag the same run still starts, with the user's servers denied by name.
    await expect(build([], false)).resolves.toBeDefined();
  });
});
