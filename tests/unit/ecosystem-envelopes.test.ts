import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHarnessEcosystemEnvelopes, UNVERIFIED_ECOSYSTEM_ENVELOPE } from "../../src/adapters/probe-utils.js";
import { AdapterRegistry, DRIVER_ECOSYSTEM_ENVELOPES, harnessEcosystemEnvelopes } from "../../src/adapters/registry.js";
import { ecosystemTable, runDoctorCommand } from "../../src/cli/doctor.js";
import { DRIVER_KINDS } from "../../src/drivers.js";
import type { DriverKind, EcosystemEnvelope, HarnessHealth, RunMode } from "../../src/types.js";
import { makeFixture, type Fixture } from "./helpers/mcp-fixture.js";

type Row = [instructions: string, skills: string, nativeSubagents: string, mcpIsolation: string];

const UNVERIFIED: Row = ["unknown", "unknown", "unverified", "unverified"];

/**
 * What each built-in driver's argv enforces, per mode (readonly, then write). Pinned on purpose: widening a claim here
 * must come with the flag that enforces it, and a wrapper binary never inherits these.
 */
const EXPECTED: Record<DriverKind, { readonly: Row; write: Row }> = {
  codex: { readonly: ["native", "native", "enforced_clamp", "enforced"], write: ["native", "native", "enforced_clamp", "selective_allowlist"] },
  claude: { readonly: ["native", "readonly_disabled", "disabled_in_mode", "enforced"], write: ["native", "native", "enforced_clamp", "selective_allowlist"] },
  gemini: { readonly: ["native", "unknown", "unverified", "enforced"], write: ["native", "unknown", "unverified", "selective_allowlist"] },
  qwen: { readonly: ["native", "unknown", "unverified", "enforced"], write: ["native", "unknown", "unverified", "enforced"] },
  opencode: { readonly: ["native", "readonly_disabled", "enforced_clamp", "enforced"], write: ["native", "native", "enforced_clamp", "selective_allowlist"] },
  dsh: { readonly: ["native", "native", "enforced_clamp", "enforced"], write: ["native", "native", "enforced_clamp", "selective_allowlist"] },
  pi: { readonly: ["stripped", "stripped", "always_off", "enforced"], write: ["stripped", "stripped", "always_off", "enforced"] },
  antigravity: { readonly: UNVERIFIED, write: UNVERIFIED },
  copilot: { readonly: ["native", "unknown", "unverified", "unverified"], write: ["native", "unknown", "unverified", "unverified"] },
  kimi: { readonly: ["unknown", "unknown", "disabled_in_mode", "unverified"], write: UNVERIFIED },
  droid: { readonly: UNVERIFIED, write: UNVERIFIED },
  vibe: { readonly: UNVERIFIED, write: UNVERIFIED },
  cursor: { readonly: UNVERIFIED, write: UNVERIFIED },
  freehand: { readonly: ["native", "native", "always_off", "enforced"], write: ["native", "native", "always_off", "selective_allowlist"] },
  fx: { readonly: UNVERIFIED, write: UNVERIFIED },
  grok: { readonly: UNVERIFIED, write: UNVERIFIED },
  kiro: { readonly: UNVERIFIED, write: UNVERIFIED },
  muse: { readonly: UNVERIFIED, write: UNVERIFIED },
};

const SELECTIVE_DRIVERS = ["claude", "codex", "dsh", "freehand", "gemini", "opencode"];

function envelope([instructions, skills, native_subagents, mcp_isolation]: Row): EcosystemEnvelope {
  return { instructions, skills, native_subagents, mcp_isolation } as EcosystemEnvelope;
}

const registry = new AdapterRegistry();

describe("ecosystem envelopes of every built-in driver", () => {
  it("covers all 18 drivers", () => {
    expect(DRIVER_KINDS).toHaveLength(18);
    expect(Object.keys(EXPECTED).sort()).toEqual([...DRIVER_KINDS].sort());
  });

  it.each([...DRIVER_KINDS])("%s declares exactly what its argv enforces", (driver) => {
    const declared = registry.get(driver).ecosystemEnvelopes;
    expect(declared).toEqual({ readonly: envelope(EXPECTED[driver].readonly), write: envelope(EXPECTED[driver].write) });
    expect(DRIVER_ECOSYSTEM_ENVELOPES[driver]).toEqual(declared);
  });

  it("claims a selective allowlist only for drivers that filter MCP servers one by one, and never in readonly mode", () => {
    const selective = DRIVER_KINDS.filter((driver) => registry.get(driver).ecosystemEnvelopes.write.mcp_isolation === "selective_allowlist");
    expect([...selective].sort()).toEqual(SELECTIVE_DRIVERS);
    for (const driver of DRIVER_KINDS) expect(registry.get(driver).ecosystemEnvelopes.readonly.mcp_isolation).not.toBe("selective_allowlist");
  });
});

describe("wrapper harnesses never inherit the stock ecosystem envelope", () => {
  const stock = { driver: "codex" as const, binary: "codex" };

  it.each([
    ["a binary path override", { driver: "codex" as const, binary: "/usr/local/bin/codex" }],
    ["a renamed binary", { driver: "codex" as const, binary: "codex-wrapper" }],
    ["custom = true", { driver: "codex" as const, binary: "codex", custom: true }],
  ])("downgrades %s to unknown/unverified in both modes", (_label, harness) => {
    const resolved = harnessEcosystemEnvelopes(registry.get("codex"), harness);
    expect(resolved).toEqual({ readonly: UNVERIFIED_ECOSYSTEM_ENVELOPE, write: UNVERIFIED_ECOSYSTEM_ENVELOPE });
  });

  it("returns a copy of the stock declaration for the stock binary", () => {
    const resolved = harnessEcosystemEnvelopes(registry.get("codex"), stock);
    expect(resolved).toEqual(registry.get("codex").ecosystemEnvelopes);
    resolved.write.mcp_isolation = "unverified";
    expect(registry.get("codex").ecosystemEnvelopes.write.mcp_isolation).toBe("selective_allowlist");
  });

  it.each([["--disable-slash-commands"], ["--disable-slash-commands=true"]])(
    "reports claude write skills as stripped when extra_args carries %s, keeping everything else", (flag) => {
      const resolved = harnessEcosystemEnvelopes(registry.get("claude"), { driver: "claude", binary: "claude", extra_args: ["--verbose", flag] });
      expect(resolved.write).toEqual({ ...envelope(EXPECTED.claude.write), skills: "stripped" });
      expect(resolved.readonly).toEqual(envelope(EXPECTED.claude.readonly));
      // The stock declaration and other drivers are untouched.
      expect(registry.get("claude").ecosystemEnvelopes.write.skills).toBe("native");
      expect(harnessEcosystemEnvelopes(registry.get("codex"), { driver: "codex", binary: "codex", extra_args: [flag] }).write.skills).toBe("native");
      expect(harnessEcosystemEnvelopes(registry.get("claude"), { driver: "claude", binary: "claude", extra_args: ["--disable-slash-commands-x"] }).write.skills)
        .toBe("native");
    });

  it.each([["--safe-mode"], ["--safe-mode=true"]])(
    "reports claude instructions stripped in both modes and write skills stripped when extra_args carries %s", (flag) => {
      const resolved = harnessEcosystemEnvelopes(registry.get("claude"), { driver: "claude", binary: "claude", extra_args: [flag] });
      expect(resolved.write).toEqual({ ...envelope(EXPECTED.claude.write), instructions: "stripped", skills: "stripped" });
      expect(resolved.readonly).toEqual({ ...envelope(EXPECTED.claude.readonly), instructions: "stripped" });
      expect(resolved.readonly.skills).toBe("readonly_disabled");
    });

  it.each([["--bare"], ["--bare=1"]])("reports claude instructions stripped in both modes when extra_args carries %s", (flag) => {
    const resolved = harnessEcosystemEnvelopes(registry.get("claude"), { driver: "claude", binary: "claude", extra_args: [flag] });
    expect(resolved.write).toEqual({ ...envelope(EXPECTED.claude.write), instructions: "stripped" });
    expect(resolved.readonly).toEqual({ ...envelope(EXPECTED.claude.readonly), instructions: "stripped" });
    expect(harnessEcosystemEnvelopes(registry.get("claude"), { driver: "claude", binary: "claude", extra_args: ["--bare-x"] }).write.instructions)
      .toBe("native");
    expect(harnessEcosystemEnvelopes(registry.get("codex"), { driver: "codex", binary: "codex", extra_args: [flag] }).write.instructions)
      .toBe(registry.get("codex").ecosystemEnvelopes.write.instructions);
  });

  it.each([[["--skill", "/skills/review"]], [["--skill=/skills/review"]]])(
    "reports pi skills unknown in both modes when extra_args loads an explicit skill (%j), since --no-skills does not stop it", (extraArgs) => {
      const resolved = harnessEcosystemEnvelopes(registry.get("pi"), { driver: "pi", binary: "pi", extra_args: extraArgs });
      expect(resolved.write).toEqual({ ...envelope(EXPECTED.pi.write), skills: "unknown" });
      expect(resolved.readonly).toEqual({ ...envelope(EXPECTED.pi.readonly), skills: "unknown" });
      expect(harnessEcosystemEnvelopes(registry.get("pi"), { driver: "pi", binary: "pi", extra_args: ["--skills-x"] }).write.skills).toBe("stripped");
    });

  it("treats an adapter without a declaration as unverified", () => {
    expect(resolveHarnessEcosystemEnvelopes({}, stock)).toEqual({ readonly: UNVERIFIED_ECOSYSTEM_ENVELOPE, write: UNVERIFIED_ECOSYSTEM_ENVELOPE });
  });
});

describe("doctor surfaces the ecosystem envelopes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("prints one compact row per harness, with ro/w only where the modes differ", () => {
    const rows: Array<Pick<HarnessHealth, "harness" | "ecosystem_envelopes">> = [
      { harness: "claude", ecosystem_envelopes: registry.get("claude").ecosystemEnvelopes as Record<RunMode, EcosystemEnvelope> },
      { harness: "pi", ecosystem_envelopes: registry.get("pi").ecosystemEnvelopes as Record<RunMode, EcosystemEnvelope> },
      { harness: "legacy" },
    ];
    const table = ecosystemTable(rows);
    const lines = table.split("\n");
    expect(lines[0]).toMatch(/Harness\s+Instructions\s+Skills\s+Subagents\s+MCP isolation/);
    const claude = lines.find((line) => line.startsWith("claude"))!;
    expect(claude).toContain("readonly_disabled/native");
    expect(claude).toContain("enforced/selective_allowlist");
    const pi = lines.find((line) => line.startsWith("pi"))!;
    expect(pi).toMatch(/stripped\s+stripped\s+always_off\s+enforced/);
    expect(pi).not.toContain("/");
  });

  function stubEnvironment(fx: Fixture, userConfig: string): void {
    const modelsPath = join(fx.root, "models.toml");
    writeFileSync(modelsPath, userConfig);
    vi.stubEnv("HOME", fx.home);
    vi.stubEnv("FREEHAND_HOME", join(fx.home, ".freehand"));
    vi.stubEnv("PATH", join(fx.root, "empty-path"));
    vi.stubEnv("XDG_CONFIG_HOME", join(fx.root, "xdg"));
    vi.stubEnv("XDG_STATE_HOME", join(fx.root, "state"));
    vi.stubEnv("ORCH_STATE_DIR", join(fx.root, "orch-state"));
    vi.stubEnv("ORCH_MODELS_PATH", modelsPath);
    mkdirSync(join(fx.root, "empty-path"), { recursive: true });
  }

  async function doctorOutput(fx: Fixture, args: string[]): Promise<string> {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    await runDoctorCommand(args, fx.ctx);
    return lines.join("\n");
  }

  it("publishes ecosystem_envelopes for every harness in --json, downgrading a wrapper and keeping stock ones", async () => {
    const fx = makeFixture();
    stubEnvironment(fx, `
[harnesses.dsh]
binary = "/custom/bin/dsh"
`);
    const report = JSON.parse(await doctorOutput(fx, ["--json"])) as {
      harnesses: Array<{ harness: string; ecosystem_envelopes?: Record<RunMode, EcosystemEnvelope> }>;
    };
    const byId = Object.fromEntries(report.harnesses.map((entry) => [entry.harness, entry]));
    for (const driver of DRIVER_KINDS) expect(byId[driver]?.ecosystem_envelopes, driver).toEqual(expect.objectContaining({ readonly: expect.anything(), write: expect.anything() }));
    expect(byId.codex.ecosystem_envelopes).toEqual({ readonly: envelope(EXPECTED.codex.readonly), write: envelope(EXPECTED.codex.write) });
    expect(byId.freehand.ecosystem_envelopes).toEqual({ readonly: envelope(EXPECTED.freehand.readonly), write: envelope(EXPECTED.freehand.write) });
    expect(byId.dsh.ecosystem_envelopes).toEqual({ readonly: UNVERIFIED_ECOSYSTEM_ENVELOPE, write: UNVERIFIED_ECOSYSTEM_ENVELOPE });
  }, 30_000);

  it("prints the worker ecosystem section in text mode", async () => {
    const fx = makeFixture();
    stubEnvironment(fx, "");
    const text = await doctorOutput(fx, []);
    expect(text).toContain("Worker ecosystem");
    expect(text).toMatch(/codex\s+native\s+native\s+enforced_clamp\s+enforced\/selective_allowlist/);
  }, 30_000);

  it("keeps an undeclared replacement adapter fully unverified even when stock Claude flags are present", async () => {
    const { harnessEcosystemEnvelopes } = await import("../../src/adapters/registry.js");
    const resolved = harnessEcosystemEnvelopes(
      { driver: "claude" },
      { driver: "claude", binary: "claude", extra_args: ["--safe-mode", "--bare"] },
    );
    expect(resolved).toEqual({ readonly: UNVERIFIED_ECOSYSTEM_ENVELOPE, write: UNVERIFIED_ECOSYSTEM_ENVELOPE });
  });
});
