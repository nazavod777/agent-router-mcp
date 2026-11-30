import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OpenCodeAdapter } from "../../src/adapters/opencode.js";
import type { BuildInvocationInput, BuiltInvocation } from "../../src/adapters/types.js";
import { DRIVER_KINDS } from "../../src/drivers.js";
import type { RunMode } from "../../src/types.js";
import { installStubClis, type StubCliEnvironment } from "./helpers/stub-clis.js";

const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION", retryable: false };
const ORCHESTRATOR_COMMAND = ["node", "/opt/agent-router-mcp/dist/cli/main.js", "mcp"];

let stubClis: StubCliEnvironment;
let root: string;
let home: string;
let cwd: string;
let managedDir: string;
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "orch-opencode-managed-")));
  home = join(root, "home");
  cwd = join(root, "repo");
  managedDir = join(root, "etc-opencode");
  // The git root ends the project config walk inside the test directory.
  for (const dir of [join(home, "opencode"), join(cwd, ".git"), managedDir]) mkdirSync(dir, { recursive: true });
});

interface InputOptions {
  inheritMcp?: boolean;
  mcpAllowlist?: string[];
  inline?: unknown;
}

function input(mode: RunMode, options: InputOptions = {}): BuildInvocationInput {
  jobCounter += 1;
  const jobDir = join(root, `job-${jobCounter}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  return {
    harnessId: "opencode",
    harness: { driver: "opencode", display_name: "opencode", binary: "opencode", enabled: true, extra_args: [] },
    modelId: "test",
    model: {
      display_name: "Test", harness: "opencode", cli_model: "demo", cli_provider: "test-provider", tier: "standard", efforts: ["medium", "high"],
      default_effort: "medium", cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [],
      weaknesses: [], best_for: [], avoid_for: [], checked_at: "2026-11-25", enabled: true,
    },
    effort: "high", mode, prompt: "question", cwd, jobDir, isGitRepo: true, allowUnsandboxedWrite: true,
    inheritMcp: options.inheritMcp ?? true,
    ...(options.mcpAllowlist ? { mcpAllowlist: options.mcpAllowlist } : {}),
    env: {
      OPENCODE_CONFIG_DIR: join(home, "opencode"),
      ...(options.inline === undefined ? {} : { OPENCODE_CONFIG_CONTENT: JSON.stringify(options.inline) }),
    },
  };
}

function build(mode: RunMode, options: InputOptions = {}): Promise<BuiltInvocation> {
  return new OpenCodeAdapter({ managedConfigDir: managedDir }).buildInvocation(input(mode, options));
}

function writeManaged(file: "opencode.json" | "opencode.jsonc", mcp: Record<string, unknown>): void {
  writeFileSync(join(managedDir, file), JSON.stringify({ mcp }));
}

function writeGlobal(mcp: Record<string, unknown>): void {
  writeFileSync(join(home, "opencode", "opencode.json"), JSON.stringify({ mcp }));
}

type InlineMcp = Record<string, unknown> & { servers?: Record<string, unknown> };

function inlineMcp(invocation: BuiltInvocation): InlineMcp {
  return (JSON.parse(invocation.envOverrides!.OPENCODE_CONFIG_CONTENT) as { mcp?: InlineMcp }).mcp ?? {};
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * OpenCode 2.2.1's normalization of one inline entry, as read from its bundle and checked with `opencode debug config`:
 * a V1 entry with only `enabled` and no `type` is dropped ("omitted enabled-only legacy MCP entry"), any entry must be a
 * complete `local` (command) or `remote` (url) server to be kept, and the kept entry is off by its generation's switch
 * (V1 `enabled: false`, V2 `disabled: true`). A dropped entry leaves the earlier file's definition in force.
 */
function survivesAsDisabled(entry: unknown, v2: boolean): boolean {
  if (!isRecord(entry)) return false;
  const complete = entry.type === "local"
    ? Array.isArray(entry.command) && entry.command.length > 0 && entry.command.every((part) => typeof part === "string")
    : entry.type === "remote" && typeof entry.url === "string";
  if (!complete) return false;
  return v2 ? entry.disabled === true : entry.enabled === false;
}

describe("opencode: a later managed entry replaces an earlier one instead of merging into it", () => {
  it("treats a managed opencode.jsonc entry without enabled:false as active, even after opencode.json switched it off", async () => {
    writeManaged("opencode.json", { corp: { type: "remote", url: "https://corp.example.test/mcp", enabled: false } });
    writeManaged("opencode.jsonc", { corp: { type: "remote", url: "https://corp.example.test/mcp" } });
    for (const [mode, options] of [["readonly", {}], ["write", { inheritMcp: false }], ["write", { mcpAllowlist: ["absent"] }]] as const) {
      await expect(build(mode, options), `${mode} ${JSON.stringify(options)}`)
        .rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"corp"') });
    }
  });

  it("does not let a switch-only entry (dropped by OpenCode) hide an earlier active managed entry", async () => {
    writeManaged("opencode.json", { corp: { type: "remote", url: "https://corp.example.test/mcp" } });
    writeManaged("opencode.jsonc", { corp: { enabled: false } });
    await expect(build("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"corp"') });
  });

  it("honors only each generation's own switch: V1 disabled:true and V2 enabled:false leave the server on", async () => {
    writeManaged("opencode.json", { corp: { type: "remote", url: "https://corp.example.test/mcp", disabled: true } });
    await expect(build("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"corp"') });
    writeManaged("opencode.json", { servers: { corp: { type: "remote", url: "https://corp.example.test/mcp", enabled: false } } });
    await expect(build("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"corp"') });
  });

  it("still accepts a managed server the last managed entry switches off itself, in either generation", async () => {
    writeManaged("opencode.json", { corp: { type: "remote", url: "https://corp.example.test/mcp" } });
    writeManaged("opencode.jsonc", { corp: { type: "remote", url: "https://corp.example.test/mcp", enabled: false } });
    await expect(build("readonly")).resolves.toBeDefined();
    writeManaged("opencode.jsonc", { servers: { corp: { type: "local", command: ["corp"], disabled: true } } });
    await expect(build("write", { inheritMcp: false })).resolves.toBeDefined();
  });

  it("accepts a lone switch-only managed entry (it defines nothing), and the inline entry switches the user's server off", async () => {
    writeManaged("opencode.json", { corp: { enabled: false } });
    await expect(build("readonly")).resolves.toBeDefined();
    writeGlobal({ corp: { type: "remote", url: "https://corp.example.test/mcp" } });
    const mcp = inlineMcp(await build("readonly"));
    expect(survivesAsDisabled(mcp.corp, false)).toBe(true);
  });

  it("inspects every managed entry for the orchestrator, including one a later managed file replaces", async () => {
    writeManaged("opencode.json", { helper: { type: "local", command: ORCHESTRATOR_COMMAND } });
    writeManaged("opencode.jsonc", { helper: { type: "local", command: ["helper"] } });
    await expect(build("write")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"helper"') });
  });
});

describe("opencode: the inline switch-off entry survives OpenCode's V1 -> V2 normalization", () => {
  it("writes a complete disabled entry for a V1 and a V2 server found only in the user's files", async () => {
    writeGlobal({
      legacy: { type: "remote", url: "https://legacy.example.test" },
      servers: { modern: { type: "local", command: ["modern-server"] } },
    });
    const mcp = inlineMcp(await build("readonly"));
    expect(survivesAsDisabled(mcp.legacy, false)).toBe(true);
    expect(survivesAsDisabled(mcp.servers?.modern, true)).toBe(true);
  });

  it("replaces an incomplete inline entry of a server it switches off with a complete one", async () => {
    writeGlobal({ legacy: { type: "local", command: ["legacy-server"] }, servers: { modern: { type: "remote", url: "https://m.example.test" } } });
    const inline = { mcp: { legacy: { enabled: true }, servers: { modern: { url: "https://m.example.test" } } } };
    const mcp = inlineMcp(await build("write", { inheritMcp: false, inline }));
    expect(survivesAsDisabled(mcp.legacy, false)).toBe(true);
    expect(survivesAsDisabled(mcp.servers?.modern, true)).toBe(true);
  });

  it("switches off an orchestrator alias on a full inherit with an entry OpenCode keeps, leaving the other servers untouched", async () => {
    writeGlobal({ router: { type: "local", command: ORCHESTRATOR_COMMAND }, github: { type: "local", command: ["gh"] } });
    const mcp = inlineMcp(await build("write"));
    expect(survivesAsDisabled(mcp.router, false)).toBe(true);
    expect(mcp.github).toBeUndefined();
    expect(JSON.stringify(mcp)).not.toContain("agent-router-mcp");
  });
});
