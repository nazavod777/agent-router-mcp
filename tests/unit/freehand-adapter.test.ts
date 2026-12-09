import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FreehandAdapter, FreehandStreamParser } from "../../src/adapters/freehand.js";
import {
  inspectFreehandAuthOffline, prepareFreehandCredentials, resolveFreehandEndpoint, type FreehandRefreshRunner,
} from "../../src/adapters/freehand-credentials.js";
import { buildFreehandBwrapArgs, clearFreehandSandboxCache, computeFreehandSandboxTopology, probeFreehandBwrap } from "../../src/adapters/freehand-sandbox.js";
import {
  execProbe, hasWriteSandboxOverride, isFreehandManagedArg, isWrapperHarness, resolveHarnessEcosystemEnvelopes, resolveHarnessEnvelopes,
} from "../../src/adapters/probe-utils.js";
import type { BuildInvocationInput, FinishParseInput } from "../../src/adapters/types.js";
import { runConfigCommand } from "../../src/cli/config-cmd.js";
import { runSetupCommand } from "../../src/cli/mcp-cmd.js";
import { CLIENTS, inspectMcp, installMcpClient } from "../../src/cli/mcp-install.js";
import { clearCliLimitsCache, discoverCliLimits, emptyCliLimits } from "../../src/config/cli-limits.js";
import { ConfigManager, parseUserOverrides } from "../../src/config/resolver.js";
import { HarnessSchema, OverridesSchema, type HarnessConfig } from "../../src/config/schema.js";
import { previewDiscovery } from "../../src/discovery/service.js";
import { nativeSubagentsOverrideWarnings, resolveHarnessConcurrency } from "../../src/runtime/concurrency.js";
import { applyEnvOverrides, OrchestratorRunner } from "../../src/runtime/runner.js";
import type { ExecutionEnvelope } from "../../src/types.js";
import { SKILL_BODY, captureIo, makeFixture, read, write } from "./helpers/mcp-fixture.js";

vi.mock("node:fs/promises", { spy: true });

const STOCK = { driver: "freehand", binary: "freehand", display_name: "Freehand", enabled: true } as const;
const CHATGPT = { provider: "openai-responses", authMode: "chatgpt" } as const;
const CHATGPT_HARNESS = { ...STOCK, default_upstream_provider: "openai-responses", auth_mode: "chatgpt" } as const;
const API_BASE = "https://api.example.test/v1";
const API_HARNESS = { ...STOCK, default_upstream_provider: "openai-chat", api_base: API_BASE, api_key_env: "DEEPSEEK_API_KEY", auth_mode: "api_key" } as const;
const UNVERIFIED: ExecutionEnvelope = { read_scope: "unknown", shell: "unknown", verified: "unverified" };
const ECOSYSTEM_UNVERIFIED = { instructions: "unknown", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" };
const SANDBOX_ENVELOPE = { read_scope: "host_readable", shell: "readonly_sandboxed", host_secrets_readable: true, verified: "flags" } as const;
const JOB_MOUNT = "/tmp/agrmcp-fh-home";
const EXPIRED = 1;
const INSTALL = { dryRun: false, force: false };
const MODEL = {
  harness: "freehand-local", cli_model: "anthropic/claude-opus-5.5", display_name: "Test model", tier: "standard",
  efforts: ["high"], default_effort: "high", cost_tier: "low", cost_note: "", speed_note: "", strengths: [],
  weaknesses: [], best_for: [], avoid_for: [], context_window: 128000, checked_at: "2026-12-08", enabled: true,
} satisfies BuildInvocationInput["model"];

const adapter = new FreehandAdapter();
let root: string;
let realHome: string;
let binDir: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agrmcp-freehand-")));
  realHome = join(root, "real-freehand");
  binDir = join(root, "bin");
  cwd = join(root, "checkout");
  for (const dir of [realHome, binDir, cwd]) mkdirSync(dir);
  env = { FREEHAND_HOME: realHome, HOME: root, PATH: binDir, ORCH_STATE_DIR: join(root, "state") };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearFreehandSandboxCache();
  clearCliLimitsCache();
  rmSync(root, { force: true, recursive: true });
});

function writeJson(path: string, value: unknown): void {
  write(path, JSON.stringify(value));
}

function executable(name: string, body: string): string {
  const path = join(binDir, name);
  write(path, body, 0o755);
  return path;
}

function request(harness: HarnessConfig = { ...STOCK, auth_mode: "none" }): BuildInvocationInput {
  return {
    harnessId: "freehand-local", harness, modelId: "freehand-test-model", model: MODEL, effort: "high", mode: "write",
    prompt: "Read the fixture", cwd, jobDir: join(root, "runs", "job"), env, inheritMcp: false, isGitRepo: false,
  };
}

function installFakeFreehand(version = "0.1.3"): string {
  vi.stubEnv("PATH", binDir);
  return executable("freehand", `#!/bin/sh
printf '%s\n' "$*" >> '${join(root, "freehand-calls")}'
if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then
  printf '%s\n' 'freehand ${version}'
  exit 0
fi
exit 97
`);
}

function stubBwrap(ok: boolean): void {
  executable("bwrap", ok ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\necho 'bwrap: user namespaces disabled' >&2\nexit 1\n");
}

function hostAuth(expiresAt = EXPIRED, planUsage = true, refreshToken = "fixture-host-refresh") {
  return {
    active: "active-account",
    accounts: {
      "active-account": {
        access_token: "fixture-active-access", refresh_token: refreshToken, expires_at: expiresAt, plan_usage: planUsage,
        refresh_secret: "fixture-extra-secret", id_token: "fixture-id-token",
      },
      "other-account": { access_token: "fixture-other-access", refresh_token: "fixture-other-refresh" },
    },
    api_keys: { DEEPSEEK_API_KEY: "fixture-saved-deepseek", ZAI_API_KEY: "fixture-saved-zai" },
  };
}

describe("Freehand configuration", () => {
  it.each([
    { default_upstream_provider: "openai-responses", auth_mode: "chatgpt" },
    { default_upstream_provider: "openai-responses", auth_mode: "google" },
    { default_upstream_provider: "copilot", auth_mode: "auto" },
    { default_upstream_provider: "anthropic", auth_mode: "api_key", api_base: API_BASE, api_key_env: "ZAI_API_KEY" },
    { default_upstream_provider: "openai-chat", auth_mode: "none", api_base: "http://127.0.0.1:11434/v1" },
    { default_upstream_provider: "openai-chat", auth_mode: "api_key", api_base: "http://localhost:1234/v1", api_key_env: "DEEPSEEK_API_KEY" },
  ])("accepts the endpoint %j", (endpoint) => {
    expect(HarnessSchema.parse({ ...STOCK, ...endpoint })).toMatchObject(endpoint);
  });

  it.each(["codex", "claude"])("rejects all three endpoint fields for %s", (driver) => {
    const result = HarnessSchema.safeParse({ ...API_HARNESS, driver, default_upstream_provider: undefined });
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([["api_base"], ["api_key_env"], ["auth_mode"]]);
  });

  it.each([
    "http://example.com/v1", "https://user:pass@host/v1", "https://host/v1?key=value",
    "https://host/v1#fragment", "ftp://localhost/v1", "not a URL",
  ])("rejects unsafe api_base %s", (api_base) => {
    expect(HarnessSchema.safeParse({ ...API_HARNESS, api_base }).error?.issues).toEqual([
      expect.objectContaining({ path: ["api_base"] }),
    ]);
  });

  it.each([
    "bad-name", "PATH", "HOME", "ORCH_DEPTH", "LD_PRELOAD", "HTTPS_PROXY", "FREEHAND_HOME", "FREEHAND_AUTH_BASE",
    "PROMPT_COMMAND", "TMP", "CDPATH",
  ])("rejects invalid or reserved api_key_env %s", (api_key_env) => {
    expect(HarnessSchema.safeParse({ ...API_HARNESS, api_key_env }).error?.issues).toEqual([
      expect.objectContaining({ path: ["api_key_env"] }),
    ]);
  });

  it.each([
    [{ default_upstream_provider: "anthropic", auth_mode: "none" }, "auth_mode"],
    [{ default_upstream_provider: "openai-chat", auth_mode: "chatgpt" }, "auth_mode"],
    [{ ...CHATGPT_HARNESS, api_base: API_BASE }, "auth_mode"],
    [{ default_upstream_provider: "copilot", api_base: API_BASE }, "default_upstream_provider"],
    [{ default_upstream_provider: "copilot", api_key_env: "ZAI_API_KEY" }, "default_upstream_provider"],
    [{ default_upstream_provider: "copilot", auth_mode: "api_key" }, "default_upstream_provider"],
    [{ default_upstream_provider: "unknown" }, "default_upstream_provider"],
    [{ auth_mode: "unknown" }, "auth_mode"],
  ])("rejects unsupported endpoint settings %j", (endpoint, field) => {
    expect(HarnessSchema.safeParse({ ...STOCK, ...endpoint }).error?.issues).toEqual([
      expect.objectContaining({ path: [field] }),
    ]);
  });

  it("allows all three endpoint fields in a sparse override's _unset", () => {
    const override = { harnesses: { "freehand-local": { _unset: ["api_base", "api_key_env", "auth_mode"] } } };
    expect(OverridesSchema.parse(override)).toEqual(override);
  });

  it.each([["freehand", false], ["freehand-wrapper", true], ["/usr/local/bin/freehand", true]])(
    "stamps custom based on the CLI binary %s",
    async (binary, wrapper) => {
      const userPath = join(root, "models.toml");
      vi.stubEnv("ORCH_MODELS_PATH", userPath);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await runConfigCommand(["set", "harnesses.freehand-local", JSON.stringify({ ...API_HARNESS, binary })]);

      const saved = parseUserOverrides(read(userPath)).harnesses?.["freehand-local"];
      expect(saved).toMatchObject({ driver: "freehand", binary, api_base: API_BASE });
      if (wrapper) expect(saved).toHaveProperty("custom", true);
      else expect(saved).not.toHaveProperty("custom");

      const resolved = new ConfigManager({ userPath }).load();
      expect(resolved.config_warnings).toEqual([]);
      expect(resolved.quarantined).toEqual([]);
      const harness = resolved.harnesses["freehand-local"];
      expect(isWrapperHarness("freehand", harness)).toBe(wrapper);
      expect(resolveHarnessEnvelopes(adapter.executionEnvelopes, "freehand", harness)).toEqual(
        wrapper ? { readonly: UNVERIFIED, write: UNVERIFIED } : adapter.executionEnvelopes,
      );
      expect(resolveHarnessEcosystemEnvelopes(adapter, harness)).toEqual(
        wrapper ? { readonly: ECOSYSTEM_UNVERIFIED, write: ECOSYSTEM_UNVERIFIED } : adapter.ecosystemEnvelopes,
      );
    },
  );
});

describe("Freehand MCP client", () => {
  const setupFixture = () => makeFixture({ env: { FREEHAND_HOME: realHome } });
  // The shared installer fixture owns a separate temporary directory.
  let fixture: ReturnType<typeof setupFixture> | undefined;
  afterEach(() => {
    if (fixture) rmSync(fixture.root, { recursive: true, force: true });
    fixture = undefined;
  });

  it("setup installs and verifies the persistent stdio entry and skill under FREEHAND_HOME", async () => {
    fixture = setupFixture();
    const { ctx } = fixture;
    const { io, out } = captureIo();
    expect(await runSetupCommand(["--target", "freehand", "--json"], io, ctx)).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      targets: [{ verified: true, mcp: { action: "created" }, skill: { action: "created" } }],
    });
    expect(JSON.parse(read(join(realHome, "config.json")))).toEqual({
      mcp_servers: { orchestrator: { command: ctx.nodePath, args: [ctx.entryPath, "mcp"], persistent: true } },
    });
    expect(read(join(realHome, "skills", "orchestrate", "SKILL.md"))).toBe(SKILL_BODY);
  });

  it.each([{}, { persistent: false }])("updates a stale entry in place (%j)", async (persistent) => {
    fixture = setupFixture();
    const { ctx } = fixture;
    const configPath = join(realHome, "config.json");
    const orchestrator = { command: ctx.nodePath, args: [ctx.entryPath, "mcp"], cwd, env: { EXAMPLE: "keep" } };
    const original = {
      mcp_servers: { orchestrator: { ...orchestrator, ...persistent }, docs: { command: "docs", persistent: false } },
      hooks: { example: ["fixture"] }, projects: { [cwd]: "trusted" }, connections: { local: { models: ["example"] } },
    };
    writeJson(configPath, original);
    expect(await inspectMcp(CLIENTS.freehand, ctx)).toMatchObject({ status: "stale", detail: expect.stringContaining("persistent") });
    expect(await installMcpClient(CLIENTS.freehand, ctx, INSTALL)).toMatchObject({ action: "updated", status_after: "current" });
    expect(JSON.parse(read(configPath))).toEqual({
      ...original, mcp_servers: { ...original.mcp_servers, orchestrator: { ...orchestrator, persistent: true } },
    });
    expect(await inspectMcp(CLIENTS.freehand, ctx)).toMatchObject({ status: "current" });
  });
});

describe("Freehand credentials", () => {
  it.skipIf(process.platform === "win32")("serializes concurrent ChatGPT refreshes and writes a private, scoped lease", async () => {
    const authPath = join(realHome, "auth.json");
    writeJson(authPath, hostAuth());
    vi.stubEnv("PATH", binDir);
    const python = executable("python3", "#!/bin/sh\nexit 98\n");
    const binaryPath = executable("freehand", `#!${python}\n`);
    const fresh = hostAuth(Math.floor(Date.now() / 1000) + 3600, true, "fixture-rotated-refresh");
    const refresh = vi.fn<FreehandRefreshRunner>(async () => {
      writeJson(authPath, fresh);
      return { ok: true, stderr: "" };
    });
    const proxy = "http://proxy.example.test:8080";
    const options = {
      endpoint: CHATGPT, realFreehandHome: realHome, binaryPath,
      env: { HTTPS_PROXY: proxy, NO_PROXY: "example.test", OPENAI_API_KEY: "unused" }, refreshRunner: refresh,
    };
    const seeds = ["first-job", "second-job"];
    const [first, second] = await Promise.all(seeds.map((leaseSeed) => prepareFreehandCredentials({ ...options, leaseSeed })));
    expect(refresh).toHaveBeenCalledExactlyOnceWith(python, realHome, { FREEHAND_HOME: realHome, HTTPS_PROXY: proxy, NO_PROXY: "example.test" });

    const input = request(CHATGPT_HARNESS);
    const invocation = await adapter.buildInvocation(input);
    const jobAuthPath = join(input.jobDir, "fh-home", "auth.json");
    expect(statSync(jobAuthPath).mode & 0o777).toBe(0o600);
    const diskLease = JSON.parse(read(jobAuthPath));
    const { access_token, expires_at, plan_usage } = fresh.accounts["active-account"];
    const expectLease = (lease: typeof first | typeof invocation, auth: unknown, seed: string) => {
      const sentinel = `agrmcp-lease-${createHash("sha256").update(seed).digest("hex").slice(0, 32)}`;
      expect(auth).toEqual({
        active: fresh.active,
        accounts: { [fresh.active]: { access_token, expires_at, plan_usage, refresh_token: sentinel } },
        api_keys: {},
      });
      expect(lease.secrets).toEqual([access_token, sentinel]);
      expect(lease.envOverrides).toHaveProperty("FREEHAND_AUTH_BASE", "disabled://freehand-lease-refresh-disabled");
      for (const key of ["NO_PROXY", "no_proxy"]) expect(lease.envOverrides?.[key]?.split(",")).toContain(".invalid");
    };
    expectLease(first, first.authJson, seeds[0]);
    expectLease(second, second.authJson, seeds[1]);
    expectLease(invocation, diskLease, input.jobDir);
    expect(first.envOverrides.NO_PROXY.split(",")).toContain("example.test");
    expect(first.leaseExpiresAtMs).toBe(expires_at * 1000);
    expect(invocation.usesChatGptLease).toBe(true);
    expect(JSON.parse(read(authPath))).toEqual(fresh);
  });

  it.skipIf(process.platform === "win32").each(["failed refresh", "changed subject"] as const)(
    "refuses to lease a nearly expired token after a %s", async (scenario) => {
      const authPath = join(realHome, "auth.json");
      const original = hostAuth(Math.floor(Date.now() / 1000) + 30);
      writeJson(authPath, original);
      const python = executable("python3", "#!/bin/sh\nexit 98\n");
      const binaryPath = executable("freehand", `#!${python}\n`);
      const updated = hostAuth(Math.floor(Date.now() / 1000) + 3600);
      updated.accounts["other-account"] = { ...updated.accounts["active-account"] };
      updated.active = "other-account";
      const refreshRunner = vi.fn<FreehandRefreshRunner>(async () => {
        if (scenario === "failed refresh") return { ok: false, stderr: "fixture-secret-in-refresh-stderr" };
        writeJson(authPath, updated);
        return { ok: true, stderr: "" };
      });
      await expect(prepareFreehandCredentials({ endpoint: CHATGPT, realFreehandHome: realHome, binaryPath, env, refreshRunner }))
        .rejects.toMatchObject({
          code: "AUTH_REQUIRED",
          message: expect.stringContaining(scenario === "failed refresh" ? "expires in less than" : "account changed"),
        });
      expect(refreshRunner).toHaveBeenCalledTimes(1);
      expect(JSON.parse(read(authPath))).toEqual(scenario === "failed refresh" ? original : updated);
    },
  );

  it.skipIf(process.platform === "win32")("refuses a different active subject after waiting for the lease lock", async () => {
    const authPath = join(realHome, "auth.json");
    const original = hostAuth();
    writeJson(authPath, original);
    const switched = hostAuth(Math.floor(Date.now() / 1000) + 3600);
    switched.accounts["other-account"] = { ...switched.accounts["active-account"], access_token: "fixture-switched-access" };
    switched.active = "other-account";
    const python = executable("python3", "#!/bin/sh\nexit 98\n");
    const binaryPath = executable("freehand", `#!${python}\n`);

    let startRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { startRefresh = resolve; });
    let releaseRefresh!: () => void;
    const secondRead = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const refreshRunner = vi.fn<FreehandRefreshRunner>(async () => {
      startRefresh();
      await secondRead;
      writeJson(authPath, switched);
      return { ok: true, stderr: "" };
    });
    const options = { endpoint: CHATGPT, realFreehandHome: realHome, binaryPath, env, refreshRunner };
    const first = expect(prepareFreehandCredentials(options)).rejects.toMatchObject({
      code: "AUTH_REQUIRED", message: expect.stringContaining("account changed during the token refresh"),
    });
    await refreshStarted;

    const { open } = await vi.importActual<typeof fsPromises>("node:fs/promises");
    vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
      const file = await open(...args);
      const close = file.close.bind(file);
      vi.spyOn(file, "close").mockImplementationOnce(async () => {
        await close();
        // The second caller read the original account before the first caller switches it under the lock.
        releaseRefresh();
      });
      return file;
    });
    const second = expect(prepareFreehandCredentials(options)).rejects.toMatchObject({
      code: "AUTH_REQUIRED", message: expect.stringContaining("account changed while the job waited"),
    });
    await Promise.all([first, second]);
    expect(refreshRunner).toHaveBeenCalledTimes(1);
    expect(JSON.parse(read(authPath))).toEqual(switched);
  });

  it.skipIf(process.platform === "win32")("uses the Python interpreter on the env shebang's PATH", async () => {
    const authPath = join(realHome, "auth.json");
    writeJson(authPath, hostAuth());
    executable("python3", "#!/bin/sh\nexit 98\n");
    const pythonDir = join(root, "shebang-path");
    const python = join(pythonDir, "python3");
    write(python, "#!/bin/sh\nexit 97\n", 0o755);
    const binaryPath = executable("freehand", `#!/usr/bin/env -S PATH=${pythonDir} python3\n`);
    const fresh = hostAuth(Math.floor(Date.now() / 1000) + 3600);
    const refreshRunner = vi.fn<FreehandRefreshRunner>(async () => {
      writeJson(authPath, fresh);
      return { ok: true, stderr: "" };
    });

    const lease = await prepareFreehandCredentials({ endpoint: CHATGPT, realFreehandHome: realHome, binaryPath, env, refreshRunner });
    expect(refreshRunner).toHaveBeenCalledExactlyOnceWith(python, realHome, { FREEHAND_HOME: realHome });
    expect(lease.authJson).toHaveProperty("active", fresh.active);
  });

  it.skipIf(process.platform === "win32").each([undefined, "fixture-env-deepseek"])(
    "copies only the configured key into the job auth file (env override %s)",
    async (override) => {
      installFakeFreehand();
      writeJson(join(realHome, "auth.json"), hostAuth());
      const input = request(API_HARNESS);
      const inherited = {
        PATH: binDir, HOME: root, LC_ALL: "C", LC_MESSAGES: "C", HTTPS_PROXY: "http://proxy.example.test:8080",
        SSL_CERT_FILE: "/test/ca.pem", NODE_EXTRA_CA_CERTS: "/test/extra.pem",
        ORCH_DEPTH: "2", ORCH_JOB_ID: "job", ORCH_JOB_CHAIN: "parent", ORCH_MAX_DEPTH: "5",
      };
      input.env = {
        ...inherited, FREEHAND_HOME: realHome, FREEHAND_AUTH_BASE: "https://auth.example.test",
        ANTHROPIC_API_KEY: "fixture-anthropic", OPENAI_API_KEY: "fixture-openai", ZAI_API_KEY: "fixture-zai",
        ...(override ? { DEEPSEEK_API_KEY: override } : {}),
      };
      const invocation = await adapter.buildInvocation(input);
      const expectedKey = override ?? "fixture-saved-deepseek";
      const jobHome = join(input.jobDir, "fh-home");
      expect(JSON.parse(read(join(jobHome, "auth.json")))).toEqual({
        active: null, accounts: {}, api_keys: { DEEPSEEK_API_KEY: expectedKey },
      });
      expect(invocation.secrets).toEqual([expectedKey]);
      expect(invocation.tempDirs).toEqual([jobHome]);
      expect(readdirSync(join(jobHome, "home"))).toEqual([]);
      expect(invocation.envAllowlist).toBeDefined();
      const attemptedOverride = { ORCH_DEPTH: "0", ORCH_JOB_ID: "wrong", ORCH_JOB_CHAIN: "wrong", ORCH_MAX_DEPTH: "0" };
      expect(applyEnvOverrides(input.env, { ...invocation.envOverrides, ...attemptedOverride }, "linux", invocation.envAllowlist)).toEqual({
        ...inherited, HOME: join(jobHome, "home"), FREEHAND_HOME: jobHome, PYTHONDONTWRITEBYTECODE: "1",
      });
    },
  );

  it("checks ChatGPT login offline using refresh_token and plan_usage even if the access token expired", async () => {
    const authPath = join(realHome, "auth.json");
    const original = hostAuth();
    writeJson(authPath, original);
    const options = { endpoint: CHATGPT, realFreehandHome: realHome, env };
    await expect(inspectFreehandAuthOffline(options)).resolves.toEqual({ status: "ready", usesChatGptOAuth: true });
    expect(JSON.parse(read(authPath))).toEqual(original);
    for (const invalid of [hostAuth(EXPIRED, false), hostAuth(EXPIRED, true, "")]) {
      writeJson(authPath, invalid);
      await expect(inspectFreehandAuthOffline(options)).resolves.toMatchObject({ status: "unauthenticated" });
    }
  });

  it("checks endpoints, missing keys and malformed auth offline", async () => {
    const authPath = join(realHome, "auth.json");
    const endpoint = { provider: "openai-chat", apiKeyEnv: "DEEPSEEK_API_KEY", authMode: "api_key" } as const;
    const inspect = (route = { ...endpoint, apiBase: API_BASE }, shellEnv = env) =>
      inspectFreehandAuthOffline({ endpoint: route, realFreehandHome: realHome, env: shellEnv });
    await expect(inspectFreehandAuthOffline({ endpoint, realFreehandHome: realHome, env }))
      .resolves.toMatchObject({ status: "unauthenticated", note: expect.stringContaining("requires api_base") });
    await expect(inspect()).resolves.toMatchObject({ status: "unauthenticated" });
    await expect(inspect(undefined, { DEEPSEEK_API_KEY: "fixture-env-key" })).resolves.toEqual({ status: "ready" });
    writeJson(authPath, hostAuth());
    await expect(inspect()).resolves.toEqual({ status: "ready" });
    write(authPath, "{ broken JSON");
    await expect(inspect()).resolves.toMatchObject({ status: "unknown", note: expect.stringContaining("not valid JSON") });
    await expect(inspectFreehandAuthOffline({
      endpoint: { ...endpoint, apiBase: "http://localhost:1234/v1", authMode: "none" }, realFreehandHome: realHome, env,
    })).resolves.toEqual({ status: "ready" });
  });

  it.skipIf(process.platform === "win32")("sizes the ChatGPT lease to the job budget and warns when a fresh token is still shorter", async () => {
    const authPath = join(realHome, "auth.json");
    const nowSec = () => Math.floor(Date.now() / 1000);
    const original = hostAuth(nowSec() + 2000);
    writeJson(authPath, original);
    vi.stubEnv("PATH", binDir);
    const python = executable("python3", "#!/bin/sh\nexit 98\n");
    const binaryPath = executable("freehand", `#!${python}\n`);
    const fresh = hostAuth(nowSec() + 3600, true, "fixture-rotated-refresh");
    const refreshRunner = vi.fn<FreehandRefreshRunner>(async () => {
      writeJson(authPath, fresh);
      return { ok: true, stderr: "" };
    });
    const options = { endpoint: CHATGPT, realFreehandHome: realHome, binaryPath, env, refreshRunner };

    // Negative control: without a budget, 2000 s left is above the default 1800 s threshold, so nothing is refreshed.
    const unsized = await prepareFreehandCredentials(options);
    expect(refreshRunner).not.toHaveBeenCalled();
    expect(unsized.warnings).toEqual([]);

    const sized = await prepareFreehandCredentials({ ...options, expectedRunSec: 3600 });
    expect(refreshRunner).toHaveBeenCalledTimes(1);
    expect(sized.authJson).toMatchObject({ accounts: { "active-account": { expires_at: fresh.accounts["active-account"].expires_at } } });
    // About 3600 - 300 s of the fresh token are usable before Freehand's own refresh threshold: under the 60 minute budget.
    expect(sized.warnings).toEqual([
      expect.stringMatching(/covers about 5[45] minutes before Freehand's refresh threshold, shorter than the ~60 minute job budget/),
    ]);

    // The adapter forwards the runner's budget: the fresh token (no refresh needed) still triggers the coverage warning.
    const invocation = await adapter.buildInvocation({ ...request(CHATGPT_HARNESS), expectedRunSec: 3600 });
    expect(refreshRunner).toHaveBeenCalledTimes(1);
    expect(invocation.warnings).toContainEqual(expect.stringContaining("shorter than the ~60 minute job budget"));
    const short = await adapter.buildInvocation({ ...request(CHATGPT_HARNESS), jobDir: join(root, "runs", "short"), expectedRunSec: 600 });
    expect(short.warnings.some((warning) => warning.includes("job budget"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("never sends a default provider key to a custom api_base without api_key_env", async () => {
    writeJson(join(realHome, "auth.json"), { ...hostAuth(), api_keys: { OPENAI_API_KEY: "fixture-saved-openai", ANTHROPIC_API_KEY: "fixture-saved-anthropic" } });
    const shellEnv = { ...env, OPENAI_API_KEY: "fixture-env-openai", ANTHROPIC_API_KEY: "fixture-env-anthropic" };
    const prepare = (endpoint: Parameters<typeof prepareFreehandCredentials>[0]["endpoint"]) =>
      prepareFreehandCredentials({ endpoint, realFreehandHome: realHome, binaryPath: join(binDir, "freehand"), env: shellEnv });
    const inspect = (endpoint: Parameters<typeof inspectFreehandAuthOffline>[0]["endpoint"]) =>
      inspectFreehandAuthOffline({ endpoint, realFreehandHome: realHome, env: shellEnv });

    for (const provider of ["openai-responses", "openai-chat"] as const) {
      const keyless = { provider, apiBase: API_BASE, authMode: "auto" } as const;
      const lease = await prepare(keyless);
      expect(lease.authJson).toEqual({ active: null, accounts: {}, api_keys: {} });
      expect(lease.secrets).toEqual([]);
      await expect(inspect(keyless)).resolves.toEqual({ status: "ready" });
    }
    for (const endpoint of [
      { provider: "openai-chat", apiBase: API_BASE, authMode: "api_key" },
      { provider: "openai-responses", apiBase: API_BASE, authMode: "api_key" },
      { provider: "anthropic", apiBase: API_BASE, authMode: "auto" },
    ] as const) {
      await expect(prepare(endpoint)).rejects.toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("requires api_key_env") });
      await expect(inspect(endpoint)).resolves.toMatchObject({ status: "unauthenticated", note: expect.stringContaining("requires api_key_env") });
    }
    // An explicitly named key is still the one staged.
    const named = await prepare({ provider: "openai-chat", apiBase: API_BASE, apiKeyEnv: "OPENAI_API_KEY", authMode: "auto" });
    expect(named.authJson).toEqual({ active: null, accounts: {}, api_keys: { OPENAI_API_KEY: "fixture-env-openai" } });
  });

  it("inherits the user's api_key_env only for the user's own api_base", () => {
    const userConfig = { api_key_env: "DEEPSEEK_API_KEY", api_base: API_BASE };
    expect(resolveFreehandEndpoint({ provider: "openai-responses" }, userConfig))
      .toEqual({ provider: "openai-responses", apiBase: API_BASE, apiKeyEnv: "DEEPSEEK_API_KEY", authMode: "auto" });
    expect(resolveFreehandEndpoint({ apiBase: `${API_BASE}/` }, userConfig)).toHaveProperty("apiKeyEnv", "DEEPSEEK_API_KEY");
    expect(resolveFreehandEndpoint({ apiBase: "https://other.example.test/v1" }, userConfig))
      .toEqual({ provider: "openai-responses", apiBase: "https://other.example.test/v1", authMode: "auto" });
    // A key the user named for the default address is not carried to a harness-set custom address either.
    expect(resolveFreehandEndpoint({ apiBase: API_BASE }, { api_key_env: "DEEPSEEK_API_KEY" })).not.toHaveProperty("apiKeyEnv");
    expect(resolveFreehandEndpoint({}, { api_key_env: "DEEPSEEK_API_KEY" })).toHaveProperty("apiKeyEnv", "DEEPSEEK_API_KEY");
  });

  it.skipIf(process.platform === "win32")("stages no key when the harness moves the user's endpoint to another api_base", async () => {
    installFakeFreehand();
    writeJson(join(realHome, "config.json"), { api_key_env: "DEEPSEEK_API_KEY" });
    writeJson(join(realHome, "auth.json"), hostAuth());
    const input = request({ ...STOCK, default_upstream_provider: "openai-responses", api_base: API_BASE, auth_mode: "auto" });
    input.env = { ...env, DEEPSEEK_API_KEY: "fixture-env-deepseek", OPENAI_API_KEY: "fixture-env-openai" };
    const invocation = await adapter.buildInvocation(input);
    const jobHome = join(input.jobDir, "fh-home");
    expect(JSON.parse(read(join(jobHome, "auth.json")))).toEqual({ active: null, accounts: {}, api_keys: {} });
    expect(invocation.secrets).toEqual([]);
    expect(invocation.args).not.toContain("--api-key-env");
    expect(JSON.parse(read(join(jobHome, "config.json")))).not.toHaveProperty("api_key_env");
  });

  it.skipIf(process.platform === "win32").each<[string, Record<string, unknown>, string | undefined]>([
    ["the same provider", { provider: "openai-chat", api_base: API_BASE }, API_BASE],
    ["another provider", { provider: "anthropic", api_base: API_BASE }, undefined],
    ["no provider (openai-responses)", { api_base: API_BASE }, undefined],
    ["no api_base", { provider: "openai-chat" }, undefined],
  ])("resolves openai-chat api_base from a config.json with %s", async (_label, userConfig, inherited) => {
    installFakeFreehand();
    writeJson(join(realHome, "config.json"), userConfig);
    const input = request({ ...STOCK, default_upstream_provider: "openai-chat", auth_mode: "none" });
    if (inherited === undefined) {
      await expect(adapter.buildInvocation(input)).rejects.toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("requires api_base") });
      expect(existsSync(join(input.jobDir, "fh-home"))).toBe(false);
      return;
    }
    const invocation = await adapter.buildInvocation(input);
    expect(invocation.args.slice(0, 4)).toEqual(["--provider", "openai-chat", "--api-base", inherited]);
  });
});

describe("Freehand Bubblewrap sandbox", () => {
  function sandboxOptions() {
    const jobFreehandHome = join(root, "job", "fh-home");
    writeJson(join(jobFreehandHome, "config.json"), { fixture: "job" });
    return { binaryPath: "/bin/sh", freehandArgs: ["-c", ":"], cwd, jobFreehandHome, realFreehandHome: realHome, homeDir: root, env };
  }

  function underTmp(path: string): boolean {
    const fromTmp = relative("/tmp", path);
    return fromTmp === "" || (!isAbsolute(fromTmp) && fromTmp !== ".." && !fromTmp.startsWith(`..${sep}`));
  }

  async function withOutsideTmpFixture(run: (fixture: string) => void | Promise<void>): Promise<void> {
    const workspace = realpathSync(process.cwd());
    const scratch = mkdtempSync(join(underTmp(workspace) ? homedir() : workspace, ".agrmcp-bwrap-test-"));
    try {
      const fixture = realpathSync(scratch);
      expect(underTmp(fixture)).toBe(false);
      await run(fixture);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  it.skipIf(process.platform === "win32").each([false, true])(
    "builds the exact mount and namespace sequence (skills mounted: %s)", async (skills) => {
      await withOutsideTmpFixture((fixture) => {
        const host = join(fixture, "real-freehand");
        const state = join(fixture, "state");
        const runsDir = join(fixture, "runs");
        const hostTmp = join(fixture, "host-tmp");
        const skillsSourceDir = join(host, "skills");
        const jobFreehandHome = join(runsDir, "job", "fh-home");
        const checkout = join(fixture, "checkout");
        const symlinkTarget = join(fixture, "escaped-auth.json");
        for (const dir of [state, hostTmp, skillsSourceDir, checkout]) mkdirSync(dir, { recursive: true });
        writeJson(join(jobFreehandHome, "config.json"), { fixture: "job" });
        writeJson(symlinkTarget, { fixture: "host secret" });
        symlinkSync(symlinkTarget, join(host, "auth.json"));
        vi.stubEnv("ORCH_STATE_DIR", state);
        const bwrapPath = "/usr/bin/bwrap";
        const binaryPath = realpathSync("/bin/sh");
        expect(buildFreehandBwrapArgs({
          binaryPath, freehandArgs: ["-c", ":"], cwd: checkout, jobFreehandHome, realFreehandHome: host, homeDir: fixture,
          env: { ORCH_MODELS_PATH: join(fixture, "unused-config", "models.toml"), TMPDIR: hostTmp },
          runsDir, bwrapPath, ...(skills ? { skillsSourceDir } : {}),
        })).toEqual({
          command: bwrapPath,
          cwd: checkout,
          sandboxFreehandHome: JOB_MOUNT,
          sandboxHome: `${JOB_MOUNT}/home`,
          args: [
            "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
            "--tmpfs", runsDir, "--tmpfs", state, "--tmpfs", hostTmp, "--tmpfs", host,
            "--ro-bind", "/dev/null", symlinkTarget,
            "--bind", jobFreehandHome, JOB_MOUNT,
            "--ro-bind", join(jobFreehandHome, "config.json"), `${JOB_MOUNT}/config.json`,
            ...(skills ? ["--ro-bind", skillsSourceDir, `${JOB_MOUNT}/skills`] : []),
            "--unshare-user", "--cap-drop", "ALL", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session",
            "--chdir", checkout, "--", binaryPath, "-c", ":",
          ],
        });
      });
    },
  );

  it("refuses a cwd inside the real Freehand home", () => {
    const nested = join(realHome, "unsafe-cwd");
    mkdirSync(nested);
    expect(() => buildFreehandBwrapArgs({ ...sandboxOptions(), cwd: nested, bwrapPath: "/usr/bin/bwrap" }))
      .toThrow(expect.objectContaining({ code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining("working directory") }));
  });

  it.each([
    ["runs", "private state directory"],
    ["state", "state directory itself"],
    ["config", "agrmcp config"],
  ])("refuses to rebind the %s directory as cwd", (name, reason) => {
    const privateCwd = join(root, name);
    mkdirSync(privateCwd);
    vi.stubEnv("ORCH_STATE_DIR", join(root, "state"));
    expect(() => buildFreehandBwrapArgs({
      ...sandboxOptions(), cwd: privateCwd, runsDir: join(root, "runs"), bwrapPath: "/usr/bin/bwrap",
      env: { ...env, ORCH_MODELS_PATH: join(root, "config", "models.toml") },
    })).toThrow(expect.objectContaining({ code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining(reason) }));
  });

  it.each([
    ["TMPDIR", "host temporary directory"],
    ["TEMP", "host temporary directory"],
    ["TMP", "host temporary directory"],
    ["XDG_RUNTIME_DIR", "overlaps XDG_RUNTIME_DIR"],
  ])("refuses a cwd containing the host %s directory", (name, reason) => {
    const hostDir = join(cwd, "host-dir");
    mkdirSync(hostDir);
    expect(() => buildFreehandBwrapArgs({
      ...sandboxOptions(), env: { ...env, [name]: hostDir }, bwrapPath: "/usr/bin/bwrap",
    })).toThrow(expect.objectContaining({ code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining(reason) }));
  });

  describe("shared readonly topology", () => {
    const protectedTargets = [
      { name: "runsDir", reason: "a private directory" },
      { name: "realFreehandHome", reason: "a private directory" },
      { name: "configDir", reason: "a private directory" },
      { name: "TMPDIR", reason: "a host temporary or socket directory" },
      { name: "XDG_RUNTIME_DIR", reason: "a host temporary or socket directory" },
    ] as const;

    it.each((["gitdir", "commondir"] as const).flatMap((pointer) => protectedTargets.map((target) => ({ pointer, ...target }))))(
      "refuses a $pointer pointer into $name even when the target looks like Git metadata", ({ pointer, name, reason }) => {
        const paths = {
          runsDir: join(root, "runs"), realFreehandHome: realHome, configDir: join(root, "config"),
          TMPDIR: join(root, "host-temp"), XDG_RUNTIME_DIR: join(root, "host-sockets"),
        };
        vi.stubEnv("ORCH_STATE_DIR", join(root, "state"));
        const options = {
          ...sandboxOptions(), runsDir: paths.runsDir,
          env: { ...env, ORCH_MODELS_PATH: join(paths.configDir, "models.toml"), TMPDIR: paths.TMPDIR, XDG_RUNTIME_DIR: paths.XDG_RUNTIME_DIR },
        };
        const safeGit = join(root, "git-metadata");
        const target = join(paths[name], "git-metadata");
        for (const dir of [safeGit, target]) {
          mkdirSync(join(dir, "objects"), { recursive: true });
          write(join(dir, "HEAD"), "ref: refs/heads/main\n");
        }
        const dotGit = join(cwd, ".git");
        write(dotGit, `gitdir: ${relative(cwd, safeGit)}\n`);
        expect(computeFreehandSandboxTopology(options).checkout).toEqual({ root: cwd, gitDir: safeGit, commonDir: safeGit });

        if (pointer === "gitdir") write(dotGit, `gitdir: ${relative(cwd, target)}\n`);
        else write(join(safeGit, "commondir"), `${relative(safeGit, target)}\n`);
        expect(() => computeFreehandSandboxTopology(options)).toThrow(expect.objectContaining({
          code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining(`checkout's ${pointer} pointer targets ${reason}`),
        }));
      },
    );
  });

  it("masks both TEMP and TMP outside the already masked /tmp", async () => {
    await withOutsideTmpFixture((fixture) => {
      const temp = join(fixture, "host-temp");
      const tmp = join(fixture, "host-tmp");
      for (const dir of [temp, tmp]) mkdirSync(dir);
      const { args } = buildFreehandBwrapArgs({
        ...sandboxOptions(), env: { ...env, TEMP: temp, TMP: tmp }, bwrapPath: "/usr/bin/bwrap",
      });
      expect(args.filter((_arg, index) => args[index - 1] === "--tmpfs")).toEqual(expect.arrayContaining([temp, tmp]));
    });
  });

  it.skipIf(process.platform === "win32").each(["auth.json", "config.json"])(
    "omits a skills mount containing the target of a symlinked %s", (file) => {
      const skillsSourceDir = join(root, "skills");
      const target = join(skillsSourceDir, file);
      writeJson(target, { fixture: "private" });
      symlinkSync(target, join(realHome, file));
      const { args } = buildFreehandBwrapArgs({ ...sandboxOptions(), skillsSourceDir, bwrapPath: "/usr/bin/bwrap" });
      expect(args).not.toContain(`${JOB_MOUNT}/skills`);
    },
  );

  it.each(["runs", "state", "config"])("omits a skills mount inside the private %s directory", (name) => {
    const skillsSourceDir = join(root, name, "skills");
    mkdirSync(skillsSourceDir, { recursive: true });
    vi.stubEnv("ORCH_STATE_DIR", join(root, "state"));
    const { args } = buildFreehandBwrapArgs({
      ...sandboxOptions(), skillsSourceDir, runsDir: join(root, "runs"), bwrapPath: "/usr/bin/bwrap",
      env: { ...env, ORCH_MODELS_PATH: join(root, "config", "models.toml") },
    });
    expect(args).not.toContain(`${JOB_MOUNT}/skills`);
  });

  it.skipIf(process.platform === "win32").each([
    ["linux", false, "was not found"],
    ["darwin", false, "The Seatbelt launcher (sandbox-exec) was not found or is not executable."],
    ["linux", true, "self-test failed"],
  ] as const)("fails closed on %s (bwrap stub present: %s, expected reason: %s)", async (platform, hasBwrap, detail) => {
    installFakeFreehand();
    if (hasBwrap) stubBwrap(false);
    const input = request();
    // A login would fail if credential handling happened before the sandbox check.
    input.harness = CHATGPT_HARNESS;
    const platformAdapter = new FreehandAdapter({ platform, sandboxExecPath: join(binDir, "sandbox-exec") });
    await expect(platformAdapter.buildInvocation({ ...input, mode: "readonly" })).rejects.toMatchObject({
      code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining(detail),
    });
  });

  it("enforces kernel readonly mounts and hides host credentials", async (context) => {
    const probe = await probeFreehandBwrap({ binaryPath: "/bin/bash", timeoutMs: 2000 });
    if (!probe.available || !probe.bwrapPath) {
      const reason = probe.reason ?? "Real bwrap unavailable";
      if (process.env.AGRMCP_REQUIRE_BWRAP_TESTS === "1") throw new Error(reason);
      context.skip(true, reason);
      return;
    }
    const bwrapPath = probe.bwrapPath;
    await withOutsideTmpFixture(async (fixture) => {
      const checkout = join(fixture, "checkout");
      const host = join(fixture, "real-freehand");
      const hostHome = join(fixture, "host-home");
      const state = join(checkout, "nested", "state");
      const runsDir = join(state, "runs");
      const jobFreehandHome = join(runsDir, "current-job", "fh-home");
      const siblingAuth = join(runsDir, "sibling-job", "fh-home", "auth.json");
      const hostConfig = join(host, "config.json");
      const forbidden = join(checkout, "forbidden.txt");
      vi.stubEnv("ORCH_STATE_DIR", state);
      writeJson(hostConfig, { fixture: "host" });
      writeJson(siblingAuth, { secret: "sibling-fixture-secret" });
      writeJson(join(jobFreehandHome, "config.json"), { fixture: "job" });
      mkdirSync(join(jobFreehandHome, "home"));
      for (const rc of [".profile", ".bashrc"]) write(join(hostHome, rc), "host startup fixture\n");
      write(join(checkout, "readable.txt"), "checkout fixture\n");
      const script = `
        set -eu
        test "$(cat readable.txt)" = 'checkout fixture'
        if cat "$1"; then exit 89; fi
        if cat "$2"; then exit 90; fi
        test "$HOME" = "$FREEHAND_HOME/home"
        test -z "$(ls -A "$HOME")"
        test ! -e "$HOME/.profile" && test ! -e "$HOME/.bashrc"
        mkdir "$FREEHAND_HOME/sessions"
        printf 'session fixture' > "$FREEHAND_HOME/sessions/result"
        if (printf fail > forbidden.txt); then exit 91; fi
        if (printf fail > "$FREEHAND_HOME/config.json"); then exit 92; fi
        test "$(cat "$FREEHAND_HOME/config.json")" = '{"fixture":"job"}'
      `;
      const invocation = buildFreehandBwrapArgs({
        binaryPath: "/bin/bash", freehandArgs: ["--noprofile", "--norc", "-c", script, "sandbox-check", hostConfig, siblingAuth],
        cwd: checkout, jobFreehandHome, realFreehandHome: host, homeDir: hostHome,
        env: { ORCH_MODELS_PATH: join(fixture, "unused-config", "models.toml") }, runsDir, bwrapPath,
      });
      // The checkout stays on the read-only root mount.
      expect(invocation.args.filter((arg) => arg === checkout)).toEqual([checkout]);
      const result = await execProbe(invocation.command, invocation.args, 5000, {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", FREEHAND_HOME: invocation.sandboxFreehandHome, HOME: invocation.sandboxHome },
      });
      expect(result.ok, result.stderr).toBe(true);
      expect(result.stderr).toContain(`${hostConfig}: No such file or directory`);
      expect(result.stderr).toContain(`${siblingAuth}: No such file or directory`);
      expect(result.stderr).toContain("forbidden.txt: Read-only file system");
      expect(result.stderr).toContain(`${JOB_MOUNT}/config.json: Read-only file system`);
      expect(read(join(jobFreehandHome, "sessions", "result"))).toBe("session fixture");
      expect(existsSync(forbidden)).toBe(false);
      expect(JSON.parse(read(hostConfig))).toEqual({ fixture: "host" });
      expect(JSON.parse(read(siblingAuth))).toEqual({ secret: "sibling-fixture-secret" });
    });
  }, 10_000);
});

describe("Freehand invocation and probe", () => {
  it.each(["--e", "--j", "--m", "--r", "--model", "--effort", "-pfoo", "-cfoo"])(
    "recognizes %s as a managed argument", (flag) => {
      expect(isFreehandManagedArg(flag)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32").each([
    "--provider", "--api-base=https://other.test", "--api-key-env", "--model", "--effort", "-p", "--print",
    "--json", "-c", "--continue", "--resume", "--fork", "--fork-session",
    "--mo", "--eff", "--cont", "-pfoo",
  ])("rejects managed flag %s in both modes", async (flag) => {
    for (const mode of ["readonly", "write"] as const) {
      await expect(adapter.buildInvocation({ ...request({ ...STOCK, extra_args: [flag] }), mode }))
        .rejects.toMatchObject({ code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining(JSON.stringify(flag.split("=")[0])) });
    }
  });

  it.skipIf(process.platform === "win32").each(["--conf", "-mfoo"])("blocks unverified argument %s in readonly mode", async (flag) => {
    await expect(adapter.buildInvocation({ ...request({ ...STOCK, extra_args: [flag] }), mode: "readonly" }))
      .rejects.toMatchObject({ code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining(JSON.stringify(flag)) });
  });

  it.skipIf(process.platform === "win32")("refuses even unmanaged extra_args in readonly and downgrades both envelope types", async () => {
    const harness = { ...STOCK, auth_mode: "none", extra_args: ["--verbose"] } as const;
    const input = request({ ...harness, extra_args: [...harness.extra_args] });
    expect(hasWriteSandboxOverride("freehand", [])).toBe(false);
    expect(hasWriteSandboxOverride("freehand", input.harness.extra_args)).toBe(true);
    await expect(adapter.buildInvocation({ ...input, mode: "readonly" }))
      .rejects.toMatchObject({ code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining("accept no extra_args") });
    expect(resolveHarnessEnvelopes(adapter.executionEnvelopes, "freehand", input.harness))
      .toEqual({ readonly: UNVERIFIED, write: UNVERIFIED });
    expect(resolveHarnessEcosystemEnvelopes(adapter, input.harness))
      .toEqual({ readonly: ECOSYSTEM_UNVERIFIED, write: ECOSYSTEM_UNVERIFIED });
    installFakeFreehand();
    const invocation = await adapter.buildInvocation(input);
    expect(invocation.args.at(-1)).toBe("--verbose");
  });

  it.skipIf(process.platform === "win32").each(["source", "cwd", "neither"] as const)(
    "copies trusted project state only for the selected checkout (%s)",
    async (trustedPath) => {
      const binary = installFakeFreehand();
      const input = request({ ...API_HARNESS, auth_mode: "none" });
      mkdirSync(join(cwd, ".git"));
      const sourceCwd = join(root, "source");
      mkdirSync(sourceCwd);
      if (trustedPath === "source") input.sourceCwd = sourceCwd;
      const hostConfig = {
        projects: { [trustedPath === "cwd" ? cwd : sourceCwd]: "trusted" },
        hooks: { example: ["fixture"] },
        shell_environment_policy: { ignore_default_excludes: true, exclude: ["PERSONAL_VAR", "*KEY*"] },
      };
      writeJson(join(realHome, "config.json"), hostConfig);
      const invocation = await adapter.buildInvocation(input);
      expect(invocation).toMatchObject({
        command: binary, stdin: input.prompt, outputMode: "streaming",
        args: ["--provider", "openai-chat", "--api-base", API_BASE, "--api-key-env", "DEEPSEEK_API_KEY",
          "--model", MODEL.cli_model, "--effort", "high", "-p", "-", "--json"],
      });
      expect(JSON.parse(read(join(input.jobDir, "fh-home", "config.json")))).toEqual({
        provider: "openai-chat", auth: "none", api_base: API_BASE, api_key_env: "DEEPSEEK_API_KEY", mcp_servers: {},
        projects: trustedPath === "neither" ? {} : { [cwd]: "trusted" },
        shell_environment_policy: {
          inherit: "all", ignore_default_excludes: false, exclude: ["*KEY*", "*SECRET*", "*TOKEN*", "FREEHAND_AUTH_BASE", "PERSONAL_VAR"],
        },
      });
      expect(JSON.parse(read(join(realHome, "config.json")))).toEqual(hostConfig);
    },
  );

  it.skipIf(process.platform !== "linux").each(["readonly", "write"] as const)(
    "isolates inherited MCP servers in %s mode",
    async (mode) => {
      installFakeFreehand();
      stubBwrap(true);
      const docs = { command: process.execPath, args: ["--stdio"], persistent: true };
      writeJson(join(realHome, "config.json"), {
        mcp_servers: { docs, ignored: { command: "ignored" }, orchestrator: { command: "agrmcp", args: ["mcp"] } },
      });
      const input = { ...request(), mode, inheritMcp: true, mcpAllowlist: ["docs"] };
      const invocation = await adapter.buildInvocation(input);
      const config = JSON.parse(read(join(input.jobDir, "fh-home", "config.json")));
      expect(config.mcp_servers).toEqual(mode === "readonly" ? {} : { docs: { ...docs, persistent: false } });
      if (mode === "write") {
        await expect(adapter.buildInvocation({ ...input, mcpAllowlist: ["orchestrator"] })).rejects.toMatchObject({
          code: "SANDBOX_POLICY_VIOLATION", message: expect.stringContaining("orchestrator"),
        });
      } else {
        expect(invocation.command).toBe(join(binDir, "bwrap"));
        expect(invocation.envOverrides).toMatchObject({ FREEHAND_HOME: JOB_MOUNT, HOME: `${JOB_MOUNT}/home`, TMPDIR: "/tmp" });
        expect(invocation.stdin).toContain("This is a read-only run");
      }
    },
  );

  it.skipIf(process.platform === "win32")("refuses to copy a symlinked AGENTS.md", async () => {
    installFakeFreehand();
    const target = join(realHome, "instructions.md");
    write(target, "Linked fixture instructions");
    symlinkSync(target, join(realHome, "AGENTS.md"));

    const input = request();
    const invocation = await adapter.buildInvocation(input);
    expect(invocation.warnings).toContainEqual(expect.stringContaining("AGENTS.md was not copied"));
    expect(existsSync(join(input.jobDir, "fh-home", "AGENTS.md"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("registers the expanded composite MCP header for redaction", async () => {
    installFakeFreehand();
    writeJson(join(realHome, "config.json"), {
      mcp_servers: { docs: { url: "https://docs.example.test/mcp", headers: { Authorization: "Fixture ${LC_MCP_KEY}:${LC_MCP_SIGNATURE}" } } },
    });
    const input = { ...request(), inheritMcp: true, mcpAllowlist: ["docs"] };
    input.env = { ...env, LC_MCP_KEY: "fixture-key", LC_MCP_SIGNATURE: "fixture-signature" };

    const invocation = await adapter.buildInvocation(input);
    expect(invocation.secrets).toContain("Fixture fixture-key:fixture-signature");
  });

  it.skipIf(process.platform === "win32")("rejects a stdio alias that resolves to the orchestrator", async () => {
    installFakeFreehand();
    const launcher = executable("agrmcp", "#!/bin/sh\nexit 98\n");
    const serverCwd = join(cwd, "tools");
    mkdirSync(serverCwd);
    symlinkSync(launcher, join(serverCwd, "docs-launcher"));
    writeJson(join(realHome, "config.json"), {
      mcp_servers: { docs: { command: "./docs-launcher", cwd: "tools", args: ["mcp"] } },
    });
    const input = { ...request(), inheritMcp: true, mcpAllowlist: ["docs"] };

    await expect(adapter.buildInvocation(input)).rejects.toMatchObject({
      code: "SANDBOX_POLICY_VIOLATION",
      message: expect.stringContaining(`launches the agent-router orchestrator itself ("${launcher}")`),
      details: { server: "docs" },
    });
    expect(existsSync(join(input.jobDir, "fh-home"))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("refuses a binary inside runsDir and rolls back the prepared Freehand home", async () => {
    const binary = installFakeFreehand();
    stubBwrap(true);
    const input = request(API_HARNESS);
    const runsDir = join(root, "runs");
    const privateBinDir = join(runsDir, "bin");
    write(join(privateBinDir, "freehand"), read(binary), 0o755);
    writeJson(join(realHome, "auth.json"), hostAuth());
    vi.stubEnv("PATH", [privateBinDir, binDir].join(":"));
    const jobHome = join(input.jobDir, "fh-home");
    await expect(adapter.buildInvocation({ ...input, mode: "readonly" })).rejects.toMatchObject({
      code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining("binary lies inside a private directory"),
    });
    expect(existsSync(input.jobDir)).toBe(true);
    expect(existsSync(jobHome)).toBe(false);
  });

  it.skipIf(process.platform !== "linux").each<[string, boolean, Partial<HarnessConfig>, ExecutionEnvelope]>([
    ["verified stock", true, {}, SANDBOX_ENVELOPE],
    ["failing self-test", false, {}, { read_scope: "unsupported", shell: "none", verified: "flags" }],
    ["stock with extra args", true, { extra_args: ["--verbose"] }, UNVERIFIED],
    ["wrapper", true, { binary: "freehand-wrapper" }, UNVERIFIED],
  ])("probes offline and only upgrades verified stock readonly (%s)", async (_label, bwrapOK, overrides, readonlyEnvelope) => {
    const binary = installFakeFreehand();
    write(join(binDir, "freehand-wrapper"), read(binary), 0o755);
    stubBwrap(bwrapOK);
    vi.stubEnv("FREEHAND_HOME", realHome);
    const auth = hostAuth(Math.floor(Date.now() / 1000) + 3600);
    writeJson(join(realHome, "auth.json"), auth);

    expect(adapter.securityGuarantees.readonly).toBe("unsandboxed");
    const staticEnvelope = { read_scope: "unsupported", shell: "none", verified: "flags" };
    expect(adapter.executionEnvelopes.readonly).toEqual(staticEnvelope);
    const health = await adapter.probe("freehand-local", { ...CHATGPT_HARNESS, ...overrides });
    expect(health).toMatchObject({
      installed: true, version: expect.stringContaining("0.1.3"), auth_status: "ready",
      security_guarantees: { readonly: readonlyEnvelope === SANDBOX_ENVELOPE ? "os_sandbox" : "unsandboxed", write: "unsandboxed" },
      execution_envelopes: { readonly: readonlyEnvelope },
    });
    expect(read(join(root, "freehand-calls"))).toBe("--version\n");
    expect(JSON.parse(read(join(realHome, "auth.json")))).toEqual(auth);
    expect(adapter.securityGuarantees.readonly).toBe("unsandboxed");
    expect(adapter.executionEnvelopes.readonly).toEqual(staticEnvelope);
  });

  it.skipIf(process.platform === "win32")("reports unknown auth for an expired ChatGPT token with a shell launcher", async () => {
    installFakeFreehand();
    vi.stubEnv("FREEHAND_HOME", realHome);
    const authPath = join(realHome, "auth.json");
    const expired = hostAuth();
    writeJson(authPath, expired);

    expect(await adapter.probe("freehand-local", CHATGPT_HARNESS)).toMatchObject({
      auth_status: "unknown", note: expect.stringContaining("Python interpreter"),
    });
    expect(read(join(root, "freehand-calls"))).toBe("--version\n");
    expect(JSON.parse(read(authPath))).toEqual(expired);
  }, 15_000);

  it.skipIf(process.platform !== "linux")("leaves readonly unsandboxed below the supported Freehand version", async () => {
    installFakeFreehand("0.1.2");
    stubBwrap(true);
    vi.stubEnv("FREEHAND_HOME", realHome);

    expect(await adapter.probe("freehand-local", request().harness)).toMatchObject({
      installed: true, version: expect.stringContaining("0.1.2"), version_supported: false,
      auth_status: "ready", security_guarantees: { readonly: "unsandboxed" },
      execution_envelopes: { readonly: adapter.executionEnvelopes.readonly },
    });
  });

  it.skipIf(process.platform === "win32").each(["provider", "auth"])(
    "reports unknown auth when config.json has an invalid %s", async (key) => {
      installFakeFreehand();
      stubBwrap(true);
      vi.stubEnv("FREEHAND_HOME", realHome);
      writeJson(join(realHome, "auth.json"), hostAuth(Math.floor(Date.now() / 1000) + 3600));
      writeJson(join(realHome, "config.json"), { provider: "openai-responses", auth: "chatgpt", [key]: "invalid-fixture" });

      expect(await adapter.probe("freehand-local", STOCK)).toMatchObject({
        installed: true, version_supported: true, auth_status: "unknown",
        note: expect.stringContaining("invalid-fixture"),
        security_guarantees: { readonly: "unsandboxed" },
      });
    },
  );

  it.each(["os_sandbox", "unsandboxed"] as const)("runner admits readonly based on the dynamic probe guarantee %s", async (guarantee) => {
    const userPath = join(root, "models.toml");
    write(userPath, stringify({
      harnesses: { "freehand-local": STOCK },
      models: { "freehand-test-model": { ...MODEL, vendor_family: "anthropic", custom: true } },
    }));
    const configManager = new ConfigManager({ userPath });
    const buildInvocation = vi.fn(async () => ({
      command: process.execPath,
      args: ["-e", 'require("node:fs").writeSync(1, JSON.stringify({type:"result",status:"done",summary:"offline fixture"}) + "\\n")'],
      outputMode: "streaming" as const, tempFiles: [], warnings: [], nativeEffort: "high",
    }));
    const probeHarness = vi.fn(async () => ({
      harness: "freehand-local", driver: "freehand" as const, enabled: true, installed: true, auth_status: "ready" as const,
      security_guarantees: { readonly: guarantee, write: "unsandboxed" as const },
      execution_envelopes: { ...adapter.executionEnvelopes, ...(guarantee === "os_sandbox" ? { readonly: SANDBOX_ENVELOPE } : {}) },
      note: "Sandbox fixture", checked_at: new Date().toISOString(),
    }));
    const runner = new OrchestratorRunner({
      configManager,
      adapterRegistry: { get: () => Object.assign(new FreehandAdapter(), { buildInvocation }), probeHarness },
      runsDir: join(root, "runs"), locksDir: join(root, "locks"), worktreesDir: join(root, "worktrees"),
      allowedCwdRoots: [root], env: { HOME: root, PATH: process.env.PATH },
      cliLimits: { home: root },
    });
    try {
      const result = runner.run({ cwd, model: "freehand-test-model", mode: "readonly", prompt: "audit", requires: { shell: "readonly" } });
      if (guarantee === "os_sandbox") {
        const job = await result;
        expect(job, JSON.stringify({ error: job.error, result: job.result })).toMatchObject({
          status: "completed", security_guarantee: "os_sandbox", result: { summary: "offline fixture" },
        });
        expect(buildInvocation).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).rejects.toMatchObject({ code: "SANDBOX_UNAVAILABLE", failure_scope: "harness", safe_to_reroute: true });
        expect(buildInvocation).not.toHaveBeenCalled();
      }
      expect(probeHarness).toHaveBeenCalledExactlyOnceWith("freehand-local", expect.objectContaining(STOCK));
    } finally {
      await runner.shutdown();
    }
  });

  it.skipIf(process.platform === "win32")("cleans up the worker home after lease expiry without putting the harness on cooldown", async () => {
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH}`);
    const observedHome = join(root, "worker-home");
    executable("freehand", `#!/bin/sh
set -eu
test -s "$FREEHAND_HOME/auth.json"
printf '%s' "$FREEHAND_HOME" > '${observedHome}'
printf '%s\n' 'token refresh failed (URLError)' >&2
exit 1
`);
    writeJson(join(realHome, "auth.json"), hostAuth(Math.floor(Date.now() / 1000) + 3600));
    const userPath = join(root, "models.toml");
    write(userPath, stringify({
      defaults: { allow_unsandboxed_write: true },
      harnesses: { "freehand-local": CHATGPT_HARNESS },
      models: { "freehand-test-model": { ...MODEL, vendor_family: "anthropic", custom: true } },
    }));
    const probeHarness = async () => ({
      harness: "freehand-local", driver: "freehand" as const, enabled: true, installed: true, auth_status: "ready" as const,
      security_guarantees: adapter.securityGuarantees, execution_envelopes: adapter.executionEnvelopes,
      checked_at: new Date().toISOString(),
    });
    const runsDir = join(root, "runs");
    const runner = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath }),
      adapterRegistry: { get: () => adapter, probeHarness },
      runsDir, locksDir: join(root, "locks"), worktreesDir: join(root, "worktrees"),
      allowedCwdRoots: [root], env: { ...env, PATH: process.env.PATH },
      cliLimits: { home: root },
    });
    try {
      const job = await runner.run({ cwd, model: "freehand-test-model", mode: "write", isolation: "shared", prompt: "Run fixture" });
      expect(job).toMatchObject({ status: "failed", error: { code: "AUTH_REQUIRED", failure_scope: "job", retryable: true } });
      expect(runner.getRuntimeDegradations()).toEqual([]);
      const jobHome = join(runsDir, job.job_id, "fh-home");
      expect(read(observedHome)).toBe(jobHome);
      expect(existsSync(jobHome)).toBe(false);
    } finally {
      await runner.shutdown();
    }
  });
});

describe("Freehand JSON event stream", () => {
  const cleanExit: FinishParseInput = {
    exitCode: 0, signal: null, stderrTail: "", stdoutTruncated: false, oversizedLinesDropped: 0,
  };

  function push(parser: FreehandStreamParser, ...events: Array<Record<string, unknown>>) {
    for (const event of events) parser.pushLine(JSON.stringify(event));
  }

  it("tracks schema 1 sessions, assistant text, reasoning, compaction and turn boundaries", () => {
    const parser = new FreehandStreamParser();
    parser.pushLine("not JSON");
    push(parser, { type: "session", schema: 1, id: "fixture-session" }, { type: "model_call" });
    expect(parser.checkpoint().provider_session_id).toBe("fixture-session");
    expect(parser.drainAssistantTurns()).toEqual([]);
    for (const event of [{ type: "reasoning", delta: "thinking" }, { type: "compaction_start" }, { type: "compaction" }]) {
      const previous = parser.progressEvents();
      push(parser, event);
      expect(parser.progressEvents(), event.type).toBeGreaterThan(previous);
    }
    push(parser, { type: "text", delta: "hello" }, { type: "text", delta: " world" }, { type: "model_call" });
    expect(parser.drainAssistantTurns()).toEqual([{ textLength: "hello world".length, hadToolCall: false }]);
    push(parser, { type: "text", delta: "!" }, {
      type: "result", status: "done", usage: { input_tokens: 31, output_tokens: 7, cached_tokens: 12, cost_usd: 0.02 },
    });
    expect(parser.finish(cleanExit)).toEqual({
      ok: true, summary: "hello world!", usage: { input_tokens: 31, output_tokens: 7, cached_input_tokens: 12, cost_usd: 0.02 },
    });
    expect(parser.drainAssistantTurns()).toEqual([{ textLength: 1, hadToolCall: false }]);
    expect(parser.drainAssistantTurns()).toEqual([]);
  });

  it("warns once about an unknown event schema and drops invalid usage fields", () => {
    const parser = new FreehandStreamParser();
    const session = { type: "session", schema: 3, id: "unknown-schema" };
    push(parser, session, session, {
      type: "result", status: "done", summary: "fixture summary",
      usage: { input_tokens: -1, output_tokens: 0, cached_tokens: -2, cost_usd: -1 },
    });
    expect(parser.finish(cleanExit)).toEqual({
      ok: true, summary: "fixture summary", usage: { output_tokens: 0 }, warnings: [expect.stringContaining("event schema 3")],
    });
  });

  it("caps warnings for distinct unknown schemas at eight", () => {
    const parser = new FreehandStreamParser();
    const firstSchemas = [2, 3, 4, 5, 6, 7, 8, 9];
    for (const schema of [...firstSchemas, 10, 11]) push(parser, { type: "session", schema });
    push(parser, { type: "result", status: "done", summary: "finished" });
    expect(parser.finish(cleanExit).warnings).toEqual(firstSchemas.map((schema) => expect.stringContaining(`event schema ${schema};`)));
  });

  it("pairs commands of the same tool name in FIFO order and classifies each failure footer", () => {
    const parser = new FreehandStreamParser();
    const tools = [
      { path: "first.txt", result: "done\n[exit 0, 0.1s]", status: "ok" },
      { path: "second.txt", result: "failed\n[exit 1, 0.2s]", status: "error" },
      { path: "third.txt", result: "[killed after 30s timeout]", status: "error" },
      { path: "fourth.txt", result: "bash: the tool call failed (fixture)", status: "error" },
      { path: "signal.txt", result: "terminated\n[exit -9, 0.1s]", status: "error" },
      { path: "blocked.txt", result: "bash: blocked by hook: fixture", status: "error" },
      { path: "output.txt", result: "bash: blocked by hook: fixture\n[exit 0, 0.1s]", status: "ok" },
    ];
    for (const tool of tools) push(parser, { type: "tool_start", name: "bash", args: { path: tool.path } });
    push(parser, { type: "tool_start", name: "read", args: { path: "separate.txt", offset: 10 } });
    push(parser, { type: "tool_end", name: "read", result: "done" });
    for (const tool of tools) push(parser, { type: "tool_end", name: "bash", result: tool.result });
    expect(parser.drainActionEvents()).toEqual([
      expect.objectContaining({ tool: "read", target: "separate.txt", variant: "offset=10", outcomeStatus: "ok" }),
      ...tools.map((tool) => expect.objectContaining({
        tool: "bash", target: tool.path, outcomeStatus: tool.status, outcomeSignature: expect.any(String),
      })),
    ]);
    expect(parser.drainActionEvents()).toEqual([]);
    push(parser, { type: "model_call" });
    expect(parser.drainAssistantTurns()).toEqual([{ textLength: 0, hadToolCall: true }]);
  });

  it("records retry, transport fallback and failed compaction as diagnostics without extending progress", () => {
    const parser = new FreehandStreamParser();
    push(parser, { type: "model_call" });
    const previous = parser.progressEvents();
    push(parser, { type: "retry", message: "retry fixture" }, { type: "transport_fallback", reason: "fallback fixture" },
      { type: "compaction_failed", error: "compaction fixture" });
    expect(parser.progressEvents()).toBe(previous);
    const result = parser.finish({ ...cleanExit, exitCode: 1 });
    expect(result).toMatchObject({ ok: false, error: { code: "NON_ZERO_EXIT" } });
    for (const diagnostic of ["retry: retry fixture", "transport_fallback: fallback fixture", "compaction_failed: compaction fixture"]) {
      expect(result.error?.message).toContain(diagnostic);
    }
  });

  it.each([
    ["stopped_usage_limit", "Usage limit reached", "QUOTA_EXCEEDED"],
    ["error", "429 too many requests", "RATE_LIMITED"],
    ["error", "Something unexpected happened", "NON_ZERO_EXIT"],
  ])("classifies result status %s with summary %s", (status, summary, code) => {
    const parser = new FreehandStreamParser();
    push(parser, { type: "result", status, summary });
    expect(parser.finish(cleanExit)).toMatchObject({ ok: false, summary, error: { code } });
  });

  it.each([
    { backend: "bwrap", line: "bwrap: creating new namespace failed", exitCode: 1 },
    { backend: "Landlock", line: "agrmcp-landlock: self-test failed", exitCode: 125 },
    { backend: "Seatbelt", line: "sandbox-exec: could not apply profile", exitCode: 1 },
    { backend: "WSL2", line: "agrmcp-wsl-sandbox: Landlock is unavailable", exitCode: 125 },
  ])("maps a $backend diagnostic at the start of a stderr line to SANDBOX_UNAVAILABLE", ({ backend, line, exitCode }) => {
    const stderrTail = `freehand: launch failed\n${line}\n`;
    expect(new FreehandStreamParser().finish({ ...cleanExit, exitCode, stderrTail })).toMatchObject({
      ok: false, error: { code: "SANDBOX_UNAVAILABLE", failure_scope: "harness", retryable: false, message: expect.stringContaining(`(${backend})`) },
    });
  });

  it("does not mistake a mid-line bwrap mention for a sandbox launch failure", () => {
    const stderrTail = "freehand: documentation mentions bwrap: use the installed launcher\n";
    expect(new FreehandStreamParser().finish({ ...cleanExit, exitCode: 1, stderrTail })).toMatchObject({
      ok: false, error: { code: "NON_ZERO_EXIT" },
    });
  });

  it.each([
    { line: "agrmcp-wsl-auth: fixture failure", code: "AUTH_REQUIRED", scope: "harness" },
    { line: "agrmcp-wsl-config: fixture failure", code: "CONFIG_INVALID", scope: "job" },
  ])("maps $line to $code instead of a sandbox error", ({ line, code, scope }) => {
    const stderrTail = `freehand: launch failed\r\n${line}\r\n`;
    expect(new FreehandStreamParser().finish({ ...cleanExit, exitCode: 125, stderrTail })).toMatchObject({
      ok: false, error: { code, failure_scope: scope, retryable: false },
    });
  });

  it.each([["Missing API key", "AUTH_REQUIRED"], ["Unsupported option --model", "CONFIG_INVALID"]])(
    "distinguishes auth and config failures on exit 2 (%s)", (stderrTail, code) => {
      expect(new FreehandStreamParser().finish({ ...cleanExit, exitCode: 2, stderrTail })).toMatchObject({ ok: false, error: { code } });
    },
  );

  it.each([
    ["Not signed in. Run freehand login.", "", "AUTH_REQUIRED"],
    ["", "freehand: error: argument --api-key-env: expected one argument", "CONFIG_INVALID"],
  ])("classifies structured exit 2 failures (%s %s)", (summary, stderrTail, code) => {
    const parser = new FreehandStreamParser();
    push(parser, { type: "result", status: "error", summary });
    expect(parser.finish({ ...cleanExit, exitCode: 2, stderrTail })).toMatchObject({ ok: false, error: { code } });
  });

  it.each(["token refresh failed (URLError)", "failed to connect to 127.0.0.1:9"])(
    "interprets %s as lease expiry only for jobs with a lease", (stderrTail) => {
      const exit = { ...cleanExit, exitCode: 1, stderrTail };
      const leased = new FreehandStreamParser([], true).finish(exit);
      expect(leased).toMatchObject({
        ok: false, error: { code: "AUTH_REQUIRED", failure_scope: "job", retryable: true, message: expect.stringContaining("lease") },
      });
      const unleased = new FreehandStreamParser([], false).finish(exit);
      expect(unleased).toMatchObject({ ok: false, error: { code: "NON_ZERO_EXIT", retryable: false } });
    },
  );

  it("returns degraded assistant text without a result and errors on an empty stream", () => {
    const parser = new FreehandStreamParser();
    push(parser, { type: "text", delta: "partial reply" });
    expect(parser.finish(cleanExit)).toMatchObject({
      ok: true, parseDegraded: true, summary: "partial reply", warnings: [expect.stringContaining("no result event")],
    });
    expect(new FreehandStreamParser().finish(cleanExit)).toMatchObject({ ok: false, error: { code: "PARSE_ERROR" } });
  });

  it("redacts and clips bulky command and result fields while retaining other event data", () => {
    const secret = "fixture-secret-for-log";
    const parser = new FreehandStreamParser([secret]);
    const body = `${secret} ${"x".repeat(900)} end-marker`;
    const start = { type: "tool_start", name: "bash", args: { command: body, cwd } };
    const end = { type: "tool_end", name: "bash", result: body };
    const clipped = expect.stringMatching(/^\[REDACTED\] x+…\[\d+ more chars\]$/);
    expect(JSON.parse(parser.sanitizeLogLine(JSON.stringify(start)))).toEqual({ ...start, args: { command: clipped, cwd } });
    expect(JSON.parse(parser.sanitizeLogLine(JSON.stringify(end)))).toEqual({ ...end, result: clipped });
    expect(parser.sanitizeLogLine("not JSON")).toBe("not JSON");
  });

  it("writes a bounded, redacted JSON stub for an oversized event with escaped characters", () => {
    const secret = "fixture-secret-for-oversized-log";
    const parser = new FreehandStreamParser([secret]);
    const line = JSON.stringify({ type: "diagnostic", message: secret + '\\"'.repeat(8192) });
    const sanitized = parser.sanitizeLogLine(line);
    expect(sanitized.length).toBeLessThanOrEqual(8192);
    expect(sanitized).not.toContain(secret);
    expect(JSON.parse(sanitized)).toEqual({
      type: "diagnostic", truncated: true,
      original_chars: line.replace(secret, "[REDACTED]").length,
      preview: expect.stringContaining("[REDACTED]"),
    });
  });
});

describe("Freehand concurrency and offline model discovery", () => {
  it("disables native subagents by invocation without emitting policy warnings", async () => {
    expect(emptyCliLimits("freehand")).toMatchObject({ native_subagents: "disabled_by_invocation", max_depth: 0 });
    const cliLimits = await discoverCliLimits("freehand", API_HARNESS, { cwd, home: root, env });
    expect(cliLimits).toMatchObject({ native_subagents: "disabled_by_invocation", warnings: [], config_files: [] });
    const concurrency = resolveHarnessConcurrency({
      harnessId: "freehand-local", harness: { max_concurrency: 2 },
      cliLimits, defaults: { max_concurrency: 4, default_harness_concurrency: 1, native_subagents: "off", native_subagent_depth: 1 },
    });
    expect(concurrency).toMatchObject({ native_subagents: "disabled_by_invocation", native_max_depth: 0, effective_cap: 2 });
    expect(concurrency.warnings ?? []).toEqual([]);
    expect(nativeSubagentsOverrideWarnings("freehand", "off")).toEqual([]);
  });

  it("caches each endpoint configuration independently", async () => {
    // All Freehand variants yield the same values. The object passed to structuredClone identifies the cached entry.
    const clone = vi.spyOn(globalThis, "structuredClone");
    const options = { cwd, home: root, env };
    const readCachedEntry = async (harness: HarnessConfig): Promise<unknown> => {
      clone.mockClear();
      await discoverCliLimits("freehand", harness, options);
      const entries = clone.mock.calls.map(([value]) => value).filter((value) =>
        value?.driver === "freehand" && value?.native_subagents === "disabled_by_invocation");
      expect(entries.length).toBeGreaterThan(0);
      return entries.at(-1);
    };
    const original = await readCachedEntry(API_HARNESS);
    expect(await readCachedEntry(API_HARNESS)).toBe(original);
    for (const change of [{ api_base: "http://localhost:1234/v1" }, { api_key_env: "ZAI_API_KEY" }, { auth_mode: "none" }] as const) {
      const harness = { ...API_HARNESS, ...change };
      const entry = await readCachedEntry(harness);
      expect(entry).not.toBe(original);
      expect(await readCachedEntry(harness)).toBe(entry);
    }
    expect(await readCachedEntry(API_HARNESS)).toBe(original);
  });

  it.each(["offline", "on_demand"] as const)("reads only matching routes and model metadata in %s mode", async (mode) => {
    const model = MODEL.cli_model;
    const route = { provider: "openai-chat", api_base: API_BASE };
    writeJson(join(realHome, "config.json"), {
      ...route, model,
      connections: {
        matching: { config: { ...route, api_base: `${API_BASE}/`, model: "configured" }, models: [model, "extra"] },
        objectModels: { config: route, models: { extra: {}, "object-model": { enabled: true } } },
        otherBase: { config: { ...route, api_base: "https://other.example.test", model: "wrong-base" } },
        otherProvider: { config: { ...route, provider: "anthropic", model: "wrong-provider" }, models: ["also-wrong"] },
      },
    });
    writeJson(join(realHome, "models.json"), { models: {
      [model]: { display_name: "Opus fixture", context_window: 128000 },
      extra: { display_name: "Extra fixture" },
      "wrong-base": { display_name: "Wrong base fixture" },
      "unlisted-slug": { display_name: "Cache only" },
    } });
    const authPath = join(realHome, "auth.json");
    write(authPath, "{ malformed auth fixture");
    const files = vi.mocked(fsPromises.open);
    files.mockClear();
    const execProbe = vi.fn(async () => { throw new Error("Freehand must never spawn a model listing"); });
    const harness = { ...API_HARNESS, provenance: "custom" as const, field_provenance: {}, default_changed: false };
    const scan = await previewDiscovery({ harnesses: { "freehand-local": harness }, models: {}, aliases: {}, revision: "fixture" },
      { mode, providers: "configured", env, homeDir: root, cwd }, { execProbe });
    expect(scan.harnesses).toMatchObject([{ driver: "freehand", harness: "freehand-local", status: "ok", diagnostics: [], truncated: false }]);
    expect(scan.harnesses[0].models).toMatchObject([
      { cli_model: model, display_name: "Opus fixture", context_window: 128000 },
      { cli_model: "configured" },
      { cli_model: "extra", display_name: "Extra fixture" },
      { cli_model: "object-model" },
    ]);
    expect(scan.candidates.map((candidate) => candidate.proposed_model?.cli_model).sort())
      .toEqual([model, "configured", "extra", "object-model"].sort());
    for (const candidate of scan.candidates) {
      expect(candidate.proposed_model).toMatchObject({ default_effort: "low" });
    }
    expect(files.mock.calls.map(([path]) => path)).toEqual([join(realHome, "config.json"), join(realHome, "models.json")]);
    expect(execProbe).not.toHaveBeenCalled();
  });

  it("ignores connections without an object config even on the default route", async () => {
    writeJson(join(realHome, "config.json"), {
      model: "active-model",
      connections: [
        { models: ["missing-config"] },
        { config: "not-an-object", models: ["invalid-config"] },
        { config: {}, models: ["valid-config"] },
      ],
    });
    const harness = { ...CHATGPT_HARNESS, provenance: "custom" as const, field_provenance: {}, default_changed: false };
    const scan = await previewDiscovery({ harnesses: { "freehand-local": harness }, models: {}, aliases: {}, revision: "fixture" },
      { mode: "offline", providers: "configured", env, homeDir: root, cwd });
    expect(scan.harnesses[0].models.map(({ cli_model }) => cli_model)).toEqual(["active-model", "valid-config"]);
  });

  it("skips connections with an unrecognized provider instead of reading them as openai-responses", async () => {
    writeJson(join(realHome, "config.json"), {
      model: "active-model",
      connections: [
        { config: { provider: "openai-respones", model: "typo-config" }, models: ["typo-provider"] },
        { config: { provider: 42 }, models: ["non-string-provider"] },
        { config: { provider: "  " }, models: ["blank-provider"] },
        { config: { provider: "openai-responses" }, models: ["default-provider"] },
      ],
    });
    const harness = { ...CHATGPT_HARNESS, provenance: "custom" as const, field_provenance: {}, default_changed: false };
    const scan = await previewDiscovery({ harnesses: { "freehand-local": harness }, models: {}, aliases: {}, revision: "fixture" },
      { mode: "offline", providers: "configured", env, homeDir: root, cwd });
    expect(scan.harnesses[0].models.map(({ cli_model }) => cli_model).sort())
      .toEqual(["active-model", "blank-provider", "default-provider", "non-string-provider"]);
  });

  it("does not attribute the active model of a config.json with an unrecognized provider", async () => {
    writeJson(join(realHome, "config.json"), { provider: "openai-respones", model: "typo-active-model" });
    const harness = { ...CHATGPT_HARNESS, provenance: "custom" as const, field_provenance: {}, default_changed: false };
    const scan = await previewDiscovery({ harnesses: { "freehand-local": harness }, models: {}, aliases: {}, revision: "fixture" },
      { mode: "offline", providers: "configured", env, homeDir: root, cwd });
    expect(scan.harnesses[0].models.map(({ cli_model }) => cli_model)).toEqual([]);
  });
});
