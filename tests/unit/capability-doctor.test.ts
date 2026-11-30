import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDoctorCommand } from "../../src/cli/doctor.js";
import { makeFixture, type Fixture } from "./helpers/mcp-fixture.js";

const WRAPPED_READONLY = { read_scope: "unknown", shell: "unknown", verified: "unverified" };

describe("doctor publishes the envelopes that hold for each configured harness", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function stubEnvironment(fx: Fixture, userConfig: string): void {
    const modelsPath = join(fx.root, "models.toml");
    writeFileSync(modelsPath, userConfig);
    vi.stubEnv("HOME", fx.home);
    vi.stubEnv("PATH", join(fx.root, "empty-path"));
    vi.stubEnv("XDG_CONFIG_HOME", join(fx.root, "xdg"));
    vi.stubEnv("XDG_STATE_HOME", join(fx.root, "state"));
    vi.stubEnv("ORCH_STATE_DIR", join(fx.root, "orch-state"));
    vi.stubEnv("ORCH_MODELS_PATH", modelsPath);
    mkdirSync(join(fx.root, "empty-path"), { recursive: true });
  }

  async function doctorJson(fx: Fixture): Promise<{ harnesses: Array<{ harness: string; execution_envelopes?: Record<string, unknown> }> }> {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    await runDoctorCommand(["--json"], fx.ctx);
    return JSON.parse(lines.join("\n"));
  }

  it("reports a built-in harness with a binary path override, or `custom`, as unknown/unverified and leaves the stock ones alone", async () => {
    const fx = makeFixture();
    stubEnvironment(fx, [
      '[harnesses.codex]', 'binary = "/custom/bin/codex"', "",
      // A custom harness keeps the stock binary name; `custom` alone makes it a wrapper, as in discovery.
      '[harnesses.dsh-wrapper]', 'driver = "dsh"', 'display_name = "DSH wrapper"', 'binary = "dsh"', "custom = true", "",
    ].join("\n"));
    const report = await doctorJson(fx);
    const readonlyOf = (id: string) => (report.harnesses.find((entry) => entry.harness === id)?.execution_envelopes as { readonly: unknown } | undefined)?.readonly;
    expect(readonlyOf("codex")).toEqual(WRAPPED_READONLY);
    expect(readonlyOf("dsh-wrapper")).toEqual(WRAPPED_READONLY);
    // The stock claude harness (bare binary name) keeps its declared, flag-verified envelope even when it is not installed.
    expect(readonlyOf("dsh")).toMatchObject({ read_scope: "host_readable", shell: "readonly_sandboxed", verified: "flags" });
    expect(readonlyOf("claude")).toMatchObject({ read_scope: "cwd_only", shell: "none", verified: "flags" });
    const codex = report.harnesses.find((entry) => entry.harness === "codex")!;
    expect(codex.execution_envelopes).toHaveProperty("write");
    expect(JSON.stringify(readonlyOf("codex"))).not.toContain("host_secrets_readable");
  }, 30_000);
});
