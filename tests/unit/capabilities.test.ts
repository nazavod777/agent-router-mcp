import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBuiltinAdapters, DRIVER_EXECUTION_ENVELOPES, AdapterRegistry } from "../../src/adapters/registry.js";
import type { BuildInvocationInput } from "../../src/adapters/types.js";
import {
  buildAccessRemediation,
  detectPromptAccessHints,
  envelopeCoveredByRequires,
  envelopeSatisfiesRequirements,
  MAX_EXTERNAL_READ_PATHS,
  normalizeRequirements,
  resolveExecutionEnvelope,
} from "../../src/planner/capabilities.js";
import { DRIVER_KINDS, DRIVER_METADATA, type DriverKind } from "../../src/drivers.js";
import type { ExecutionEnvelope, HarnessHealth, RunMode } from "../../src/types.js";
import { DSH_DEFAULT_DUMP } from "./helpers/stub-clis.js";

let root: string;
let cwd: string;
let external: string;
let home: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "orch-capabilities-")));
  cwd = join(root, "cwd");
  external = join(root, "external");
  home = join(root, "home");
  for (const dir of [cwd, join(cwd, "sub"), external, join(external, "logs"), home, join(home, "docs")]) mkdirSync(dir, { recursive: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const EXPECTED_ENVELOPES: Record<DriverKind, Record<RunMode, ExecutionEnvelope>> = {
  claude: {
    readonly: { read_scope: "cwd_only", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
  },
  antigravity: {
    readonly: { read_scope: "cwd_only", shell: "none", verified: "flags" },
    write: { read_scope: "host_readable", shell: "unsandboxed", host_secrets_readable: true, verified: "unverified" },
  },
  codex: {
    readonly: { read_scope: "host_readable", shell: "readonly_sandboxed", host_secrets_readable: true, verified: "flags" },
    write: { read_scope: "host_readable", shell: "workspace_sandboxed", host_secrets_readable: true, verified: "flags" },
  },
  dsh: {
    readonly: { read_scope: "host_readable", shell: "readonly_sandboxed", host_secrets_readable: true, verified: "flags" },
    write: { read_scope: "host_readable", shell: "workspace_sandboxed", host_secrets_readable: true, verified: "flags" },
  },
  pi: {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  opencode: {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  copilot: {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  kiro: {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  kimi: {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  vibe: {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  gemini: {
    readonly: { read_scope: "unknown", shell: "none", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  qwen: {
    readonly: { read_scope: "unknown", shell: "none", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  cursor: {
    readonly: { read_scope: "unknown", shell: "none", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  grok: {
    readonly: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  muse: {
    readonly: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  droid: {
    readonly: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
  freehand: {
    readonly: { read_scope: "unsupported", shell: "none", verified: "flags" },
    write: { read_scope: "host_readable", shell: "unsandboxed", host_secrets_readable: true, verified: "flags" },
  },
  fx: {
    readonly: { read_scope: "unsupported", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  },
};

describe("adapter execution envelopes", () => {
  const adapters = createBuiltinAdapters();

  it("covers all 18 built-in adapters and matches the declared truth table", () => {
    expect(adapters).toHaveLength(18);
    expect(adapters.map((adapter) => adapter.driver).sort()).toEqual([...DRIVER_KINDS].sort());
    for (const adapter of adapters) expect(adapter.executionEnvelopes, adapter.driver).toEqual(EXPECTED_ENVELOPES[adapter.driver]);
  });

  it("exports DRIVER_EXECUTION_ENVELOPES for every driver, as independent copies", () => {
    for (const adapter of adapters) {
      expect(DRIVER_EXECUTION_ENVELOPES[adapter.driver], adapter.driver).toEqual(adapter.executionEnvelopes);
      expect(DRIVER_EXECUTION_ENVELOPES[adapter.driver].readonly).not.toBe(adapter.executionEnvelopes.readonly);
    }
  });

  it("never claims host secrets are readable for a cwd-only or unknown envelope", () => {
    for (const adapter of adapters) {
      for (const mode of ["readonly", "write"] as const) {
        const envelope = adapter.executionEnvelopes[mode];
        if (envelope.host_secrets_readable) expect(envelope.read_scope, `${adapter.driver}/${mode}`).toBe("host_readable");
      }
    }
  });

  it("attaches execution_envelopes to the health entry of a built-in and of an injected adapter", async () => {
    const registry = new AdapterRegistry();
    const binary = join(root, "claude-stub");
    writeFileSync(binary, "#!/bin/sh\nexit 1\n");
    chmodSync(binary, 0o755);
    const harness = { driver: "claude" as const, display_name: "claude", binary, enabled: true };
    // A binary given by path is a wrapper, not the stock CLI: both readonly and write envelopes fail closed.
    const wrapped = () => ({
      readonly: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
      write: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
    });
    const health = await registry.probeHarness("claude", harness, { refresh: true, timeoutMs: 2000 });
    expect(health.execution_envelopes).toEqual(wrapped());

    const missing = await registry.probeHarness("codex", { ...harness, driver: "codex", binary: join(root, "no-such-codex") }, { refresh: true });
    expect(missing.installed).toBe(false);
    expect(missing.execution_envelopes).toEqual(wrapped());

    const legacy = {
      driver: "dsh" as const,
      securityGuarantees: { readonly: "os_sandbox", write: "os_sandbox" } as const,
      mapEffort: (effort: string) => effort,
      probe: async (harnessId: string, config: { enabled: boolean }) => ({
        harness: harnessId, driver: "dsh" as const, enabled: config.enabled, installed: true, auth_status: "ready" as const,
        security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" } as const, checked_at: new Date(0).toISOString(),
      }) satisfies HarnessHealth,
      buildInvocation: async () => { throw new Error("unused"); },
      createStreamParser: () => { throw new Error("unused"); },
    };
    const injected = new AdapterRegistry({ adapters: [legacy as never] });
    const stock = { ...harness, driver: "dsh" as const, binary: "dsh" };
    const dsh = await injected.probeHarness("dsh", stock);
    expect(dsh.execution_envelopes).toEqual(EXPECTED_ENVELOPES.dsh);
    dsh.execution_envelopes!.readonly.read_scope = "cwd_only";
    expect((await injected.probeHarness("dsh", stock)).execution_envelopes).toEqual(EXPECTED_ENVELOPES.dsh);
    // The same cached probe is published per configured harness: a wrapper path or `custom` never inherits the stock claim.
    for (const wrapper of [{ ...stock, binary: "/opt/x/dsh" }, { ...stock, custom: true }]) {
      expect((await injected.probeHarness("dsh", wrapper)).execution_envelopes).toEqual(wrapped());
    }
  });

  describe("consistency between built readonly args and declared envelopes", () => {
    let jobDir: string;
    beforeAll(() => {
      jobDir = join(root, "jobs");
      mkdirSync(jobDir);
    });

    async function buildReadonly(driver: DriverKind): Promise<string[]> {
      const binary = join(jobDir, DRIVER_METADATA[driver].defaultBinary);
      if (!existsSync(binary)) {
        // DSH is asked for its bundle layers when its installation cannot be found from the binary (as with this stub).
        writeFileSync(binary, driver === "dsh"
          ? `#!${process.execPath}\nif (process.argv.includes("--dump-default-config")) require("node:fs").writeSync(1, ${JSON.stringify(DSH_DEFAULT_DUMP)});\n`
          : "#!/usr/bin/env node\n");
        chmodSync(binary, 0o755);
      }
      const input: BuildInvocationInput = {
        harnessId: driver,
        harness: { driver, display_name: driver, binary, enabled: true },
        modelId: "test",
        model: {
          display_name: "Test", harness: driver, cli_model: "demo", tier: "standard", efforts: ["medium", "high"], default_effort: "medium",
          cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [], weaknesses: [], best_for: [], avoid_for: [],
          checked_at: "2026-11-25", enabled: true,
        } as BuildInvocationInput["model"],
        effort: "high", mode: "readonly", prompt: "hello", cwd: jobDir, jobDir, inheritMcp: false, isGitRepo: false,
      };
      const invocation = await createBuiltinAdapters().find((adapter) => adapter.driver === driver)!.buildInvocation(input);
      return invocation.args;
    }

    const value = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];
    const BROAD_GRANTS = ["--yolo", "--allow-all", "--allow-all-tools", "--allow-all-paths", "--trust-all-tools", "--auto-approve", "--always-approve",
      "--dangerously-skip-permissions", "--add-dir"];

    it("cwd_only drivers pin file access to the working directory with an enforcing flag", async () => {
      const claude = await buildReadonly("claude");
      expect(claude).toContain("--restricted");
      expect(value(claude, "--tools")).toBe("Read,Glob,Grep");
      expect(claude).not.toContain("--add-dir");
      const antigravity = await buildReadonly("antigravity");
      expect(JSON.parse(value(antigravity, "--settings")!)).toEqual({ allowNonWorkspaceAccess: false });
      for (const driver of DRIVER_KINDS.filter((kind) => EXPECTED_ENVELOPES[kind].readonly.read_scope === "cwd_only")) {
        expect(["claude", "antigravity"], driver).toContain(driver);
      }
    });

    it("readonly_sandboxed drivers run under an OS read-only sandbox and are not cwd-confined", async () => {
      const codex = await buildReadonly("codex");
      expect(codex[codex.indexOf("-s") + 1]).toBe("read-only");
      const dsh = await buildReadonly("dsh");
      expect(value(dsh, "--permission-mode")).toBe("read-only");
      for (const args of [codex, dsh]) expect(args).not.toContain("--restricted");
      for (const driver of DRIVER_KINDS.filter((kind) => EXPECTED_ENVELOPES[kind].readonly.shell === "readonly_sandboxed")) {
        expect(["codex", "dsh"], driver).toContain(driver);
      }
    });

    it("flag-verified shell-less drivers grant no shell and no broad approvals", async () => {
      const shellLess = DRIVER_KINDS.filter((kind) => {
        const envelope = EXPECTED_ENVELOPES[kind].readonly;
        return envelope.shell === "none" && envelope.verified === "flags" && envelope.read_scope !== "unsupported";
      });
      expect(shellLess.sort()).toEqual(["antigravity", "claude", "copilot", "kimi", "kiro", "opencode", "pi", "vibe"]);
      const args = Object.fromEntries(await Promise.all(shellLess.map(async (driver) => [driver, await buildReadonly(driver)])));
      for (const [driver, built] of Object.entries<string[]>(args)) {
        for (const grant of BROAD_GRANTS) expect(built, `${driver} ${grant}`).not.toContain(grant);
      }
      expect(value(args.claude, "--tools")).toBe("Read,Glob,Grep");
      expect(value(args.pi, "--tools")).toBe("read,grep,find,ls");
      expect(args.antigravity).toEqual(expect.arrayContaining(["--mode", "plan"]));
      expect(args.kiro).toContain("--trust-tools=fs_read");
      expect(args.vibe).toEqual(expect.arrayContaining(["--enabled-tools", "read_file,grep,list_dir"]));
      expect(args.copilot).toEqual(expect.arrayContaining(["--deny-tool", "shell"]));
      expect(args.opencode).toEqual(expect.arrayContaining(["--agent", "orch-readonly"]));
    });

    it("reserves the unsupported static readonly scope for fx and Freehand before probing", () => {
      expect(DRIVER_KINDS.filter((kind) => EXPECTED_ENVELOPES[kind].readonly.read_scope === "unsupported").sort())
        .toEqual(["freehand", "fx"]);
    });

    it("fx declares an unsupported readonly scope and refuses to build a readonly run", async () => {
      expect(EXPECTED_ENVELOPES.fx.readonly.read_scope).toBe("unsupported");
      await expect(buildReadonly("fx")).rejects.toMatchObject({ code: "SANDBOX_POLICY_VIOLATION" });
    });

    it("drivers with unverified or unknown envelopes never claim cwd_only", () => {
      for (const driver of DRIVER_KINDS) {
        const envelope = EXPECTED_ENVELOPES[driver].readonly;
        if (envelope.verified === "unverified") expect(envelope.read_scope, driver).not.toBe("cwd_only");
      }
    });
  });
});

describe("resolveExecutionEnvelope", () => {
  it("returns the static envelope, or undefined for an unknown driver", () => {
    expect(resolveExecutionEnvelope("claude", "readonly")).toEqual(EXPECTED_ENVELOPES.claude.readonly);
    expect(resolveExecutionEnvelope("codex", "write")).toEqual(EXPECTED_ENVELOPES.codex.write);
    expect(resolveExecutionEnvelope("nope" as DriverKind, "readonly")).toBeUndefined();
  });

  it("prefers the probed health envelope", () => {
    const health = { execution_envelopes: { readonly: { read_scope: "host_readable", shell: "none", verified: "flags" }, write: EXPECTED_ENVELOPES.claude.write } } as HarnessHealth;
    expect(resolveExecutionEnvelope("claude", "readonly", { health })).toEqual({ read_scope: "host_readable", shell: "none", verified: "flags" });
  });

  it("downgrades a readonly wrapper (custom flag or non-stock binary) to unknown/unverified, never touching the stock binary", () => {
    const wrapped = resolveExecutionEnvelope("claude", "readonly", { harness: { binary: "/opt/wrappers/claude-wrapper", custom: true } });
    expect(wrapped).toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
    expect(envelopeSatisfiesRequirements(wrapped!, { read_scope: "cwd_only" }).ok).toBe(false);
    const wrappedCodex = resolveExecutionEnvelope("codex", "readonly", { harness: { binary: "my-codex", custom: true } });
    expect(wrappedCodex).toMatchObject({ read_scope: "unknown", shell: "unknown", verified: "unverified" });

    // The repository's stock check: `custom`, a path, or a renamed binary all mean a wrapper; only the bare stock name is stock.
    for (const harness of [
      { binary: "/usr/local/bin/claude", custom: true }, { binary: "C:\\Tools\\claude.exe", custom: true }, { binary: "claude", custom: true },
      { binary: "/custom/bin/claude" }, { binary: "/tmp/mock/claude-mock" }, { binary: "/tmp/mock/claude-mock", custom: false },
    ]) {
      expect(resolveExecutionEnvelope("claude", "readonly", { harness }), JSON.stringify(harness)).toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
    }
    for (const harness of [{ binary: "claude" }, { binary: "claude", custom: false }]) {
      expect(resolveExecutionEnvelope("claude", "readonly", { harness }), JSON.stringify(harness)).toEqual(EXPECTED_ENVELOPES.claude.readonly);
    }
    expect(resolveExecutionEnvelope("claude", "write", { harness: { binary: "wrapper", custom: true } })).toEqual(EXPECTED_ENVELOPES.claude.write);
  });

  it("returns a copy that cannot mutate the static table", () => {
    const envelope = resolveExecutionEnvelope("claude", "readonly")!;
    envelope.read_scope = "host_readable";
    expect(DRIVER_EXECUTION_ENVELOPES.claude.readonly.read_scope).toBe("cwd_only");
  });
});

describe("envelopeSatisfiesRequirements", () => {
  const claudeRo = EXPECTED_ENVELOPES.claude.readonly;
  const codexRo = EXPECTED_ENVELOPES.codex.readonly;
  const unknown: ExecutionEnvelope = { read_scope: "unknown", shell: "unknown", verified: "unverified" };
  const unsupported: ExecutionEnvelope = { read_scope: "unsupported", shell: "none", verified: "flags" };

  it("accepts a missing or empty requirement", () => {
    expect(envelopeSatisfiesRequirements(unknown, undefined)).toEqual({ ok: true, missing: [] });
    expect(envelopeSatisfiesRequirements(unknown, {})).toEqual({ ok: true, missing: [] });
    expect(envelopeSatisfiesRequirements(unknown, { external_read_paths: [] })).toEqual({ ok: true, missing: [] });
  });

  it("requires host_readable for host reads and external paths; cwd_only, unknown and unsupported all fail", () => {
    for (const req of [{ read_scope: "host_readable" as const }, { external_read_paths: ["/var/log"] }]) {
      expect(envelopeSatisfiesRequirements(codexRo, req)).toEqual({ ok: true, missing: [] });
      for (const envelope of [claudeRo, unknown, unsupported]) {
        expect(envelopeSatisfiesRequirements(envelope, req)).toEqual({ ok: false, missing: ["read_scope: host_readable"] });
      }
    }
    expect(envelopeSatisfiesRequirements(claudeRo, { read_scope: "host_readable", external_read_paths: ["/x"] }).missing).toEqual(["read_scope: host_readable"]);
  });

  it("requires exactly cwd_only for a cwd_only requirement (fail closed on unknown, unsupported, host_readable)", () => {
    expect(envelopeSatisfiesRequirements(claudeRo, { read_scope: "cwd_only" })).toEqual({ ok: true, missing: [] });
    for (const envelope of [unknown, unsupported, codexRo]) {
      expect(envelopeSatisfiesRequirements(envelope, { read_scope: "cwd_only" })).toEqual({ ok: false, missing: ["read_scope: cwd_only"] });
    }
  });

  it("requires a readonly sandboxed shell for shell: readonly", () => {
    expect(envelopeSatisfiesRequirements(codexRo, { shell: "readonly" })).toEqual({ ok: true, missing: [] });
    for (const shell of ["none", "unknown", "unsandboxed", "workspace_sandboxed"] as const) {
      expect(envelopeSatisfiesRequirements({ ...unknown, shell }, { shell: "readonly" })).toEqual({ ok: false, missing: ["shell: readonly"] });
    }
    expect(envelopeSatisfiesRequirements(claudeRo, { shell: "none" }).ok).toBe(true);
  });

  it("reports every missing capability at once", () => {
    expect(envelopeSatisfiesRequirements(claudeRo, { read_scope: "host_readable", shell: "readonly" }))
      .toEqual({ ok: false, missing: ["read_scope: host_readable", "shell: readonly"] });
  });
});

describe("normalizeRequirements", () => {
  const base = { env: {} as NodeJS.ProcessEnv, homeDir: "" };
  const opts = () => ({ ...base, homeDir: home });

  const rejects = (paths: unknown[], code = "INVALID_INPUT", extra: Record<string, unknown> = {}) =>
    expect(() => normalizeRequirements({ external_read_paths: paths as string[] }, cwd, { ...opts(), ...extra }))
      .toThrowError(expect.objectContaining({ code, retryable: false }));

  it("returns nothing for no requirements and keeps shell-only requirements", () => {
    expect(normalizeRequirements(undefined, cwd, opts())).toEqual({ warnings: [], notes: [] });
    expect(normalizeRequirements({ shell: "readonly" }, cwd, opts())).toEqual({
      requires: { shell: "readonly" }, effectiveShell: "readonly", warnings: [], notes: [],
    });
    expect(normalizeRequirements({ shell: "none" }, cwd, opts()).effectiveShell).toBe("none");
  });

  it("normalizes POSIX absolute paths, collapsing dots and trailing separators", () => {
    const result = normalizeRequirements({ external_read_paths: [`${external}//logs/../logs/`] }, cwd, opts());
    expect(result.requires).toEqual({ external_read_paths: [join(external, "logs")] });
    expect(result.effectiveReadScope).toBe("host_readable");
    expect(result.warnings).toEqual([]);
  });

  it("deduplicates repeated paths", () => {
    const result = normalizeRequirements({ external_read_paths: [external, `${external}/`, `${external}/./`] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([external]);
  });

  it("accepts exactly 16 paths and rejects 17", () => {
    const sixteen = Array.from({ length: MAX_EXTERNAL_READ_PATHS }, (_, index) => join(external, `p${index}`));
    expect(normalizeRequirements({ external_read_paths: sixteen }, cwd, opts()).requires?.external_read_paths).toHaveLength(16);
    rejects([...sixteen, join(external, "p16")]);
  });

  it("expands ~, ~/ and ~\\ with the home directory", () => {
    const result = normalizeRequirements({ external_read_paths: ["~/docs", "~\\docs\\", "~"] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([join(home, "docs"), home]);
    expect(result.warnings.some((warning) => /sensitive/.test(warning))).toBe(true);
  });

  it("uses USERPROFILE as the home directory on win32", () => {
    const result = normalizeRequirements({ external_read_paths: ["~\\Documents"] }, "C:\\work", {
      platform: "win32", env: { USERPROFILE: "C:\\Users\\Dev" }, allowedRoots: [],
    });
    expect(result.requires?.external_read_paths).toEqual(["C:\\Users\\Dev\\Documents"]);
  });

  it("supports Windows drive and UNC paths", () => {
    const win = { platform: "win32" as const, env: {}, homeDir: "C:\\Users\\Dev", allowedRoots: [] };
    const result = normalizeRequirements({ external_read_paths: ["D:/data/logs/", "\\\\server\\share\\dir\\..\\x", "//nas/media/photos"] }, "C:\\work", win);
    expect(result.requires?.external_read_paths).toEqual(["D:\\data\\logs", "\\\\server\\share\\x", "\\\\nas\\media\\photos"]);
    // Windows paths cannot be resolved on this POSIX host: each keeps its normalized form with a non-fatal warning.
    if (process.platform !== "win32") expect(result.warnings).toHaveLength(3);
  });

  it("accepts a Windows drive path on a POSIX platform setting without mixing path syntaxes", () => {
    const result = normalizeRequirements({ external_read_paths: ["C:\\Users\\a\\x.log"] }, cwd, { ...opts(), allowedRoots: [] });
    expect(result.requires?.external_read_paths).toEqual(["C:\\Users\\a\\x.log"]);
  });

  it.each([
    ["~user home reference", "~root/.ssh"],
    ["$VAR", "$HOME/logs"],
    ["${VAR}", "/data/${TARGET}/logs"],
    ["%VAR%", "%USERPROFILE%\\Documents"],
    ["file URI", "file:///etc/passwd"],
    ["http URI", "http://example.com/x"],
    ["NUL character", "/var/log/a\0b"],
    ["relative path", "logs/app.log"],
    ["dot-relative path", "./logs"],
    ["parent-relative path", "../secret"],
    ["empty string", ""],
    ["blank string", "   "],
    ["drive-relative path", "C:logs"],
  ])("rejects %s", (_name, value) => rejects([value]));

  it("rejects non-string entries and malformed requires objects", () => {
    rejects([42]);
    rejects([null]);
    expect(() => normalizeRequirements({ read_scope: "everything" } as never, cwd, opts())).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() => normalizeRequirements({ shell: "full" } as never, cwd, opts())).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() => normalizeRequirements({ external_read_paths: "/etc" } as never, cwd, opts())).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() => normalizeRequirements([] as never, cwd, opts())).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("does not echo a rejected value, so secrets in a bad path never reach the message", () => {
    try {
      normalizeRequirements({ external_read_paths: ["$SECRET_TOKEN_abc123"] }, cwd, opts());
      expect.unreachable();
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain("abc123");
    }
  });

  it("resolves symbolic links before comparing and canonicalizes the result", () => {
    const link = join(root, "link-to-external");
    symlinkSync(external, link);
    const result = normalizeRequirements({ external_read_paths: [join(link, "logs")] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([join(external, "logs")]);
    expect(result.warnings).toEqual([]);
  });

  it("resolves a symlinked parent of a path that does not exist yet", () => {
    const link = join(root, "link-to-external-2");
    symlinkSync(external, link);
    const result = normalizeRequirements({ external_read_paths: [join(link, "new", "file.log")] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([join(external, "new", "file.log")]);
    expect(result.warnings).toHaveLength(1);
  });

  it("rejects a symbolic link loop", () => {
    const loopA = join(root, "loop-a");
    const loopB = join(root, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    rejects([loopA]);
  });

  it("drops paths inside the working directory (through symlinks too) and records a note", () => {
    const link = join(root, "link-into-cwd");
    symlinkSync(join(cwd, "sub"), link);
    const result = normalizeRequirements({ external_read_paths: [join(cwd, "sub"), cwd, link, external] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([external]);
    expect(result.notes).toHaveLength(3);
    expect(result.notes[0]).toMatch(/inside the working directory/);
  });

  it("treats a sibling directory that merely shares the cwd prefix as outside", () => {
    const sibling = `${cwd}-other`;
    mkdirSync(sibling, { recursive: true });
    expect(normalizeRequirements({ external_read_paths: [sibling] }, cwd, opts()).requires?.external_read_paths).toEqual([sibling]);
  });

  it("compares case-insensitively on win32", () => {
    const win = { platform: "win32" as const, env: {}, homeDir: "C:\\Users\\Dev", allowedRoots: [] };
    const result = normalizeRequirements({ external_read_paths: ["c:\\WORK\\Proj\\sub\\file.txt", "C:/work/proj", "D:\\other", "d:\\OTHER"] }, "C:\\Work\\Proj", win);
    expect(result.requires?.external_read_paths).toEqual(["D:\\other"]);
    expect(result.notes).toHaveLength(2);
  });

  it("warns, without failing, for a path that does not exist and keeps its normalized form", () => {
    const missing = join(external, "does", "not", "exist");
    const result = normalizeRequirements({ external_read_paths: [missing] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([missing]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/does not exist/);
  });

  describe("allowed roots", () => {
    it("accepts paths inside a root and rejects everything else with SANDBOX_POLICY_VIOLATION", () => {
      const allowedRoots = [external];
      expect(normalizeRequirements({ external_read_paths: [join(external, "logs")] }, cwd, { ...opts(), allowedRoots }).requires?.external_read_paths)
        .toEqual([join(external, "logs")]);
      rejects([home], "SANDBOX_POLICY_VIOLATION", { allowedRoots });
      rejects([join(external, "..", "home")], "SANDBOX_POLICY_VIOLATION", { allowedRoots });
      rejects([`${external}-sibling`], "SANDBOX_POLICY_VIOLATION", { allowedRoots });
      rejects([join(external, "logs"), "/"], "SANDBOX_POLICY_VIOLATION", { allowedRoots });
    });

    it("cannot be escaped through a symlink inside a root", () => {
      const escape = join(external, "escape-link");
      symlinkSync(home, escape);
      rejects([join(escape, "docs")], "SANDBOX_POLICY_VIOLATION", { allowedRoots: [external] });
    });

    it("canonicalizes the roots themselves", () => {
      const rootLink = join(root, "root-link");
      symlinkSync(external, rootLink);
      expect(normalizeRequirements({ external_read_paths: [join(external, "logs")] }, cwd, { ...opts(), allowedRoots: [rootLink] }).requires?.external_read_paths)
        .toEqual([join(external, "logs")]);
    });

    it("defaults to ORCH_ALLOWED_ROOTS of the given environment", () => {
      const env = { ORCH_ALLOWED_ROOTS: external };
      expect(() => normalizeRequirements({ external_read_paths: [home] }, cwd, { env, homeDir: home }))
        .toThrowError(expect.objectContaining({ code: "SANDBOX_POLICY_VIOLATION" }));
      expect(normalizeRequirements({ external_read_paths: [external] }, cwd, { env, homeDir: home }).requires?.external_read_paths).toEqual([external]);
    });

    it("does not leak the configured roots into the error", () => {
      try {
        normalizeRequirements({ external_read_paths: [home] }, cwd, { ...opts(), allowedRoots: [external] });
        expect.unreachable();
      } catch (error) {
        expect(JSON.stringify(error)).not.toContain(external);
      }
    });

    it("never rejects a path that was dropped for being inside the cwd", () => {
      const result = normalizeRequirements({ external_read_paths: [join(cwd, "sub")] }, cwd, { ...opts(), allowedRoots: [external] });
      expect(result.requires).toBeUndefined();
    });
  });

  describe("sensitive paths", () => {
    const sensitive = (path: string, extra: Record<string, unknown> = {}) =>
      normalizeRequirements({ external_read_paths: [path] }, cwd, { ...opts(), allowedRoots: [], ...extra }).warnings.filter((warning) => /sensitive/.test(warning));

    it.each(["~/.ssh", "~/.ssh/id_ed25519", "~/.aws/credentials", "~/.gnupg", "~/.claude/projects", "~/.codex", "~/.config/gh/hosts.yml",
      "~/.kube/config", "~/.docker", "~/.netrc", "~", "/etc/shadow", "/etc/gshadow", "/etc", "/"])("warns for %s", (path) => {
      const warnings = sensitive(path);
      expect(warnings, path).toHaveLength(1);
    });

    it("warns when the path encloses a sensitive location (the home directory's parent)", () => {
      expect(sensitive(root)).toHaveLength(1);
    });

    it("does not warn for ordinary paths, including ones under the home directory", () => {
      expect(sensitive(external)).toEqual([]);
      expect(sensitive("~/docs")).toEqual([]);
      expect(sensitive("/var/log")).toEqual([]);
      expect(sensitive("~/.config/other")).toEqual([]);
    });

    it("warns for the configured CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
      const claudeDir = join(external, "claude-config");
      const codexDir = join(external, "codex-home");
      const env = { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir };
      expect(sensitive(join(claudeDir, "projects"), { env })).toHaveLength(1);
      expect(sensitive(codexDir, { env })).toHaveLength(1);
      expect(sensitive(join(external, "logs"), { env })).toEqual([]);
    });

    it("names the sensitive location but never the caller's path or the home directory", () => {
      const [warning] = sensitive("~/.ssh/id_rsa");
      expect(warning).toContain("~/.ssh");
      expect(warning).not.toContain(home);
      expect(warning).not.toContain("id_rsa");
    });

    it("flags a Windows drive root and the Windows home directory", () => {
      const win = { platform: "win32" as const, env: {}, homeDir: "C:\\Users\\Dev", allowedRoots: [] };
      const run = (path: string) => normalizeRequirements({ external_read_paths: [path] }, "D:\\work", win).warnings.filter((warning) => /sensitive/.test(warning));
      expect(run("C:\\")).toHaveLength(1);
      expect(run("C:\\Users\\Dev")).toHaveLength(1);
      expect(run("C:\\Users\\Dev\\.ssh")).toHaveLength(1);
      expect(run("C:\\Users\\Dev\\Documents")).toEqual([]);
    });
  });

  describe("effective scope", () => {
    it("derives host_readable from an explicit scope or from any remaining external path", () => {
      expect(normalizeRequirements({ read_scope: "host_readable" }, cwd, opts()).effectiveReadScope).toBe("host_readable");
      expect(normalizeRequirements({ external_read_paths: [external] }, cwd, opts()).effectiveReadScope).toBe("host_readable");
    });

    it("keeps cwd_only when requested and nothing outside remains", () => {
      expect(normalizeRequirements({ read_scope: "cwd_only" }, cwd, opts())).toMatchObject({ effectiveReadScope: "cwd_only", requires: { read_scope: "cwd_only" } });
      expect(normalizeRequirements({ read_scope: "cwd_only", external_read_paths: [join(cwd, "sub")] }, cwd, opts()).effectiveReadScope).toBe("cwd_only");
    });

    it("is undefined when no scope is requested and every path was dropped", () => {
      const result = normalizeRequirements({ external_read_paths: [join(cwd, "sub")] }, cwd, opts());
      expect(result.effectiveReadScope).toBeUndefined();
      expect(result.requires).toBeUndefined();
    });

    it("lets external paths win over a conflicting cwd_only and says so", () => {
      const result = normalizeRequirements({ read_scope: "cwd_only", external_read_paths: [external] }, cwd, opts());
      expect(result.effectiveReadScope).toBe("host_readable");
      expect(result.requires?.read_scope).toBe("host_readable");
      expect(result.warnings.some((warning) => /conflicts/.test(warning))).toBe(true);
    });

    it("keeps a host_readable scope after all paths were dropped", () => {
      const result = normalizeRequirements({ read_scope: "host_readable", external_read_paths: [cwd] }, cwd, opts());
      expect(result.requires).toEqual({ read_scope: "host_readable" });
      expect(result.effectiveReadScope).toBe("host_readable");
    });
  });

  it("localizes warnings", () => {
    const missing = join(external, "nope");
    expect(normalizeRequirements({ external_read_paths: [missing] }, cwd, { ...opts(), locale: "ru" }).warnings[0]).toMatch(/не существует/);
    expect(normalizeRequirements({ external_read_paths: [missing] }, cwd, { ...opts(), locale: "en" }).warnings[0]).toMatch(/does not exist/);
  });
});

describe("detectPromptAccessHints", () => {
  const projectCwd = "/work/project";
  const claudeRo = EXPECTED_ENVELOPES.claude.readonly;
  const hints = (texts: string[], envelope = claudeRo, extra: Record<string, unknown> = {}) =>
    detectPromptAccessHints(texts, projectCwd, envelope, { driver: "claude", homeDir: "/home/dev", ...extra });

  it.each([
    ["/var/log/Xorg.0.log.old", "Read /var/log/Xorg.0.log.old and summarize."],
    ["~/.config/systemd/user", "Check the units in ~/.config/systemd/user for errors"],
    ["/tmp/brief.md", "The brief is at /tmp/brief.md."],
    ["/etc/fstab", "see (/etc/fstab)"],
    ["/home/other/notes.txt", 'open "/home/other/notes.txt"'],
    ["/Users/me/Library/log.txt", "look in /Users/me/Library/log.txt"],
    ["/proc/cpuinfo", "cat-free: read `/proc/cpuinfo`"],
    ["/opt/app/config.yml", "path=/opt/app/config.yml"],
    ["/run/user/1000/x.sock", "socket /run/user/1000/x.sock, then"],
  ])("flags the outside path %s on a cwd-only harness", (path, prompt) => {
    const [warning, ...rest] = hints([prompt]);
    expect(rest).toEqual([]);
    expect(warning).toContain(path);
    expect(warning).toContain('requires: { read_scope: "host_readable" }');
    expect(warning).toContain("inputs");
    expect(warning).toContain("claude");
  });

  it("flags a diagnostic shell command in backticks on a shell-less harness", () => {
    const [warning, ...rest] = hints(["Run `journalctl --list-boots` and report."]);
    expect(rest).toEqual([]);
    expect(warning).toContain("journalctl");
    expect(warning).toContain('requires: { shell: "readonly" }');
  });

  it("reports paths and shell commands as two separate warnings and scans every text", () => {
    const result = hints(["task text", "ctx: /var/log/syslog", "then dmesg | tail"]);
    expect(result).toHaveLength(2);
    expect(result[0]).toContain("/var/log/syslog");
    expect(result[1]).toContain("dmesg");
  });

  it("caps and deduplicates samples at three", () => {
    const text = "/tmp/a /tmp/b /tmp/c /tmp/d /tmp/e /tmp/a";
    const [warning] = hints([text]);
    expect(warning).toContain("/tmp/a");
    expect(warning).toContain("/tmp/c");
    expect(warning).not.toContain("/tmp/d");
    expect(warning.match(/\/tmp\/a/g)).toHaveLength(1);
  });

  it("redacts secrets and bounds the sample length", () => {
    const secret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef";
    const [warning] = hints([`/tmp/${secret} and /var/${"y".repeat(500)}`]);
    expect(warning).not.toContain(secret);
    expect(warning).not.toContain("y".repeat(100));
  });

  it("names harnesses that could do the job", () => {
    const [warning] = hints(["/tmp/brief.md"], claudeRo, { harness: "claude-main", capableHarnesses: ["codex", "dsh"] });
    expect(warning).toContain("claude-main");
    expect(warning).toContain("codex, dsh");
  });

  it("localizes to Russian", () => {
    const [warning] = hints(["/tmp/brief.md"], claudeRo, { locale: "ru" });
    expect(warning).toMatch(/Промпт ссылается/);
    expect(warning).toContain('requires: { read_scope: "host_readable" }');
    const [shell] = hints(["`systemctl status nginx`"], claudeRo, { locale: "ru" });
    expect(shell).toMatch(/shell/);
    expect(shell).toContain('requires: { shell: "readonly" }');
  });

  it("flags Windows drive paths outside the cwd but not inside it", () => {
    const win = (text: string) => detectPromptAccessHints([text], "C:\\work", claudeRo, { driver: "claude", platform: "win32", homeDir: "C:\\Users\\Dev" });
    expect(win("Read C:\\Users\\x\\a.log")).toHaveLength(1);
    expect(win("Read D:/data/a.log")).toHaveLength(1);
    expect(win("Read C:\\work\\src\\a.ts")).toEqual([]);
    expect(win("Read c:\\WORK\\src\\a.ts")).toEqual([]);
  });

  describe("does not fire", () => {
    it("on URLs, even ones that contain host-looking paths", () => {
      expect(hints(["See https://example.com/var/log and http://localhost:3000/etc/hosts, ftp://h/tmp/x"])).toEqual([]);
      expect(hints(["file:///etc/passwd is a URI"])).toEqual([]);
    });

    it("on paths inside the working directory", () => {
      expect(hints([`Read ${projectCwd}/src/a.ts and ${projectCwd}/var/log/x`])).toEqual([]);
      expect(detectPromptAccessHints(["~/project/a.ts"], "/home/dev/project", claudeRo, { homeDir: "/home/dev" })).toEqual([]);
    });

    it("on relative paths and path-like fragments", () => {
      expect(hints(["Look at src/var/log.ts, ./var/log, ../etc/x and a/b/tmp/c, plus the 1/2 ratio and and/or"])).toEqual([]);
      expect(hints(["the tmpdir helper and /tmpfoo and /variable are not host paths"])).toEqual([]);
    });

    it("on ordinary prose that merely uses command-like words", () => {
      const prose = "Review the system log handling. The status of the route to the git repo is fine; a diff of the docker image size is expected. " +
        "Explain how ss and ip are used. Git log formatting and Git status output are documented.";
      expect(hints([prose])).toEqual([]);
      expect(hints(["the git log is long and the git status of this repo is unclear"])).toEqual([]);
    });

    it("when the harness already has host reads and a shell (codex readonly)", () => {
      const codexRo = EXPECTED_ENVELOPES.codex.readonly;
      expect(hints(["/var/log/syslog and `journalctl -b`"], codexRo, { driver: "codex" })).toEqual([]);
    });

    it("for an unknown read scope: only a missing shell is hinted", () => {
      const piRo = EXPECTED_ENVELOPES.pi.readonly;
      const result = hints(["/var/log/syslog then run systemctl status"], piRo, { driver: "pi" });
      expect(result).toHaveLength(1);
      expect(result[0]).toContain("systemctl");
      expect(hints(["/var/log/syslog"], { ...piRo, shell: "unknown" }, { driver: "pi" })).toEqual([]);
    });
  });

  describe("shell command detection", () => {
    it.each([
      "`git log --oneline`", "run git blame on that file", "Run `git status` first", "$ git diff HEAD~1", "  git diff --stat",
      "execute docker ps -a", "`docker logs web`", "use `ip route show`", "try ss -tulpn", "sudo dmesg", "lsusb -v", "lspci", "nvidia-smi -q",
      "kubectl get pods", "systemctl --user status x", "journalctl -u nginx",
    ])("flags %s", (text) => {
      expect(hints([text]).length, text).toBe(1);
    });

    it.each([
      "the journal is long", "systemic issues", "ipsum route", "digit status", "docker is nice", "gitlog", "a git-log style", "kubectl2",
    ])("ignores %s", (text) => {
      expect(hints([text]), text).toEqual([]);
    });
  });

  it("is pure: the same input gives the same output and never throws on odd input", () => {
    const first = hints(["/tmp/x"]);
    expect(hints(["/tmp/x"])).toEqual(first);
    expect(hints([])).toEqual([]);
    expect(hints([undefined as never, null as never, ""])).toEqual([]);
  });
});

describe("buildAccessRemediation", () => {
  it("returns undefined without denials", () => {
    expect(buildAccessRemediation([])).toBeUndefined();
  });

  it("explains an outside_cwd denial and names capable harnesses", () => {
    const text = buildAccessRemediation([{ kind: "outside_cwd", tool: "Read", count: 3, sample_target: "/var/log/syslog" }],
      { harness: "claude", capableReadHarnesses: ["codex"] })!;
    expect(text).toContain("3");
    expect(text).toContain("/var/log/syslog");
    expect(text).toContain('requires: { read_scope: "host_readable" }');
    expect(text).toContain("codex");
    expect(text).toContain("claude");
  });

  it("explains blocked shell and write tools differently", () => {
    const shell = buildAccessRemediation([{ kind: "tool_not_allowed", tool: "Bash", count: 1 }], { capableShellHarnesses: ["dsh"] })!;
    expect(shell).toContain('requires: { shell: "readonly" }');
    expect(shell).toContain("dsh");
    const write = buildAccessRemediation([{ kind: "tool_not_allowed", tool: "Write", count: 2 }])!;
    expect(write).toContain('mode "write"');
    expect(write).not.toContain('requires: { shell');
  });

  it("covers generic permission denials and combines several kinds", () => {
    const text = buildAccessRemediation([
      { kind: "outside_cwd", tool: "Read", count: 1 },
      { kind: "tool_not_allowed", tool: "Bash", count: 1 },
      { kind: "permission_denied", tool: "mcp__x__y", count: 4 },
    ])!;
    expect(text).toContain("host_readable");
    expect(text).toContain("shell");
    expect(text).toContain("mcp__x__y");
  });

  it("redacts and clips sample targets and can answer in Russian", () => {
    const secret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef";
    const text = buildAccessRemediation([{ kind: "outside_cwd", tool: "Read", count: 1, sample_target: `/tmp/${secret}${"z".repeat(300)}` }], { locale: "ru" })!;
    expect(text).not.toContain(secret);
    expect(text).not.toContain("z".repeat(100));
    expect(text).toMatch(/Readonly-харнесс/);
  });
});

describe("canonicalization keeps file system order and fails closed", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const posixOnly = process.platform === "win32" ? it.skip : it;
  const opts = (allowedRoots: string[] = []) => ({ env: {} as NodeJS.ProcessEnv, homeDir: home, allowedRoots });
  const violation = expect.objectContaining({ code: "SANDBOX_POLICY_VIOLATION", retryable: false });

  posixOnly("does not collapse `..` across a symbolic link: the link target's parent is what lies outside the root", () => {
    const area = join(root, "order");
    const allowed = join(area, "allowed");
    const target = join(area, "elsewhere", "deep");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(allowed, "link"));
    // Lexically `allowed/link/../notes` is `allowed/notes`; on disk it is `elsewhere/notes`.
    const tricky = `${allowed}/link/../notes`;
    expect(() => normalizeRequirements({ external_read_paths: [tricky] }, cwd, opts([allowed]))).toThrowError(violation);
    const result = normalizeRequirements({ external_read_paths: [tricky] }, cwd, opts());
    expect(result.requires?.external_read_paths).toEqual([join(area, "elsewhere", "notes")]);
  });

  posixOnly("resolves `..` after a symbolic link that stays inside the root", () => {
    const area = join(root, "order-inside");
    mkdirSync(join(area, "real", "child"), { recursive: true });
    symlinkSync(join(area, "real", "child"), join(area, "link"));
    const result = normalizeRequirements({ external_read_paths: [`${area}/link/..`] }, cwd, opts([area]));
    expect(result.requires?.external_read_paths).toEqual([join(area, "real")]);
  });

  posixOnly("keeps a missing path under a verified ancestor inside the roots as a warning, not a failure", () => {
    const area = join(root, "missing-ok");
    mkdirSync(area, { recursive: true });
    const result = normalizeRequirements({ external_read_paths: [join(area, "no", "such", "file.log")] }, cwd, opts([area]));
    expect(result.requires?.external_read_paths).toEqual([join(area, "no", "such", "file.log")]);
    expect(result.warnings).toHaveLength(1);
  });

  posixOnly("treats a path through a regular file (ENOTDIR) as missing, not as an error", () => {
    const area = join(root, "enotdir");
    mkdirSync(area, { recursive: true });
    writeFileSync(join(area, "file"), "x");
    const result = normalizeRequirements({ external_read_paths: [join(area, "file", "child")] }, cwd, opts([area]));
    expect(result.warnings).toHaveLength(1);
  });

  posixOnly("fails closed on a dangling symbolic link when allowed roots are set", () => {
    const area = join(root, "dangling");
    mkdirSync(area, { recursive: true });
    symlinkSync(join(root, "not-created-yet"), join(area, "link"));
    expect(() => normalizeRequirements({ external_read_paths: [join(area, "link")] }, cwd, opts([area]))).toThrowError(violation);
    // Without roots there is nothing to contain, so it only warns.
    expect(normalizeRequirements({ external_read_paths: [join(area, "link")] }, cwd, opts()).warnings).toHaveLength(1);
  });

  posixOnly("rejects an allowed root whose missing segment is cancelled by `..`, and fails closed on a symlink through a regular file (ENOTDIR)", () => {
    const area = join(root, "root-parent-cancel");
    mkdirSync(area, { recursive: true });
    const target = join(area, "note.txt");
    writeFileSync(target, "ok");
    const bogusRoot = `${area}/no-such-dir/..`;
    expect(() => normalizeRequirements({ external_read_paths: [target] }, cwd, opts([bogusRoot]))).toThrowError(violation);

    const fileTarget = join(area, "plain-file");
    writeFileSync(fileTarget, "x");
    const linkToFile = join(area, "link-to-file");
    symlinkSync(fileTarget, linkToFile);
    // Walking `link-to-file/child` hits ENOTDIR on the symlinked target under a verified root.
    const throughLink = join(linkToFile, "child");
    expect(() => normalizeRequirements({ external_read_paths: [throughLink] }, cwd, opts([area]))).not.toThrow();
    // A dangling symlink whose target goes through a regular file fails closed under allowed roots.
    const brokenLink = join(area, "broken-enotdir-link");
    symlinkSync(join(fileTarget, "sub"), brokenLink);
    expect(() => normalizeRequirements({ external_read_paths: [brokenLink] }, cwd, opts([area]))).toThrowError(violation);
  });

  (isRoot || process.platform === "win32" ? it.skip : it)("fails closed when a directory cannot be searched (EACCES), but only under allowed roots", () => {
    const area = join(root, "locked-area");
    const locked = join(area, "locked");
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const entry = join(locked, "inner", "file.log");
      expect(() => normalizeRequirements({ external_read_paths: [entry] }, cwd, opts([area]))).toThrowError(violation);
      const lenient = normalizeRequirements({ external_read_paths: [entry] }, cwd, opts());
      expect(lenient.requires?.external_read_paths).toEqual([entry]);
      expect(lenient.warnings).toHaveLength(1);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  posixOnly("keeps file system order through `~/`: `..` after a linked home subdirectory leaves the link target, not the home", () => {
    const area = join(root, "tilde-order");
    const linkedHome = join(area, "home");
    const target = join(area, "elsewhere", "deep");
    mkdirSync(linkedHome, { recursive: true });
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(linkedHome, "link"));
    const entry = "~/link/../notes";
    const result = normalizeRequirements({ external_read_paths: [entry] }, cwd, { env: {}, homeDir: linkedHome, allowedRoots: [] });
    expect(result.requires?.external_read_paths).toEqual([join(area, "elsewhere", "notes")]);
    // Lexically `~/link/../notes` is `<home>/notes`, inside the root; on disk it is outside it.
    expect(() => normalizeRequirements({ external_read_paths: [entry] }, cwd, { env: {}, homeDir: linkedHome, allowedRoots: [linkedHome] })).toThrowError(violation);
  });

  posixOnly("resolves a symbolic link whose own target contains `..` through another link with the kernel's semantics", () => {
    const area = join(root, "link-target-dotdot");
    mkdirSync(join(area, "real", "child"), { recursive: true });
    symlinkSync(join(area, "real", "child"), join(area, "hop"));
    // `jump` -> `hop/..`: through `hop` that is `real`, while a lexical collapse of the target would give `area`.
    symlinkSync("hop/..", join(area, "jump"));
    const result = normalizeRequirements({ external_read_paths: [join(area, "jump", "file.log")] }, cwd, opts([area]));
    expect(result.requires?.external_read_paths).toEqual([join(area, "real", "file.log")]);
  });

  posixOnly("never matches a nonexistent allowed root lexically, and needs the missing tail's ancestor inside a verified root", () => {
    const area = join(root, "unverified-root");
    mkdirSync(area, { recursive: true });
    const notCreated = join(area, "not-created");
    expect(() => normalizeRequirements({ external_read_paths: [join(notCreated, "x.log")] }, cwd, opts([notCreated]))).toThrowError(violation);
    // A verified root next to the nonexistent one still serves its own paths.
    const verified = normalizeRequirements({ external_read_paths: [join(area, "later", "x.log")] }, cwd, opts([notCreated, area]));
    expect(verified.requires?.external_read_paths).toEqual([join(area, "later", "x.log")]);
    expect(verified.warnings).toHaveLength(1);
  });

  (isRoot || process.platform === "win32" ? it.skip : it)("judges an unreadable prefix before dropping a path as cwd-local", () => {
    const area = join(root, "cwd-local-locked");
    const project = join(area, "project");
    const locked = join(project, "locked");
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const entry = join(locked, "inner", "file.log");
      // Under allowed roots an unverifiable path is refused even though it lies lexically inside cwd.
      expect(() => normalizeRequirements({ external_read_paths: [entry] }, project, opts([area]))).toThrowError(violation);
      // Without roots there is nothing to contain: it is dropped as cwd-local, as before.
      expect(normalizeRequirements({ external_read_paths: [entry] }, project, opts()).requires).toBeUndefined();
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("classifies drive and backslash UNC paths the same on every platform, and `//host/share` by the host's own syntax", () => {
    for (const platform of ["linux", "win32"] as const) {
      const win = { platform, env: {}, homeDir: "C:\\Users\\Dev", allowedRoots: [] };
      const result = normalizeRequirements({ external_read_paths: ["D:\\data\\a", "\\\\server\\share\\b"] }, "C:\\work", win);
      expect(result.requires?.external_read_paths).toEqual(["D:\\data\\a", "\\\\server\\share\\b"]);
    }
    const asWindows = normalizeRequirements({ external_read_paths: ["//nas/media/x"] }, "C:\\work", { platform: "win32", env: {}, homeDir: "C:\\Users\\Dev", allowedRoots: [] });
    expect(asWindows.requires?.external_read_paths).toEqual(["\\\\nas\\media\\x"]);
    // On a POSIX host `//nas/media/x` is the ordinary path `/nas/media/x`, and a rooted path without a drive is not a Windows path.
    const asPosix = normalizeRequirements({ external_read_paths: ["//nas/media/x"] }, "/work", { platform: "linux", env: {}, homeDir: home, allowedRoots: [] });
    expect(asPosix.requires?.external_read_paths).toEqual(["/nas/media/x"]);
    expect(() => normalizeRequirements({ external_read_paths: ["/var/log"] }, "C:\\work", { platform: "win32", env: {}, homeDir: "C:\\Users\\Dev", allowedRoots: [] }))
      .toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("keeps paths inside cwd when the worker reads another checkout", () => {
    const docs = join(cwd, "sub");
    expect(normalizeRequirements({ external_read_paths: [docs] }, cwd, opts()).requires).toBeUndefined();
    const kept = normalizeRequirements({ external_read_paths: [docs] }, cwd, { ...opts(), keepPathsInsideCwd: true });
    expect(kept.requires?.external_read_paths).toEqual([docs]);
    expect(kept.notes).toEqual([]);
  });
});

describe("unverified and wrapper envelopes fail closed", () => {
  const wrapperOf = (driver: DriverKind, binary: string) => ({ binary, custom: true as const });
  const codexStock = DRIVER_EXECUTION_ENVELOPES.codex.readonly;

  it("never satisfies a hard requirement with an unverified envelope, even one that claims host reads and a shell", () => {
    const claimed: ExecutionEnvelope = { read_scope: "host_readable", shell: "readonly_sandboxed", verified: "unverified" };
    expect(envelopeSatisfiesRequirements(claimed, { read_scope: "host_readable" })).toEqual({ ok: false, missing: ["read_scope: host_readable"] });
    expect(envelopeSatisfiesRequirements(claimed, { external_read_paths: ["/x"] }).ok).toBe(false);
    expect(envelopeSatisfiesRequirements(claimed, { shell: "readonly" })).toEqual({ ok: false, missing: ["shell: readonly"] });
    const cwdOnly: ExecutionEnvelope = { read_scope: "cwd_only", shell: "none", verified: "unverified" };
    expect(envelopeSatisfiesRequirements(cwdOnly, { read_scope: "cwd_only" }).ok).toBe(false);
    // `shell: "none"` asks for nothing, so it holds anywhere.
    expect(envelopeSatisfiesRequirements(claimed, { shell: "none" }).ok).toBe(true);
    expect(envelopeSatisfiesRequirements(claimed, undefined).ok).toBe(true);
  });

  it("downgrades a custom wrapper of a stock driver to unknown, unverified and without the secrets claim", () => {
    const stock = resolveExecutionEnvelope("codex", "readonly", { harness: { binary: "codex" } });
    expect(stock).toEqual(codexStock);
    // `custom: true` is a wrapper even under the stock name, as in discovery and doctor.
    expect(resolveExecutionEnvelope("codex", "readonly", { harness: { binary: "codex", custom: true } })).not.toHaveProperty("host_secrets_readable");
    const wrapper = resolveExecutionEnvelope("codex", "readonly", { harness: wrapperOf("codex", "/usr/local/bin/codex-wrapper") });
    expect(wrapper).toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
    expect(wrapper).not.toHaveProperty("host_secrets_readable");
    expect(codexStock.host_secrets_readable).toBe(true);
    const dsh = resolveExecutionEnvelope("dsh", "readonly", { harness: wrapperOf("dsh", "C:\\tools\\dsh-wrapper.cmd") });
    expect(dsh).toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
    expect(envelopeSatisfiesRequirements(wrapper!, { shell: "readonly" }).ok).toBe(false);
    expect(envelopeSatisfiesRequirements(wrapper!, { external_read_paths: ["/x"] }).ok).toBe(false);
  });

  it("does not mutate the static table when it downgrades a wrapper, and downgrades write mode for wrappers and sandbox-overridden extra_args", () => {
    resolveExecutionEnvelope("codex", "readonly", { harness: wrapperOf("codex", "/opt/wrapper") });
    expect(DRIVER_EXECUTION_ENVELOPES.codex.readonly).toEqual(codexStock);
    expect(resolveExecutionEnvelope("codex", "write", { harness: wrapperOf("codex", "/opt/wrapper") }))
      .toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
    // Stock codex/dsh with no weakening extra_args keep their verified write envelope; weakening extra_args downgrade write.
    expect(resolveExecutionEnvelope("codex", "write", { harness: { binary: "codex" } })).toEqual(DRIVER_EXECUTION_ENVELOPES.codex.write);
    expect(resolveExecutionEnvelope("codex", "write", { harness: { binary: "codex", extra_args: ["--yolo"] } }))
      .toEqual({ read_scope: "unknown", shell: "unknown", host_secrets_readable: true, verified: "unverified" });
    expect(resolveExecutionEnvelope("codex", "write", { harness: { binary: "codex", extra_args: ["-c", "sandbox_mode=danger-full-access"] } }))
      .toEqual({ read_scope: "unknown", shell: "unknown", host_secrets_readable: true, verified: "unverified" });
    expect(resolveExecutionEnvelope("dsh", "write", { harness: { binary: "dsh", extra_args: ["--permission-mode", "danger-full-access"] } }))
      .toEqual({ read_scope: "unknown", shell: "unknown", host_secrets_readable: true, verified: "unverified" });
  });

  it("lets a probed health entry override the static table", () => {
    const health = { execution_envelopes: { readonly: { read_scope: "cwd_only", shell: "none", verified: "flags" }, write: DRIVER_EXECUTION_ENVELOPES.codex.write } } as unknown as HarnessHealth;
    expect(resolveExecutionEnvelope("codex", "readonly", { health })).toMatchObject({ read_scope: "cwd_only" });
  });
});

describe("prompt hints only fire on real requests", () => {

  it("applies the invocation context and negation to compound commands like git log and docker ps", () => {
    const codexless = { ...EXPECTED_ENVELOPES.claude.readonly };
    const shellHints = (text: string) => detectPromptAccessHints([text], "/work/project", codexless, { driver: "claude", homeDir: "/home/dev" })
      .filter((hint) => /shell commands/.test(hint));
    for (const negated of [
      "Do not call git log here.", "You must never run git status.", "Please avoid running docker ps.", "It does not use git diff at all.",
      "We won't run docker logs for this.", "without running ip route",
    ]) {
      expect(shellHints(negated), negated).toEqual([]);
    }
    for (const requested of ["Please run git log --oneline and summarize.", "Please check git log.", "First run docker ps, then compare.", "$ git status"]) {
      expect(shellHints(requested), requested).toHaveLength(1);
    }
    expect(shellHints("Never check git log.")).toEqual([]);
    // A passing mention is no request either way.
    expect(shellHints("the git status of the repo is clean")).toEqual([]);
  });
  const claudeRo = EXPECTED_ENVELOPES.claude.readonly;
  const hints = (text: string, envelope = claudeRo) => detectPromptAccessHints([text], "/work/project", envelope, { driver: "claude", homeDir: "/home/dev" });

  it.each([
    "/usr/share/doc/readme", "/srv/www/app.log", "/mnt/data/export.csv", "/media/usb/notes", "/dev/null", "/boot/grub/grub.cfg",
    "/lib/modules/6.1/kernel", "/bin/ls", "/sbin/ip", "/usr/local/bin/tool", "/private/var/log/system.log",
  ])("flags the standard POSIX root path %s", (path) => {
    const [warning] = hints(`Read ${path} for the answer.`);
    expect(warning).toContain(path);
  });

  it.each([
    "POST /api/users returns 201", "the route /v1/items and /health", "see https://example.com/usr/share/x", "src/usr/lib is a source folder",
    "GET /api/etc/config should not leak", "the ratio is 3/4 and a/b",
  ])("keeps web, API and relative paths clean: %s", (text) => {
    expect(hints(text)).toEqual([]);
  });

  it.each([
    "This task does not call journalctl.", "The report is about systemctl and its history.", "Never run journalctl here.",
    "without dmesg output the analysis stays static", "Do not use kubectl; rely on the manifests.", "The vendor ships an nvidia-smi tool",
    "The lspci listing is attached below.",
  ])("ignores a passing or negated mention: %s", (text) => {
    expect(hints(text)).toEqual([]);
  });

  it.each([
    ["Run `journalctl --list-boots` and report.", "journalctl"], ["Please check dmesg for GPU errors.", "dmesg"],
    ["$ systemctl status nginx", "systemctl"], ["journalctl -u nginx --since today", "journalctl"], ["Inspect lspci output", "lspci"],
    ["use kubectl get pods", "kubectl"], ["then nvidia-smi | head", "nvidia-smi"], ["systemctl restart foo", "systemctl"],
  ])("flags an invocation: %s", (text, command) => {
    const [warning] = hints(text);
    expect(warning).toContain(command);
    expect(warning).toContain('requires: { shell: "readonly" }');
  });

  it("covers a hint only with a requirement that grants the access", () => {
    const text = "Read /var/log/syslog and run `journalctl -b`.";
    expect(envelopeCoveredByRequires(claudeRo, undefined)).toEqual(claudeRo);
    expect(envelopeCoveredByRequires(claudeRo, { read_scope: "cwd_only" })).toEqual(claudeRo);
    expect(envelopeCoveredByRequires(claudeRo, { shell: "none" })).toEqual(claudeRo);
    expect(hints(text, envelopeCoveredByRequires(claudeRo, { read_scope: "cwd_only", shell: "none" }))).toHaveLength(2);
    expect(hints(text, envelopeCoveredByRequires(claudeRo, { read_scope: "host_readable" }))).toHaveLength(1);
    expect(hints(text, envelopeCoveredByRequires(claudeRo, { external_read_paths: ["/var/log"] }))).toHaveLength(1);
    expect(hints(text, envelopeCoveredByRequires(claudeRo, { shell: "readonly" }))).toHaveLength(1);
    expect(hints(text, envelopeCoveredByRequires(claudeRo, { read_scope: "host_readable", shell: "readonly" }))).toEqual([]);
  });

  it("handles backtick mentions, sentence boundaries, @/lib aliases, expanded-path length limits, and 100 KB prompts in linear time", () => {
    // Bare backtick mention without verb or arguments is prose, not a request.
    expect(hints("Explain what `git status` does in this repo.")).toEqual([]);
    expect(hints("`git status` is a built-in command.")).toEqual([]);
    expect(hints("Run `git status` now.")).toHaveLength(1);
    // Negation in a previous sentence must not hide a real request in the next sentence.
    expect(hints("Do not edit files. Run git status to inspect.")).toHaveLength(1);
    expect(hints("No changes needed; journalctl -u deskflow")).toHaveLength(1);
    // Module alias `@/lib/index.ts` must not match host `/lib/index.ts`.
    expect(hints("Check import foo from '@/lib/index.ts' and '#/bin/tool'.")).toEqual([]);
    // Expanded tilde path exceeding 4096 chars is rejected even when raw length <= 4096.
    const almostMax = `~/${"a".repeat(4093)}`;
    expect(almostMax.length).toBe(4095);
    expect(() => normalizeRequirements({ external_read_paths: [almostMax] }, "/work/project", { homeDir: "/home/developer-account" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    // Linear-time scanning on long single-line inputs (both pure identifiers without URLs and prose with thousands of matches).
    for (const huge of ["a".repeat(16_384), "a".repeat(100_000), "mentioning git status in prose ".repeat(3500)]) {
      const start = performance.now();
      expect(hints(huge)).toEqual([]);
      expect(performance.now() - start).toBeLessThan(200);
    }
  });
});
