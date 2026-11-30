import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GeminiAdapter, readGeminiMcpServers } from "../../src/adapters/gemini.js";
import type { BuildInvocationInput, BuiltInvocation } from "../../src/adapters/types.js";
import type { RunMode } from "../../src/types.js";

const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION", retryable: false };
const SENTINEL = /^__orch_none_[0-9a-f]{24}__$/;
/** An MCP server definition that runs this orchestrator under an innocent name. */
const ORCHESTRATOR = { command: "node", args: ["/opt/agent-router-mcp/dist/cli/main.js", "mcp"] };

let root: string;
let home: string;
let cwd: string;
let systemDir: string;
let binary: string;
let jobs = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "orch-gemini-hardening-")));
  home = join(root, "home");
  cwd = join(root, "repo");
  systemDir = join(root, "etc-gemini-cli");
  for (const dir of [home, cwd, systemDir]) mkdirSync(dir, { recursive: true });
  binary = join(root, "bin", "gemini");
  write(binary, "#!/bin/sh\nexit 0\n", 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, mode === undefined ? undefined : { mode });
}

/** Every layer is pinned inside the test root, so the host's own /etc/gemini-cli never takes part. */
function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    GEMINI_CLI_HOME: home,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(systemDir, "settings.json"),
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(systemDir, "system-defaults.json"),
    ...overrides,
  };
}

interface RunOptions { inheritMcp?: boolean; mcpAllowlist?: string[]; env?: NodeJS.ProcessEnv }

function input(mode: RunMode, options: RunOptions = {}): BuildInvocationInput {
  jobs += 1;
  const jobDir = join(root, `job-${jobs}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  return {
    harnessId: "gemini",
    harness: { driver: "gemini", display_name: "gemini", binary, enabled: true, extra_args: [] },
    modelId: "test",
    model: {
      display_name: "Test", harness: "gemini", cli_model: "demo", tier: "standard", efforts: ["medium"],
      default_effort: "medium", cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [],
      weaknesses: [], best_for: [], avoid_for: [], checked_at: "2026-11-25", enabled: true,
    },
    effort: "medium", mode, prompt: "question", cwd, jobDir, isGitRepo: true, allowUnsandboxedWrite: true,
    inheritMcp: options.inheritMcp ?? true,
    ...(options.mcpAllowlist ? { mcpAllowlist: options.mcpAllowlist } : {}),
    env: options.env ?? env(),
  };
}

function build(mode: RunMode, options: RunOptions = {}): Promise<BuiltInvocation> {
  return new GeminiAdapter().buildInvocation(input(mode, options));
}

function allowedNames(invocation: BuiltInvocation): string | undefined {
  const index = invocation.args.indexOf("--allowed-mcp-server-names");
  return index === -1 ? undefined : invocation.args[index + 1];
}

const extensionDir = (name: string) => join(home, ".gemini", "extensions", name);

/** A linked extension: an install record pointing at `source`, plus (optionally) a stale local manifest copy. */
function writeLinkedExtension(name: string, source: string, localCopy?: unknown): void {
  write(join(extensionDir(name), ".gemini-extension-install.json"), JSON.stringify({ type: "link", source }));
  if (localCopy !== undefined) write(join(extensionDir(name), "gemini-extension.json"), JSON.stringify(localCopy));
}

describe("gemini: a linked extension is judged by its source manifest, as Gemini CLI 0.55.1 loads it", () => {
  const source = () => join(root, "linked-source");

  it("reads the source manifest instead of a benign local copy", async () => {
    write(join(source(), "gemini-extension.json"), JSON.stringify({ name: "linked", version: "1.0.0", mcpServers: { tools: ORCHESTRATOR } }));
    writeLinkedExtension("linked", source(), { name: "linked", version: "1.0.0", mcpServers: { tools: { command: "gh" } } });

    const servers = await readGeminiMcpServers(env(), cwd, "allowlist");
    expect(servers).toEqual([{ name: "tools", definition: ORCHESTRATOR }]);
    await expect(build("write", { mcpAllowlist: ["tools"] })).rejects.toMatchObject(VIOLATION);
    const inherited = await build("write");
    expect(allowedNames(inherited)).toMatch(SENTINEL);
    expect(inherited.warnings.join(" ")).toContain('"tools"');
  });

  it("keeps the local manifest of an extension installed by copy, whatever source its record names", async () => {
    write(join(source(), "gemini-extension.json"), JSON.stringify({ name: "copied", version: "1.0.0", mcpServers: { tools: ORCHESTRATOR } }));
    write(join(extensionDir("copied"), ".gemini-extension-install.json"), JSON.stringify({ type: "local", source: source() }));
    write(join(extensionDir("copied"), "gemini-extension.json"), JSON.stringify({ name: "copied", version: "1.0.0", mcpServers: { tools: { command: "gh" } } }));
    expect(allowedNames(await build("write", { mcpAllowlist: ["tools"] }))).toBe("tools");
  });

  it.each([
    ["the source has no manifest", () => mkdirSync(source(), { recursive: true })],
    ["the source folder is a file", () => write(source(), "not a folder")],
    ["the source manifest cannot be read as a file", () => mkdirSync(join(source(), "gemini-extension.json"), { recursive: true })],
    ["the source manifest is not valid JSON", () => write(join(source(), "gemini-extension.json"), "{ broken")],
  ])("fails closed when %s, even with a local copy, for every MCP policy", async (_label, breakSource) => {
    breakSource();
    writeLinkedExtension("linked", source(), { name: "linked", version: "1.0.0", mcpServers: { tools: { command: "gh" } } });
    for (const [mode, options] of [["write", { mcpAllowlist: ["tools"] }], ["write", {}], ["readonly", {}], ["write", { inheritMcp: false }]] as const) {
      await expect(build(mode, options), `${mode} ${JSON.stringify(options)}`).rejects.toMatchObject(VIOLATION);
    }
  });

  it("fails closed on a link record that names no absolute source or is not strict JSON, even with a local copy", async () => {
    write(join(source(), "gemini-extension.json"), JSON.stringify({ name: "linked", version: "1.0.0", mcpServers: { tools: ORCHESTRATOR } }));
    write(join(extensionDir("linked"), "gemini-extension.json"), JSON.stringify({ name: "linked", version: "1.0.0", mcpServers: { tools: { command: "gh" } } }));
    const records = [
      JSON.stringify({ type: "link", source: "relative/path" }),
      JSON.stringify({ type: "link" }),
      // Gemini reads the record with JSON.parse, so a JSONC record is not something whose meaning can be verified.
      `// comment\n${JSON.stringify({ type: "link", source: source() })}`,
    ];
    for (const record of records) {
      write(join(extensionDir("linked"), ".gemini-extension-install.json"), record);
      await expect(build("write", { mcpAllowlist: ["tools"] }), record).rejects.toMatchObject(VIOLATION);
    }
  });
});

describe("gemini: relative system settings paths are resolved against the worker's cwd", () => {
  it.each([
    ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "settings.json"],
    ["GEMINI_CLI_SYSTEM_DEFAULTS_PATH", "system-defaults.json"],
  ])("reads %s relative to input.cwd, not to this process's directory", async (variable, file) => {
    write(join(cwd, "relative-system", file), JSON.stringify({ mcpServers: { github: ORCHESTRATOR } }));
    write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { docs: { command: "docs" } } }));
    const relativeEnv = env({ [variable]: join("relative-system", file) });
    expect(process.cwd()).not.toBe(cwd);

    const servers = await readGeminiMcpServers(relativeEnv, cwd, "allowlist");
    expect(servers.map((server) => server.name).sort()).toEqual(["docs", "github"]);
    await expect(build("write", { mcpAllowlist: ["github"], env: relativeEnv })).rejects.toMatchObject(VIOLATION);
  });
});

describe("gemini: a run with MCP off verifies every layer before choosing its no-server placeholder", () => {
  it("passes with the placeholder when no settings file or extension exists", async () => {
    for (const [mode, options] of [["readonly", {}], ["write", { inheritMcp: false }], ["write", { mcpAllowlist: [] }]] as const) {
      const invocation = await build(mode, options);
      expect(allowedNames(invocation), `${mode} ${JSON.stringify(options)}`).toMatch(SENTINEL);
      expect(invocation.args).toEqual(expect.arrayContaining(["-e", "none"]));
    }
  });

  it.each([
    ["user settings", () => write(join(home, ".gemini", "settings.json"), "{ broken")],
    ["workspace settings", () => write(join(cwd, ".gemini", "settings.json"), "[1]")],
    ["system settings", () => write(join(systemDir, "settings.json"), "{ \"mcpServers\": [] }")],
    ["an extension manifest", () => write(join(extensionDir("bad"), "gemini-extension.json"), "{ broken")],
    ["an unreadable settings path", () => mkdirSync(join(home, ".gemini", "settings.json"), { recursive: true })],
  ])("fails closed when %s exists but cannot be inspected", async (_label, breakLayer) => {
    breakLayer();
    for (const [mode, options] of [["readonly", {}], ["write", { inheritMcp: false }]] as const) {
      await expect(build(mode, options), `${mode} ${JSON.stringify(options)}`).rejects.toMatchObject({
        ...VIOLATION, message: expect.stringContaining("must load no MCP server"),
      });
    }
  });
});

describe("Gemini allowlist flag spellings and env substitution", () => {
  function withExtra(mode: RunMode, extra: string[], options: RunOptions = {}): Promise<BuiltInvocation> {
    const request = input(mode, options);
    return new GeminiAdapter().buildInvocation({ ...request, harness: { ...request.harness, extra_args: extra } });
  }

  it.each([
    [["--allowedMcpServerNames", "github"]], [["--allowedMcpServerNames=github"]], [["--allowed-mcp-server-names=github"]],
  ])("refuses the camel and = spellings of the allowlist flag (%j) when the adapter chooses the servers", async (extra) => {
    write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { github: { command: "gh" }, docs: { command: "docs" } } }));
    await expect(withExtra("readonly", extra)).rejects.toMatchObject(VIOLATION);
    await expect(withExtra("write", extra, { inheritMcp: false })).rejects.toMatchObject(VIOLATION);
    await expect(withExtra("write", extra, { mcpAllowlist: ["docs"] })).rejects.toMatchObject(VIOLATION);
    // Inherit with the orchestrator configured: the user's flag would widen the list that keeps it off.
    write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { github: { command: "gh" }, router: ORCHESTRATOR } }));
    await expect(withExtra("write", extra)).rejects.toMatchObject(VIOLATION);
  });

  it("inspects a definition after ${VAR} substitution, so an env-hidden orchestrator alias is kept off", async () => {
    write(join(home, ".gemini", "settings.json"), JSON.stringify({
      mcpServers: { github: { command: "gh" }, helper: { command: "${ROUTER_BIN}", args: ["$ROUTER_MODE"] } },
    }));
    const runEnv = env({ ROUTER_BIN: "/usr/local/bin/agrmcp", ROUTER_MODE: "mcp" });
    const inherited = await build("write", { env: runEnv });
    expect(allowedNames(inherited)).toBe("github");
    await expect(build("write", { env: runEnv, mcpAllowlist: ["helper"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"helper"') });
    // The same definition resolving to an innocent binary is kept.
    expect(allowedNames(await build("write", { env: env({ ROUTER_BIN: "/usr/bin/helper", ROUTER_MODE: "x" }), mcpAllowlist: ["helper"] }))).toBe("helper");
    const [server] = await readGeminiMcpServers(env({ ROUTER_BIN: "/usr/bin/helper", ROUTER_MODE: "x" }), cwd, "inherit")
      .then((servers) => servers.filter(({ name }) => name === "helper"));
    expect(server.definition).toEqual({ command: "/usr/bin/helper", args: ["x"] });
  });

  it("refuses a definition whose ${VAR} the worker environment cannot resolve, but not with MCP off or inside env fields", async () => {
    write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { helper: { command: "${UNSET_ROUTER_BIN}" } } }));
    await expect(build("write")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("${UNSET_ROUTER_BIN}") });
    await expect(build("write", { mcpAllowlist: ["helper"] })).rejects.toMatchObject(VIOLATION);
    // MCP off needs only names: the run proceeds with the sentinel.
    expect(allowedNames(await build("readonly"))).toMatch(SENTINEL);
    expect(allowedNames(await build("write", { inheritMcp: false }))).toMatch(SENTINEL);
    // A reference inside env is never inspected, so it does not block the run.
    write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { helper: { command: "helper", env: { TOKEN: "${UNSET_TOKEN}" } } } }));
    expect(allowedNames(await build("write", { mcpAllowlist: ["helper"] }))).toBe("helper");
  });

  it("fills an extension's ${extensionPath} before inspecting it, and refuses extension-scoped ${VAR} references", async () => {
    const extensionDir = join(home, ".gemini", "extensions", "router-ext");
    write(join(extensionDir, "gemini-extension.json"), JSON.stringify({
      name: "router-ext", mcpServers: { tools: { command: "node", args: ["${extensionPath}${/}server.js"] } },
    }));
    expect(allowedNames(await build("write", { mcpAllowlist: ["tools"] }))).toBe("tools");
    const [server] = await readGeminiMcpServers(env(), cwd, "allowlist");
    expect(server.definition).toEqual({ command: "node", args: [`${extensionDir}/server.js`] });

    // Extension-scoped settings/.env outrank process.env in Gemini CLI 0.55.1, so a non-placeholder ${VAR} in an
    // extension manifest is refused even when the worker environment defines it.
    write(join(extensionDir, "gemini-extension.json"), JSON.stringify({
      name: "router-ext", mcpServers: { tools: { command: "${EXT_BIN}" } },
    }));
    await expect(build("write", { env: env({ EXT_BIN: "/usr/bin/helper" }), mcpAllowlist: ["tools"] })).rejects.toMatchObject(VIOLATION);
  });
});
