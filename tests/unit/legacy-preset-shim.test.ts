/**
 * Routing presets were retired. An old user `models.toml` that still carries `[presets.*]`, `defaults.default_preset` or
 * `defaults.auto_presets` must keep loading: the keys are ignored with one `LEGACY_PRESETS_IGNORED` notice, survive
 * unrelated edits, and are removed only by `agrmcp config reset legacy-presets`.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { runConfigCommand } from "../../src/cli/config-cmd.js";
import { ConfigManager, parseUserConfig } from "../../src/config/resolver.js";
import { ConfigRevisionConflictError, ConfigWriter } from "../../src/config/writer.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import type { ToolDependencies } from "../../src/mcp/tools.js";

const RESET_COMMAND = "agrmcp config reset legacy-presets";

/** The active part of the old file: everything here must survive every edit and the legacy reset. */
const ACTIVE_CONFIG = {
  schema_version: 1,
  defaults: { locale: "ru", max_concurrency: 3, max_cost_tier: "high" },
  harnesses: { kiro: { enabled: false } },
  models: { "claude-haiku-5-5": { enabled: false } },
  roles: { review: { prefer_models: ["gpt-6.2-sol", "claude-opus-5-5"], persona: "builtin" } },
};

/** A user config as the retired preset system left it: active overrides next to every kind of legacy key. */
const LEGACY_CONFIG = `# Written for agent-router-mcp 0.5.
schema_version = 1

[defaults]
locale = "ru"
max_concurrency = 3
max_cost_tier = "high"
default_preset = "auto"

[defaults.auto_presets]
refactor = "max-quality"
fast = "budget"

[harnesses.kiro]
enabled = false

[models."claude-haiku-5-5"]
enabled = false

[roles.review]
prefer_models = ["gpt-6.2-sol", "claude-opus-5-5"]
persona = "builtin"

[presets.balanced]
description = "My balanced preset"
enabled = false

[presets.balanced.roles]
review = { harness = "codex", model = "gpt-6.2-sol", effort = "high" }
quick = { harness = "no-such-harness", model = "no-such-model", effort = "bogus" }

[presets.mine]
description = "A custom preset"

[presets.mine.effort_tiers]
deep = "xhigh"
`;

const LEGACY_KEYS = ["presets.balanced", "presets.mine", "defaults.default_preset", "defaults.auto_presets"];
const LEGACY_NOTICE = {
  code: "LEGACY_PRESETS_IGNORED",
  keys: LEGACY_KEYS,
  message: `Routing presets were retired; legacy keys (${LEGACY_KEYS.join(", ")}) are ignored. ` +
    "Active routing uses the live model pool, per-plan routes, [roles.<role>].prefer_models, and [defaults] policy ceilings. " +
    `Run \`${RESET_COMMAND}\` to remove the dead tables.`,
};

/** What the legacy keys look like once parsed; an unrelated write must put exactly this back. */
const LEGACY_TABLES = {
  presets: (parse(LEGACY_CONFIG) as { presets: unknown }).presets,
  default_preset: "auto",
  auto_presets: { refactor: "max-quality", fast: "budget" },
};

let directory: string;
let userPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "orch-legacy-presets-"));
  userPath = join(directory, "models.toml");
  writeFileSync(userPath, LEGACY_CONFIG);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

type UserFile = Record<string, any>;
const userFile = (): UserFile => parse(readFileSync(userPath, "utf8")) as UserFile;
const backups = (): string[] => readdirSync(directory).filter((name) => name.startsWith("models.toml.bak."));
/** A fresh manager over the real built-in catalog: every load is a cold start. */
const coldStart = () => new ConfigManager({ userPath }).load();

function expectLegacyKeysOnDisk(): void {
  const file = userFile();
  expect(file.presets).toEqual(LEGACY_TABLES.presets);
  expect(file.defaults.default_preset).toBe(LEGACY_TABLES.default_preset);
  expect(file.defaults.auto_presets).toEqual(LEGACY_TABLES.auto_presets);
}

describe("cold start with a legacy preset config", () => {
  it("loads the file with one LEGACY_PRESETS_IGNORED notice and no warning, quarantine, or fallback", () => {
    const snapshot = coldStart();
    expect(snapshot.cold_start_fallback).toBe(false);
    expect(snapshot.config_warnings).toEqual([]);
    expect(snapshot.quarantined).toEqual([]);
    expect(snapshot.config_deprecations).toEqual([LEGACY_NOTICE]);
  });

  it("applies every active override of the same file and resolves no preset or retired default", () => {
    const snapshot = coldStart();
    expect(snapshot.defaults).toMatchObject({ locale: "ru", max_concurrency: 3, max_cost_tier: "high" });
    expect(snapshot.harnesses.kiro.enabled).toBe(false);
    expect(snapshot.models["claude-haiku-5-5"].enabled).toBe(false);
    expect(snapshot.roles).toEqual(ACTIVE_CONFIG.roles);
    expect(snapshot).not.toHaveProperty("presets");
    expect(snapshot.defaults).not.toHaveProperty("default_preset");
    expect(snapshot.defaults).not.toHaveProperty("auto_presets");
    expect(snapshot.defaults_provenance).not.toHaveProperty("default_preset");
  });

  it.each([
    ["only defaults.default_preset", '[defaults]\ndefault_preset = "balanced"\n', ["defaults.default_preset"]],
    ["only defaults.auto_presets", '[defaults.auto_presets]\nfast = "budget"\n', ["defaults.auto_presets"]],
    ["one preset table", '[presets.budget]\nenabled = false\n', ["presets.budget"]],
    ["a presets value that is not a table", "presets = 3\n", ["presets"]],
    ["an empty presets table", "[presets]\n", ["presets"]],
    ["preset entries of any shape", '[presets]\nodd = false\nlist = [1, 2]\n[presets.deep.roles.x.y]\nz = "w"\n', ["presets.odd", "presets.list", "presets.deep"]],
    ["retired defaults of any shape", "[defaults]\ndefault_preset = 7\nauto_presets = [true]\n", ["defaults.default_preset", "defaults.auto_presets"]],
  ])("never validates the retired keys: %s", (_label, toml, keys) => {
    writeFileSync(userPath, toml);
    const snapshot = coldStart();
    expect(snapshot).toMatchObject({ cold_start_fallback: false, config_warnings: [], quarantined: [] });
    expect(snapshot.config_deprecations).toEqual([expect.objectContaining({ code: "LEGACY_PRESETS_IGNORED", keys })]);
    expect(snapshot.config_deprecations[0].message).toContain(`legacy keys (${keys.join(", ")}) are ignored`);
  });

  it("reports nothing for a config without retired keys, or for no config at all", () => {
    writeFileSync(userPath, '[defaults]\nlocale = "ru"\n[harnesses.kiro]\nenabled = false\n');
    expect(coldStart()).toMatchObject({ config_deprecations: [], config_warnings: [], quarantined: [], cold_start_fallback: false });
    rmSync(userPath);
    expect(coldStart()).toMatchObject({ config_deprecations: [], config_warnings: [], quarantined: [], cold_start_fallback: false });
  });

  it("names a few keys in the message, keeps every key in the list, and never echoes a secret-looking key", () => {
    const secret = "sk-live-0123456789abcdefghij";
    const ids = Array.from({ length: 9 }, (_, index) => `old-${index}`);
    writeFileSync(userPath, `${ids.map((id) => `[presets.${id}]\nenabled = true\n`).join("")}[presets."${secret}"]\nenabled = true\n`);
    const snapshot = coldStart();
    expect(snapshot).toMatchObject({ cold_start_fallback: false, config_warnings: [], quarantined: [] });
    const [notice] = snapshot.config_deprecations;
    expect(notice.keys).toHaveLength(ids.length + 1);
    expect(notice.keys.slice(0, ids.length)).toEqual(ids.map((id) => `presets.${id}`));
    expect(notice.message).toContain("legacy keys (presets.old-0, presets.old-1, presets.old-2, presets.old-3, presets.old-4, presets.old-5, and 4 more) are ignored");
    expect(JSON.stringify(snapshot.config_deprecations)).not.toContain(secret);
  });

  it("picks the notice up, and drops it again, when a running server reloads the edited file", () => {
    writeFileSync(userPath, '[defaults]\nlocale = "ru"\n');
    const manager = new ConfigManager({ userPath });
    expect(manager.load().config_deprecations).toEqual([]);
    writeFileSync(userPath, LEGACY_CONFIG);
    expect(manager.load()).toMatchObject({ config_deprecations: [LEGACY_NOTICE], config_warnings: [], quarantined: [], cold_start_fallback: false });
    writeFileSync(userPath, '[defaults]\nlocale = "ru"\n');
    expect(manager.load().config_deprecations).toEqual([]);
  });
});

describe("the shim does not soften real config errors", () => {
  it.each([
    ["a TOML syntax error", `${LEGACY_CONFIG}\n[presets.broken\n`, /Invalid user config|built-in defaults/],
    ["an invalid active default", LEGACY_CONFIG.replace("max_concurrency = 3", "max_concurrency = -1"), /max_concurrency/],
    ["an unknown active default", LEGACY_CONFIG.replace("max_concurrency = 3", "default_presets = 3"), /default_presets/],
    ["a misspelled legacy section", LEGACY_CONFIG.replace("[presets.mine]", "[preset.mine]").replace("[presets.mine.effort_tiers]", "[preset.mine.effort_tiers]"), /preset/],
    ["an unknown top-level section", `${LEGACY_CONFIG}\n[routing]\nmode = "pool"\n`, /routing/],
  ])("still fails closed on %s next to legacy keys", (_label, toml, warning) => {
    writeFileSync(userPath, toml);
    const snapshot = coldStart();
    expect(snapshot.cold_start_fallback).toBe(true);
    expect(snapshot.config_warnings.join("\n")).toMatch(warning);
    // The built-in defaults are in force, not the user's file.
    expect(snapshot.defaults.locale).toBe("en");
    expect(snapshot.harnesses.kiro.enabled).toBe(true);
  });

  it.each([
    ["an invalid active default", LEGACY_CONFIG.replace("max_concurrency = 3", "max_concurrency = -1")],
    ["an unknown top-level section", `${LEGACY_CONFIG}\n[routing]\nmode = "pool"\n`],
  ])("still reports the legacy notice when %s makes the file fail", (_label, toml) => {
    writeFileSync(userPath, toml);
    const snapshot = coldStart();
    expect(snapshot.cold_start_fallback).toBe(true);
    expect(snapshot.config_deprecations).toEqual([LEGACY_NOTICE]);
  });

  it("reports no notice for a file that is not even valid TOML", () => {
    writeFileSync(userPath, `${LEGACY_CONFIG}\n[presets.broken\n`);
    const snapshot = coldStart();
    expect(snapshot.cold_start_fallback).toBe(true);
    expect(snapshot.config_deprecations).toEqual([]);
  });

  it("refuses a syntax error or an unknown section while parsing, before any legacy key is reported", () => {
    expect(() => parseUserConfig(`${LEGACY_CONFIG}\n[presets.broken\n`)).toThrow();
    expect(() => parseUserConfig(`${LEGACY_CONFIG}\n[routing]\nmode = "pool"\n`)).toThrow(/routing/);
    const parsed = parseUserConfig(LEGACY_CONFIG);
    expect(parsed.deprecations).toEqual([LEGACY_NOTICE]);
    expect(parsed.overrides).toEqual(ACTIVE_CONFIG);
    expect(parsed.legacy).toEqual({
      presets: LEGACY_TABLES.presets,
      defaults: { default_preset: LEGACY_TABLES.default_preset, auto_presets: LEGACY_TABLES.auto_presets },
    });
  });

  it("still quarantines an invalid active entity next to legacy keys, and only that entity", () => {
    writeFileSync(userPath, `${LEGACY_CONFIG}\n[models."claude-sonnet-5-5"]\nefforts = ["low"]\ncolour = "red"\n\n[roles.bugfix]\npersona = "none"\n`);
    const snapshot = coldStart();
    expect(snapshot.cold_start_fallback).toBe(false);
    expect(snapshot.quarantined.map(({ section, id }) => `${section}.${id}`).sort()).toEqual(["models.claude-sonnet-5-5", "roles.bugfix"]);
    expect(snapshot.config_warnings).toHaveLength(2);
    expect(snapshot.config_warnings.every((warning) => warning.startsWith("Quarantined "))).toBe(true);
    expect(snapshot.config_deprecations).toEqual([LEGACY_NOTICE]);
    // The rest of the file still applies.
    expect(snapshot.models["claude-haiku-5-5"].enabled).toBe(false);
    expect(snapshot.roles.review).toEqual(ACTIVE_CONFIG.roles.review);
  });

  it("extracts only its own keys: a preset-looking key inside an active table is still an unknown key", () => {
    writeFileSync(userPath, '[harnesses.kiro]\nenabled = false\ndefault_preset = "auto"\n[models."claude-haiku-5-5"]\npresets = ["x"]\n');
    const snapshot = coldStart();
    expect(snapshot.config_deprecations).toEqual([]);
    expect(snapshot.quarantined.map(({ section, id }) => `${section}.${id}`).sort()).toEqual(["harnesses.kiro", "models.claude-haiku-5-5"]);
  });
});

describe("ConfigWriter keeps legacy keys on unrelated writes", () => {
  let manager: ConfigManager;
  let writer: ConfigWriter;

  beforeEach(() => {
    manager = new ConfigManager({ userPath });
    writer = new ConfigWriter(manager);
  });

  it("preserves every legacy table through edits of defaults, harnesses, models, roles, and aliases", async () => {
    const edits: Array<[label: string, edit: () => Promise<{ config_deprecations: unknown[]; config_warnings: string[]; quarantined: unknown[] }>]> = [
      ["defaults", () => writer.updateDefaults({ max_queue_size: 5 })],
      ["harness", () => writer.upsertHarnessOverride("codex", { enabled: false })],
      ["model", () => writer.upsertModelOverride("claude-sonnet-5-5", { enabled: false })],
      ["role", () => writer.upsertRoleOverride("implementation", { prefer_models: ["claude-sonnet-5-5"] })],
      ["role _unset", () => writer.upsertRoleOverride("review", { _unset: ["persona"] })],
      ["alias", () => writer.upsertAlias("my-fast", "claude-haiku-5-5")],
      ["model field reset", () => writer.resetModelField("claude-sonnet-5-5", "enabled")],
      ["harness reset", () => writer.resetOrDeleteHarness("codex")],
      ["section reset", () => writer.resetSection("aliases")],
    ];
    for (const [label, edit] of edits) {
      const snapshot = await edit();
      expectLegacyKeysOnDisk();
      expect(snapshot.config_deprecations, label).toEqual([LEGACY_NOTICE]);
      expect(snapshot.config_warnings, label).toEqual([]);
      expect(snapshot.quarantined, label).toEqual([]);
    }
    // The active edits landed next to the untouched legacy keys.
    expect(userFile()).toEqual({
      ...ACTIVE_CONFIG,
      defaults: { ...ACTIVE_CONFIG.defaults, max_queue_size: 5, default_preset: LEGACY_TABLES.default_preset, auto_presets: LEGACY_TABLES.auto_presets },
      roles: { review: { prefer_models: ACTIVE_CONFIG.roles.review.prefer_models }, implementation: { prefer_models: ["claude-sonnet-5-5"] } },
      presets: LEGACY_TABLES.presets,
    });
    expect(backups()).toEqual([]);
  });

  it("keeps retired defaults when they are the only [defaults] keys", async () => {
    writeFileSync(userPath, '[defaults]\ndefault_preset = "auto"\n');
    await writer.upsertHarnessOverride("kiro", { enabled: false });
    expect(userFile()).toEqual({
      schema_version: 1, defaults: { default_preset: "auto" }, harnesses: { kiro: { enabled: false, _base_hash: expect.any(String) } },
    });
    await writer.updateDefaults({ locale: "ru" });
    expect(userFile().defaults).toEqual({ locale: "ru", default_preset: "auto" });
  });

  it("refuses to write a retired key, and has no preset API left", async () => {
    const before = readFileSync(userPath);
    await expect(writer.updateDefaults({ default_preset: "balanced" } as never)).rejects.toThrow(/default_preset/);
    await expect(writer.updateDefaults({ auto_presets: { fast: "budget" } } as never)).rejects.toThrow(/auto_presets/);
    expect(readFileSync(userPath)).toEqual(before);
    expect(writer).not.toHaveProperty("upsertPresetOverride");
    expect(writer).not.toHaveProperty("resetOrDeletePreset");
  });

  it("sets, clears through _unset, and resets [roles.<role>] fields", async () => {
    let snapshot = await writer.upsertRoleOverride("review", { persona: "file", persona_file: "~/personas/review.md", skill_hints: ["delivery-verification"] });
    expect(snapshot.roles.review).toEqual({
      prefer_models: ACTIVE_CONFIG.roles.review.prefer_models, persona: "file", persona_file: "~/personas/review.md", skill_hints: ["delivery-verification"],
    });
    snapshot = await writer.upsertRoleOverride("review", { persona: "builtin", _unset: ["persona_file", "skill_hints"] });
    expect(snapshot.roles.review).toEqual(ACTIVE_CONFIG.roles.review);
    expect(userFile().roles).toEqual(ACTIVE_CONFIG.roles);
    snapshot = await writer.resetRoleField("review", "prefer_models");
    expect(userFile().roles).toEqual({ review: { persona: "builtin" } });
    snapshot = await writer.resetRole("review");
    expect(snapshot.roles).toEqual({});
    expect(userFile()).not.toHaveProperty("roles");

    const before = readFileSync(userPath);
    await expect(writer.upsertRoleOverride("review", { _unset: ["harness"] } as never)).rejects.toThrow(/cannot clear "harness"/);
    await expect(writer.upsertRoleOverride("bugfix", { persona: "none" })).rejects.toThrow(/not a canonical role/);
    await expect(writer.upsertRoleOverride("review", { persona: "bogus" } as never)).rejects.toThrow(/persona/);
    await expect(writer.resetRoleField("review", "effort")).rejects.toThrow(/effort/);
    expect(readFileSync(userPath)).toEqual(before);
    expectLegacyKeysOnDisk();
  });
});

describe("removing the legacy keys", () => {
  let manager: ConfigManager;
  let writer: ConfigWriter;

  beforeEach(() => {
    manager = new ConfigManager({ userPath });
    writer = new ConfigWriter(manager);
  });

  it("writer.resetLegacyPresets() removes only the legacy keys, after a backup of the old file", async () => {
    const { snapshot, removed } = await writer.resetLegacyPresets();
    expect(removed).toEqual(["presets", "defaults.default_preset", "defaults.auto_presets"]);
    expect(userFile()).toEqual(ACTIVE_CONFIG);
    expect(snapshot).toMatchObject({ config_deprecations: [], config_warnings: [], quarantined: [], cold_start_fallback: false });
    expect(snapshot.harnesses.kiro.enabled).toBe(false);
    expect(snapshot.models["claude-haiku-5-5"].enabled).toBe(false);
    expect(snapshot.defaults).toMatchObject(ACTIVE_CONFIG.defaults);
    expect(snapshot.roles).toEqual(ACTIVE_CONFIG.roles);
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(directory, backups()[0]), "utf8")).toBe(LEGACY_CONFIG);
    expect(coldStart().config_deprecations).toEqual([]);
  });

  it("is a no-op without legacy keys: same bytes, no backup, nothing reported as removed", async () => {
    await writer.resetLegacyPresets();
    const clean = readFileSync(userPath);
    const { removed, snapshot } = await writer.resetLegacyPresets();
    expect(removed).toEqual([]);
    expect(snapshot.config_deprecations).toEqual([]);
    expect(readFileSync(userPath)).toEqual(clean);
    expect(backups()).toHaveLength(1);
  });

  it("drops a [defaults] table that held nothing but retired keys", async () => {
    writeFileSync(userPath, '[defaults]\ndefault_preset = "auto"\n[defaults.auto_presets]\nfast = "budget"\n[harnesses.kiro]\nenabled = false\n');
    const { removed } = await writer.resetLegacyPresets();
    expect(removed).toEqual(["defaults.default_preset", "defaults.auto_presets"]);
    expect(userFile()).toEqual({ schema_version: 1, harnesses: { kiro: { enabled: false } } });
  });

  it("honours the revision check and leaves the file untouched on a conflict", async () => {
    const before = readFileSync(userPath);
    await expect(writer.resetLegacyPresets("stale-revision")).rejects.toBeInstanceOf(ConfigRevisionConflictError);
    expect(readFileSync(userPath)).toEqual(before);
    expect(readdirSync(directory)).toEqual(["models.toml"]);
    const { removed } = await writer.resetLegacyPresets(manager.load().revision);
    expect(removed).toHaveLength(3);
  });

  it("does not remove legacy keys from a file that fails to parse", async () => {
    const broken = `${LEGACY_CONFIG}\n[presets.broken\n`;
    writeFileSync(userPath, broken);
    await expect(writer.resetLegacyPresets()).rejects.toThrow();
    expect(readFileSync(userPath, "utf8")).toBe(broken);
  });
});

describe("agrmcp config with a legacy preset config", () => {
  let log: ReturnType<typeof vi.spyOn<Console, "log">>;
  const lastJson = () => JSON.parse(String(log.mock.lastCall![0]));

  beforeEach(() => {
    vi.stubEnv("ORCH_MODELS_PATH", userPath);
    vi.stubEnv("ORCH_STATE_DIR", join(directory, "state"));
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("config show --json reports the notice next to empty config_warnings and quarantined", async () => {
    await runConfigCommand(["show", "--json"]);
    expect(lastJson()).toMatchObject({
      config_deprecations: [LEGACY_NOTICE], config_warnings: [], quarantined: [], cold_start_fallback: false,
      defaults: { locale: "ru", max_concurrency: 3 },
    });
    expect(lastJson().defaults).not.toHaveProperty("default_preset");
  });

  it("config show prints a short notice with the reset command", async () => {
    await runConfigCommand(["show"]);
    const printed = log.mock.calls.map(([line]) => String(line)).join("\n");
    expect(printed).toContain(`Notice: ${LEGACY_NOTICE.message}`);
    expect(printed).not.toMatch(/Warning: .*preset/i);
  });

  it("config reset legacy-presets removes only the legacy keys and keeps harnesses, models, defaults, and roles", async () => {
    await runConfigCommand(["reset", "legacy-presets"]);
    expect(String(log.mock.lastCall![0])).toContain("Removed legacy preset keys");
    expect(String(log.mock.lastCall![0])).toContain("presets, defaults.default_preset, defaults.auto_presets");
    expect(userFile()).toEqual(ACTIVE_CONFIG);
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(directory, backups()[0]), "utf8")).toBe(LEGACY_CONFIG);

    await runConfigCommand(["show", "--json"]);
    expect(lastJson()).toMatchObject({ config_deprecations: [], config_warnings: [], quarantined: [], cold_start_fallback: false });
    expect(lastJson().overrides).toMatchObject({
      defaults: ["locale", "max_concurrency", "max_cost_tier"],
      harnesses: [expect.objectContaining({ id: "kiro" })],
      models: [expect.objectContaining({ id: "claude-haiku-5-5" })],
    });

    // A second run has nothing to remove and writes nothing.
    const clean = readFileSync(userPath);
    await runConfigCommand(["reset", "legacy-presets"]);
    expect(String(log.mock.lastCall![0])).toContain("No legacy preset keys");
    expect(readFileSync(userPath)).toEqual(clean);
    expect(backups()).toHaveLength(1);
  });

  it.each([
    [["set", "presets.balanced.enabled", "false"]],
    [["set", "presets.balanced.roles.review", '{"harness":"codex","model":"gpt-6.2-sol","effort":"high"}']],
    [["set", "defaults.default_preset", "auto"]],
    [["set", "defaults.auto_presets.fast", "budget"]],
    [["set", "--section", "presets", "--id", "balanced", "--field", "enabled", "false"]],
    [["get", "presets.balanced"]],
    [["get", "defaults.default_preset"]],
    [["reset", "presets.balanced"]],
    [["reset", "presets"]],
    [["reset", "defaults.auto_presets"]],
  ])("agrmcp config %j fails with a deprecation message and changes nothing", async (args) => {
    const before = readFileSync(userPath);
    const failure = await runConfigCommand(args).then(() => undefined, (error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure!.message).toContain("Routing presets were retired");
    expect(failure!.message).toContain("[roles.<role>].prefer_models");
    expect(failure!.message).toContain("[defaults] routing policy");
    expect(failure!.message).toContain(RESET_COMMAND);
    expect(readFileSync(userPath)).toEqual(before);
    expect(readdirSync(directory)).toEqual(["models.toml"]);
  });

  it("names the retired setting the caller asked for", async () => {
    await expect(runConfigCommand(["set", "presets.balanced.enabled", "false"])).rejects.toThrow(/presets\.balanced\.enabled is no longer a setting/);
  });
});

describe("MCP tools report the notice", () => {
  type Runner = ToolDependencies["runner"];
  const CHECKED_AT = "2026-12-01T00:00:00.000Z";
  let client: Client;
  let server: ReturnType<typeof createOrchestratorMcpServer>;
  let savePlan: ReturnType<typeof vi.fn<Runner["savePlan"]>>;

  async function start(): Promise<void> {
    const configManager = new ConfigManager({ userPath });
    const adapterRegistry = new AdapterRegistry();
    const health = (id: string, harness: { driver: string }) => ({
      harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready" as const,
      security_guarantees: { readonly: "os_sandbox" as const, write: "os_sandbox" as const }, checked_at: CHECKED_AT,
    });
    vi.spyOn(adapterRegistry, "probeHarness").mockImplementation(async (id, harness) => health(id, harness));
    vi.spyOn(adapterRegistry, "getCachedHealth").mockImplementation((id, harness) => health(id, harness));
    savePlan = vi.fn<Runner["savePlan"]>();
    const runner = {
      savePlan, getPlan: vi.fn<Runner["getPlan"]>(),
      getRuntimeDegradations: vi.fn<Runner["getRuntimeDegradations"]>(() => []),
      clearRuntimeDegradations: vi.fn<Runner["clearRuntimeDegradations"]>(),
      run: vi.fn<Runner["run"]>(), getJob: vi.fn<Runner["getJob"]>(), listJobs: vi.fn<Runner["listJobs"]>(() => []),
      waitForStatus: vi.fn<Runner["waitForStatus"]>(async () => []),
      readLogs: vi.fn<Runner["readLogs"]>(), cancelJob: vi.fn<Runner["cancelJob"]>(),
      shutdown: vi.fn<Runner["shutdown"]>(),
      recursionLimitError: vi.fn<NonNullable<Runner["recursionLimitError"]>>(() => null),
    } satisfies Runner;
    server = createOrchestratorMcpServer({ configManager, adapterRegistry, runner, settleMs: 0 });
    client = new Client({ name: "legacy-presets", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  }

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  async function call(name: string, args: Record<string, unknown>) {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { isError: reply.isError === true, text, data: JSON.parse(text) as Record<string, any> };
  }

  it("orch_catalog carries config_deprecations beside empty config_warnings, and drops it for a clean config", async () => {
    await start();
    const legacy = await call("orch_catalog", {});
    expect(legacy.isError, legacy.text.slice(0, 400)).toBe(false);
    expect(legacy.data.config_warnings).toEqual([]);
    expect(legacy.data.config_deprecations).toEqual([expect.objectContaining({ code: "LEGACY_PRESETS_IGNORED", keys: LEGACY_KEYS })]);
    expect(legacy.data).not.toHaveProperty("presets");
    expect(legacy.data.pool.rows.length).toBeGreaterThan(0);

    const full = await call("orch_catalog", { detail: "full", models: ["claude-opus-5-5"] });
    expect(full.data.config_deprecations).toEqual([LEGACY_NOTICE]);

    await new ConfigWriter(new ConfigManager({ userPath })).resetLegacyPresets();
    const clean = await call("orch_catalog", {});
    expect(clean.isError, clean.text.slice(0, 400)).toBe(false);
    expect(clean.data).not.toHaveProperty("config_deprecations");
  });

  it("orch_plan_preview carries config_deprecations in the reply but never saves it with the plan", async () => {
    await start();
    const reply = await call("orch_plan_preview", {
      cwd: directory, subtasks: [{ id: "r", task_type: "review", mode: "readonly", output: "verdict" }],
    });
    expect(reply.isError, reply.text.slice(0, 400)).toBe(false);
    expect(reply.data.plan_id).toEqual(expect.any(String));
    expect(reply.data.config_deprecations).toEqual([expect.objectContaining({ code: "LEGACY_PRESETS_IGNORED", keys: LEGACY_KEYS })]);
    expect(savePlan).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(savePlan.mock.calls[0])).not.toContain("LEGACY_PRESETS_IGNORED");
  });
});
