import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterStreamParser, BuildInvocationInput, CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import {
  PlanPreviewError, buildPlanPreview, suggestRuntimeAlternatives, type PlanPreviewResult, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import { OrchestratorRunner, type RunJobRequest } from "../../src/runtime/runner.js";
import type { AccessDenial, DriverKind, HarnessHealth, StructuredError } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");

function loadConfig(): ConfigSnapshot {
  return new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load();
}

function health(harness: string, fields: Partial<HarnessHealth> = {}): HarnessHealth {
  return {
    harness, driver: harness as DriverKind, enabled: true, installed: true, auth_status: "ready",
    security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: FRESH_DATE.toISOString(), ...fields,
  };
}

const HARNESSES = ["claude", "codex", "dsh", "pi", "antigravity"] as const;
function allHealth(overrides: Partial<Record<string, Partial<HarnessHealth>>> = {}): Record<string, HarnessHealth> {
  return Object.fromEntries(HARNESSES.map((id) => [id, health(id, overrides[id])]));
}

function preview(subtasks: PlanSubtaskInput[], extra: Partial<Parameters<typeof buildPlanPreview>[0]> = {}): PlanPreviewResult {
  return buildPlanPreview({ config: loadConfig(), healthByHarness: allHealth(), subtasks, ...extra });
}

function review(id: string, fields: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput {
  return { id, title: id, task_type: "codebase_qa", mode: "readonly", ...fields };
}

function planError(run: () => unknown): PlanPreviewError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlanPreviewError);
    return error as PlanPreviewError;
  }
  throw new Error("expected buildPlanPreview to throw");
}

describe("capability-aware planner routing", () => {
  let scratch: string;
  let cwd: string;
  let outside: string;

  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), "orch-capability-")));
    cwd = join(scratch, "project");
    outside = join(scratch, "host-logs");
    await mkdir(cwd);
    await mkdir(outside);
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("keeps the preset pick when requires is omitted, and an empty requires changes nothing", () => {
    const plain = preview([review("a"), review("b", { task_type: "architecture" })]);
    const empty = preview([review("a", { requires: {} }), review("b", { task_type: "architecture", requires: {} })]);
    expect(plain.items.map((item) => `${item.harness}/${item.model}`)).toEqual(["claude/claude-opus-5-5", "claude/claude-opus-5-5"]);
    expect(empty.items.map((item) => `${item.harness}/${item.model}/${item.selection_source}`))
      .toEqual(plain.items.map((item) => `${item.harness}/${item.model}/${item.selection_source}`));
    expect(empty.items.every((item) => item.requires === undefined)).toBe(true);
    expect(plain.launchable).toBe(true);
    expect(plain.items[0].execution_envelope).toMatchObject({ read_scope: "cwd_only", shell: "none" });
  });

  it("routes shell: readonly to a harness with an OS-sandboxed readonly shell", () => {
    const plan = preview([review("diag", { requires: { shell: "readonly" } })]);
    const [item] = plan.items;
    expect(["codex", "dsh"]).toContain(item.harness);
    expect(item.execution_envelope).toMatchObject({ shell: "readonly_sandboxed", read_scope: "host_readable" });
    expect(item.requires).toEqual({ shell: "readonly" });
    expect(item.blocked_reason).toBeUndefined();
    expect(plan.launchable).toBe(true);
    expect(plan.blocked_reason).toBeUndefined();
    // The pool only offers capable candidates, so a requires-driven pick needs no "preset cannot serve" explanation.
    expect(item.selection_source).toBe("pool");
    expect(item.warnings.some((warning) => /preset/i.test(warning))).toBe(false);
  });

  it("routes external_read_paths to a host-readable harness and stores the canonical absolute path", () => {
    const plan = preview([review("logs", { requires: { external_read_paths: [outside] } })], { cwd });
    const [item] = plan.items;
    expect(["codex", "dsh"]).toContain(item.harness);
    expect(item.requires).toEqual({ external_read_paths: [outside] });
    expect(plan.launchable).toBe(true);
  });

  it("drops external paths that are inside cwd, reports a note, and then routes like a plain plan", () => {
    const inside = join(cwd, "docs");
    const plan = preview([review("docs", { requires: { external_read_paths: [inside] } })], { cwd });
    expect(plan.items[0].harness).toBe("claude");
    expect(plan.items[0].requires).toBeUndefined();
    expect(plan.warnings.some((warning) => /inside the working directory and was dropped/.test(warning))).toBe(true);
  });

  it("blocks a pinned claude override that cannot satisfy requires without declaring delegation exhausted", () => {
    const plan = preview([review("logs", { override: { harness: "claude" }, requires: { external_read_paths: [outside] } })], { cwd });
    const [item] = plan.items;
    expect(item.harness).toBe("claude");
    expect(plan.launchable).toBe(false);
    expect(plan.blocked_reason).toBe("CAPABILITY_MISMATCH");
    expect(plan.delegation_status).toBe("available");
    expect(plan.blocked_by_harness).toBeUndefined();
    expect(item).toMatchObject({ blocked_reason: "CAPABILITY_MISMATCH", missing_capabilities: ["read_scope: host_readable"] });
    const warning = item.warnings.find((entry) => entry.startsWith("capability_mismatch"));
    expect(warning).toContain("read_scope: host_readable");
    expect(warning).toContain("read_scope cwd_only, shell none");
    expect(warning).toMatch(/Drop the incompatible override/);
    expect(warning).toMatch(/stage copies inside cwd \/ pass excerpts via inputs/);
    expect(warning).toMatch(/ready now: .*codex/);
    expect(plan.warnings.some((entry) => entry.startsWith("#1: capability_mismatch"))).toBe(true);
    // The row still offers capable alternatives to switch to.
    expect(item.alternatives.length).toBeGreaterThan(0);
    expect(item.alternatives.every((alternative) => ["codex", "dsh"].includes(alternative.harness))).toBe(true);
  });

  it("localizes the mismatch warning", () => {
    const plan = preview([review("logs", { override: { harness: "claude" }, requires: { shell: "readonly" } })], { locale: "ru" });
    const warning = plan.items[0].warnings.find((entry) => entry.startsWith("capability_mismatch"));
    expect(warning).toContain("не удовлетворяет requires");
    expect(warning).toContain("shell: readonly");
    expect(warning).toContain("inputs");
  });

  it("flags an explicit model override on a cwd-only harness the same way", () => {
    const plan = preview([review("diag", { override: { model: "claude-opus-5-5" }, requires: { shell: "readonly" } })]);
    expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
  });

  it("reports CAPABILITY_MISMATCH, not DELEGATION_UNAVAILABLE, when no capable harness is ready", () => {
    const unavailable = allHealth({ codex: { installed: false }, dsh: { auth_status: "unauthenticated" } });
    const plan = preview([review("diag", { requires: { shell: "readonly" } })], { healthByHarness: unavailable });
    expect(plan.launchable).toBe(false);
    expect(plan.blocked_reason).toBe("CAPABILITY_MISMATCH");
    expect(plan.delegation_status).toBe("available");
    const warning = plan.items[0].warnings.find((entry) => entry.startsWith("capability_mismatch"));
    expect(warning).toContain("none is enabled, ready, not excluded and off cooldown right now");
  });

  it("reports CAPABILITY_MISMATCH when the capable harnesses are excluded or disabled", () => {
    const plan = preview([review("diag", { requires: { shell: "readonly" } })], { excludeHarnesses: ["codex", "dsh"] });
    expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
  });

  it("lets DELEGATION_UNAVAILABLE win when every model is blocked", () => {
    const config = loadConfig();
    const blocked = Object.fromEntries(Object.keys(config.harnesses).map((id) => [id, health(id, { installed: false })]));
    const error = planError(() => preview([review("diag", { requires: { shell: "readonly" } })], { healthByHarness: blocked }));
    expect(error.structured.code).toBe("DELEGATION_UNAVAILABLE");
  });

  it("propagates requires to every shard", () => {
    const plan = preview([review("scan", { shards: 3, requires: { shell: "readonly" } })]);
    expect(plan.items).toHaveLength(3);
    for (const item of plan.items) {
      expect(["codex", "dsh"]).toContain(item.harness);
      expect(item.requires).toEqual({ shell: "readonly" });
    }
  });

  it("keeps the vendor-diversity warning of a consultation when only one vendor is capable", () => {
    const onlyCodex = allHealth({ dsh: { installed: false }, pi: { installed: false } });
    const plan = preview([
      review("arch", { task_type: "architecture", requires: { shell: "readonly" } }),
      review("second", { task_type: "second_opinion", requires: { shell: "readonly" } }),
    ], { healthByHarness: onlyCodex, intent: "design_consult" });
    expect(plan.items.map((item) => item.harness)).toEqual(["codex", "codex"]);
    expect(plan.launchable).toBe(true);
    expect(plan.warnings.some((warning) => /design consultation — all advisors resolve to one vendor/.test(warning))).toBe(true);
  });

  it("filters design_consult alternatives by requires", () => {
    const plan = preview([
      review("arch", { task_type: "architecture", requires: { shell: "readonly" } }),
      review("second", { task_type: "second_opinion", requires: { shell: "readonly" } }),
    ], { intent: "design_consult", host_vendor: "anthropic" });
    for (const item of plan.items) {
      expect(["codex", "dsh"]).toContain(item.harness);
      for (const alternative of item.alternatives) expect(["codex", "dsh"]).toContain(alternative.harness);
    }
  });

  it("filters runtime alternatives by requires", () => {
    const config = loadConfig();
    const common = {
      config, healthByHarness: allHealth(), failedHarness: "codex", failedModel: "gpt-6.2-sol", mode: "readonly" as const,
      failureScope: "harness" as const, errorCode: "RATE_LIMITED" as const,
    };
    const unfiltered = suggestRuntimeAlternatives(common);
    const filtered = suggestRuntimeAlternatives({ ...common, requires: { shell: "readonly" } });
    expect(unfiltered.some((alternative) => alternative.harness === "claude")).toBe(true);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((alternative) => alternative.harness === "dsh")).toBe(true);
    expect(suggestRuntimeAlternatives({ ...common, requires: { read_scope: "cwd_only" } }).every((alternative) =>
      ["claude", "antigravity"].includes(alternative.harness))).toBe(true);
  });

  it("warns about prompt access the cwd-only harness lacks without blocking or rerouting", () => {
    const plan = preview([review("audit", {
      prompt: "Read /var/log/Xorg.0.log.old and run journalctl -b to find the crash.",
      acceptance: ["Explain what `systemctl status gdm` shows."],
    })], { cwd });
    const [item] = plan.items;
    expect(item.harness).toBe("claude");
    expect(plan.launchable).toBe(true);
    expect(item.warnings.some((warning) => /outside the working directory/.test(warning) && /requires/.test(warning))).toBe(true);
    expect(item.warnings.some((warning) => /readonly harness has no shell/.test(warning))).toBe(true);
    expect(plan.warnings.filter((warning) => warning.startsWith("#1:")).length).toBeGreaterThanOrEqual(2);
  });

  it("does not repeat a hint for access that requires already declares, and stays silent on capable harnesses", () => {
    const declared = preview([review("audit", {
      prompt: "Read /var/log/Xorg.0.log and run journalctl -b.", requires: { shell: "readonly", read_scope: "host_readable" },
    })], { cwd });
    expect(declared.items[0].warnings.some((warning) => /outside the working directory|has no shell/.test(warning))).toBe(false);
    const half = preview([review("audit", {
      prompt: "Read /var/log/Xorg.0.log and run journalctl -b.", requires: { shell: "readonly" },
    })], { cwd });
    expect(half.items[0].warnings.some((warning) => /has no shell/.test(warning))).toBe(false);
    const capable = preview([review("audit", { prompt: "Run journalctl -b.", override: { harness: "codex" } })], { cwd });
    expect(capable.items[0].warnings.some((warning) => /has no shell/.test(warning))).toBe(false);
  });

  it("does not scan write rows or plans without a cwd for hints", () => {
    const write = preview([{ id: "w", title: "w", task_type: "implementation", mode: "write", prompt: "Read /var/log/syslog." }], { cwd });
    expect(write.items[0].warnings.some((warning) => /outside the working directory/.test(warning))).toBe(false);
    const noCwd = preview([review("audit", { prompt: "Read /var/log/syslog." })]);
    expect(noCwd.items[0].warnings.some((warning) => /outside the working directory/.test(warning))).toBe(false);
  });

  it("refuses requires on write rows, explicit or by role default, and on tournaments", () => {
    const explicit = planError(() => preview([{ id: "w", title: "w", task_type: "implementation", mode: "write", requires: { shell: "readonly" } }]));
    expect(explicit.structured).toMatchObject({ code: "INVALID_INPUT", retryable: false });
    expect(explicit.message).toMatch(/readonly subtasks only/);
    expect(planError(() => preview([{ id: "w", title: "w", task_type: "implementation", requires: { shell: "readonly" } }])).structured.code)
      .toBe("INVALID_INPUT");
    expect(planError(() => preview([{ id: "t", title: "t", task_type: "implementation", candidates: 2, requires: { shell: "readonly" } }])).structured.code)
      .toBe("INVALID_INPUT");
  });

  it("needs cwd to evaluate external_read_paths and validates the declaration", () => {
    const missingCwd = planError(() => preview([review("a", { requires: { external_read_paths: [outside] } })]));
    expect(missingCwd.structured.code).toBe("INVALID_INPUT");
    expect(missingCwd.message).toMatch(/cwd is required to evaluate requires\.external_read_paths/);
    const relative = planError(() => preview([review("a", { requires: { external_read_paths: ["logs/today"] } })], { cwd }));
    expect(relative.structured.code).toBe("INVALID_INPUT");
    const bad = planError(() => preview([review("a", { requires: { shell: "yes" as never } })], { cwd }));
    expect(bad.structured.code).toBe("INVALID_INPUT");
  });

  it("enforces ORCH_ALLOWED_ROOTS for external paths at preview time", () => {
    const error = planError(() => preview([review("a", { requires: { external_read_paths: [outside] } })], {
      cwd, env: { ORCH_ALLOWED_ROOTS: cwd },
    }));
    expect(error.structured.code).toBe("SANDBOX_POLICY_VIOLATION");
    const allowed = preview([review("a", { requires: { external_read_paths: [outside] } })], { cwd, env: { ORCH_ALLOWED_ROOTS: scratch } });
    expect(allowed.launchable).toBe(true);
  });

  it("resolves a symlinked external path before checking the allowed roots", async () => {
    const link = join(cwd, "escape");
    await symlink(outside, link);
    const error = planError(() => preview([review("a", { requires: { external_read_paths: [link] } })], {
      cwd, env: { ORCH_ALLOWED_ROOTS: cwd },
    }));
    // The link lives inside cwd but resolves outside every allowed root only when the root is narrower than its target.
    expect(error.structured.code).toBe("SANDBOX_POLICY_VIOLATION");
  });

  it("warns, without failing, when an external path does not exist or is sensitive", () => {
    const ghost = join(outside, "does-not-exist.log");
    const plan = preview([review("a", { requires: { external_read_paths: [ghost] } })], { cwd });
    expect(plan.warnings.some((warning) => /does not exist or could not be resolved/.test(warning))).toBe(true);
    expect(plan.launchable).toBe(true);
  });
});

describe("readiness, cooldowns and exclusions in capability routing", () => {
  const cooldown = (harness: string, scope: "harness" | "model" = "harness", model?: string) => ({
    harness, model, scope, code: "RATE_LIMITED" as const, raw_error: "rate limited",
    failed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const requires = { shell: "readonly" as const };

  it("never routes a hard requirement to a capable harness on cooldown", () => {
    const plan = preview([review("diag", { requires })], { runtimeDegradations: [cooldown("codex")] });
    expect(plan.items[0].harness).toBe("dsh");
    expect(plan.launchable).toBe(true);
  });

  it("marks the row and the plan CAPABILITY_MISMATCH, not launchable, when every capable harness is cooling down", () => {
    const plan = preview([review("diag", { requires })], { runtimeDegradations: [cooldown("codex"), cooldown("dsh")] });
    const [item] = plan.items;
    expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
    expect(item).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
    expect(item.warnings.find((entry) => entry.startsWith("capability_mismatch"))).toMatch(/cooldown/);
  });

  it("is not launchable when the capable harness is excluded, unauthenticated or uninstalled", () => {
    const cases: Array<Partial<Parameters<typeof buildPlanPreview>[0]>> = [
      { excludeHarnesses: ["codex", "dsh"] },
      { healthByHarness: allHealth({ codex: { auth_status: "unauthenticated" }, dsh: { installed: false } }) },
    ];
    for (const extra of cases) {
      // An explicit harness override is the caller's pin: it bypasses `exclude_harnesses` and, as without `requires`, only warns about readiness.
      const plan = preview([review("diag", { requires })], extra);
      expect(plan.launchable, JSON.stringify(Object.keys(extra))).toBe(false);
      expect(plan.items[0].launchable).toBe(false);
      expect(plan.blocked_reason).toBe("CAPABILITY_MISMATCH");
    }
  });

  it("keeps a requires-free plan routed exactly as before when a harness cools down", () => {
    const plan = preview([review("a")], { runtimeDegradations: [cooldown("codex")] });
    expect(plan.items[0].harness).toBe("claude");
    expect(plan.items[0].launchable).toBeUndefined();
  });

  it("filters cooled-down alternatives out of design_consult and runtime suggestions", () => {
    const config = loadConfig();
    const suggestions = suggestRuntimeAlternatives({
      config, healthByHarness: allHealth(), failedHarness: "claude", failedModel: "claude-opus-5-5", mode: "readonly",
      failureScope: "harness", errorCode: "RATE_LIMITED", requires, runtimeDegradations: [cooldown("codex")],
    });
    expect(suggestions.every((alternative) => alternative.harness !== "codex")).toBe(true);
    expect(suggestions.length).toBeGreaterThan(0);
  });
});

describe("worktree readers keep absolute external paths", () => {
  let scratch: string;
  let cwd: string;
  let other: string;
  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), "orch-capability-wt-")));
    cwd = join(scratch, "project");
    other = join(scratch, "other");
    await mkdir(cwd);
    await mkdir(join(cwd, "docs"));
    await mkdir(other);
  });
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("drops an inside-cwd path for a shared reader but keeps it for isolation: worktree and for a cwd_from reader", () => {
    const inside = join(cwd, "docs");
    const shared = preview([review("shared", { requires: { external_read_paths: [inside] } })], { cwd });
    expect(shared.items[0].requires).toBeUndefined();
    const isolated = preview([review("iso", { isolation: "worktree", requires: { external_read_paths: [inside] } })], { cwd });
    expect(isolated.items[0].requires).toEqual({ external_read_paths: [inside] });
    expect(isolated.items[0].harness).not.toBe("claude");
    const chained = preview([
      { id: "make", title: "make", task_type: "implementation", mode: "write", isolation: "worktree" },
      review("read", { cwd_from: "make", depends_on: ["make"], requires: { external_read_paths: [inside] } }),
    ], { cwd });
    expect(chained.items.find((item) => item.id === "read")?.requires).toEqual({ external_read_paths: [inside] });
  });

  it("still routes an outside path the same way for every isolation", () => {
    for (const isolation of ["shared", "worktree"] as const) {
      const plan = preview([review("r", { isolation, requires: { external_read_paths: [other] } })], { cwd });
      expect(plan.items[0].requires).toEqual({ external_read_paths: [other] });
    }
  });
});

describe("prompt hints are warnings tied to what requires covers", () => {
  const cwd = join(tmpdir(), "orch-hints-project");
  const hintWarnings = (item: PlanPreviewResult["items"][number]) => item.warnings.filter((warning) => /outside the working directory|has no shell/.test(warning));

  it("keeps the outside-path hint when requires only grants a shell, and the shell hint when requires only grants paths", () => {
    const prompt = "Read /var/log/syslog and run `journalctl -b`.";
    const shellOnly = preview([review("a", { prompt, requires: { shell: "readonly" } })], { cwd });
    expect(hintWarnings(shellOnly.items[0])).toHaveLength(0);
    // The planner routed to a host-readable shell harness, so neither hint applies; pin a cwd-only harness to see them stay.
    const pinned = preview([review("b", { prompt, override: { harness: "claude" }, requires: { shell: "none" } })], { cwd });
    expect(pinned.items[0].harness).toBe("claude");
    expect(hintWarnings(pinned.items[0])).toHaveLength(2);
  });

  it.each([
    "/usr/share/doc/x", "/srv/data/y.csv", "/mnt/disk/z", "/dev/sda1", "/lib/modules/k",
  ])("flags the standard host root %s on a cwd-only row", (path) => {
    const plan = preview([review("a", { prompt: `Open ${path} please.` })], { cwd });
    expect(hintWarnings(plan.items[0]).some((warning) => warning.includes(path))).toBe(true);
  });

  it("ignores prose that merely names a diagnostic command", () => {
    const plan = preview([review("a", { prompt: "Explain what journalctl is and never run dmesg.", acceptance: ["The summary mentions systemctl."] })], { cwd });
    expect(hintWarnings(plan.items[0])).toEqual([]);
  });
});

describe("workflow requires", () => {
  it("attaches requires only to generated readonly readers", () => {
    const requires = { shell: "readonly" as const };
    const consult = buildPlanPreview({ config: loadConfig(), healthByHarness: allHealth(), workflow: { kind: "design_consult", requires } });
    expect(consult.items.map((item) => item.requires)).toEqual([requires, requires]);
    const ultra = buildPlanPreview({ config: loadConfig(), healthByHarness: allHealth(), workflow: { kind: "ultraplan", explorers: 3, requires } });
    const byId = Object.fromEntries(ultra.items.map((item) => [item.id, item]));
    expect(byId.explore_1.requires).toEqual(requires);
    expect(byId.explore_3.requires).toEqual(requires);
    expect(byId.critic_synthesis.requires).toBeUndefined();
  });

  it.each(["two_stage_review", "spec_driven", "tournament"] as const)("rejects workflow.requires on %s, which has no node to receive it", (kind) => {
    const build = () => buildPlanPreview({ config: loadConfig(), healthByHarness: allHealth(), workflow: { kind, requires: { shell: "readonly" } } });
    expect(build).toThrowError(expect.objectContaining({ structured: expect.objectContaining({ code: "INVALID_INPUT" }) }));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Runner: pre-spawn capability gate and post-run access denials
// ---------------------------------------------------------------------------------------------------------------------

describe("runner capability gate and access denials", () => {
  let root: string;
  let outside: string;
  let configManager: ConfigManager;
  let runner: OrchestratorRunner;
  let invocations: BuildInvocationInput[];
  let adapter: CliAdapter;
  let buildInvocation: ReturnType<typeof vi.fn>;
  let denials: AccessDenial[] | undefined;
  let finalSummary: string;
  let cachedHealth: Record<string, HarnessHealth>;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-cap-runner-")));
    outside = await realpath(await mkdtemp(join(tmpdir(), "orch-cap-outside-")));
    invocations = [];
    denials = undefined;
    finalSummary = "done";
    cachedHealth = allHealth();
  });

  afterEach(async () => {
    try {
      await runner?.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  async function configure(env: NodeJS.ProcessEnv = {}): Promise<void> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, "[defaults]\n");
    buildInvocation = vi.fn(async (input: BuildInvocationInput) => {
      invocations.push(input);
      return { command: process.execPath, args: ["-e", "console.log(JSON.stringify('done'))"], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [] };
    });
    adapter = {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      buildInvocation,
      createStreamParser(options) {
        parserOptions.push(options);
        const parser: AdapterStreamParser = {
          pushLine() { /* output is ignored */ },
          finish() {
            return { ok: true, summary: finalSummary, ...(denials ? { accessDenials: denials } : {}) };
          },
        };
        return parser;
      },
    };
    configManager = new ConfigManager({ userPath: configPath });
    runner = new OrchestratorRunner({
      configManager,
      adapterRegistry: {
        get(driver) {
          if (driver === "claude" || driver === "codex" || driver === "dsh") return { ...adapter, driver };
          throw new Error("Unknown mock driver");
        },
        async probeHarness() { throw new Error("No live probe expected"); },
        getCachedHealth: (id) => cachedHealth[id],
      },
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"),
      allowedCwdRoots: [root, outside],
      env,
      terminateGraceMs: 80,
      cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
  }

  const parserOptions: Array<{ cwd?: string; extraSecrets?: readonly string[] } | undefined> = [];
  beforeEach(() => { parserOptions.length = 0; });

  const claudeRun = (extra: Partial<RunJobRequest> = {}): RunJobRequest =>
    ({ cwd: root, prompt: "audit", model: "claude-sonnet-5-5", mode: "readonly", ...extra });

  async function catchStructured(promise: Promise<unknown>): Promise<StructuredError> {
    try {
      await promise;
    } catch (cause) {
      return cause as StructuredError;
    }
    throw new Error("expected the run to be refused");
  }

  it("refuses an unsatisfiable run before any slot, worktree or invocation", async () => {
    await configure();
    const error = await catchStructured(runner.run(claudeRun({ requires: { external_read_paths: [outside] } })));
    expect(error).toMatchObject({
      code: "CAPABILITY_MISMATCH", retryable: false, failure_scope: "harness", safe_to_reroute: true,
      details: { missing: ["read_scope: host_readable"], driver: "claude", harness: "claude",
        execution_envelope: { read_scope: "cwd_only", shell: "none" } },
    });
    expect(buildInvocation).not.toHaveBeenCalled();
    expect(parserOptions).toHaveLength(0);
    expect(runner.listJobs()).toHaveLength(0);
    const alternatives = error.suggested_alternatives ?? [];
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives.every((alternative) => ["codex", "dsh"].includes(alternative.harness))).toBe(true);
  });

  it("refuses shell: readonly on a no-shell harness and accepts it on a sandboxed one", async () => {
    await configure();
    const refused = await catchStructured(runner.run(claudeRun({ requires: { shell: "readonly" } })));
    expect(refused.code).toBe("CAPABILITY_MISMATCH");
    expect(buildInvocation).not.toHaveBeenCalled();
    const job = await runner.run(claudeRun({ model: "gpt-6.2-sol", requires: { shell: "readonly", external_read_paths: [outside] } }));
    expect(job).toMatchObject({ status: "completed", harness: "codex", requires: { shell: "readonly", external_read_paths: [outside] } });
    expect(buildInvocation).toHaveBeenCalledTimes(1);
  });

  it("lets requires that claude satisfies through", async () => {
    await configure();
    const job = await runner.run(claudeRun({ requires: { read_scope: "cwd_only", shell: "none" } }));
    expect(job.status).toBe("completed");
    expect(job.requires).toEqual({ read_scope: "cwd_only", shell: "none" });
  });

  it("drops external paths inside the working directory instead of refusing them", async () => {
    await configure();
    const inside = join(root, "docs");
    await mkdir(inside);
    const job = await runner.run(claudeRun({ requires: { external_read_paths: [inside] } }));
    expect(job.status).toBe("completed");
    expect(job.requires).toBeUndefined();
  });

  it("enforces the allowed roots on external paths at run time on both codex and claude without advising a harness switch", async () => {
    await configure();
    const stranger = await realpath(await mkdtemp(join(tmpdir(), "orch-cap-stranger-")));
    try {
      const codexError = await catchStructured(runner.run(claudeRun({ model: "gpt-6.2-sol", requires: { external_read_paths: [stranger] } })));
      expect(codexError).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION", retryable: false });
      const claudeError = await catchStructured(runner.run(claudeRun({ model: "claude-sonnet-5-5", requires: { external_read_paths: [stranger] } })));
      expect(claudeError).toMatchObject({ code: "SANDBOX_POLICY_VIOLATION", retryable: false });
      expect(buildInvocation).not.toHaveBeenCalled();
    } finally {
      await rm(stranger, { recursive: true, force: true });
    }
  });

  it("refuses requires on a write run", async () => {
    await configure();
    const error = await catchStructured(runner.run(claudeRun({ mode: "write", requires: { shell: "readonly" } })));
    expect(error).toMatchObject({ code: "INVALID_INPUT", retryable: false });
    expect(buildInvocation).not.toHaveBeenCalled();
  });

  it("rejects a malformed requires with INVALID_INPUT", async () => {
    await configure();
    const error = await catchStructured(runner.run(claudeRun({ requires: { external_read_paths: ["relative/path"] } })));
    expect(error.code).toBe("INVALID_INPUT");
  });

  it("hydrates requires from a saved plan item, refuses a different one, and gates launch=ready with zero spawns", async () => {
    await configure();
    const config = loadConfig();
    const plan = buildPlanPreview({
      config, healthByHarness: allHealth(), cwd: root,
      subtasks: [review("logs", { override: { harness: "claude" }, prompt: "read the logs", requires: { shell: "readonly" } })],
    });
    expect(plan.launchable).toBe(false); // diagnostic only
    // Save it anyway to exercise the runtime gate on a plan that predates the capability check.
    runner.savePlan({ ...plan, launchable: true, cwd: root } as PlanPreviewResult);
    const changed = await catchStructured(runner.run({ plan_id: plan.plan_id, subtask_id: "logs", requires: { shell: "none" } }));
    expect(changed).toMatchObject({ code: "INVALID_INPUT" });
    expect(changed.message).toMatch(/orch_plan_preview/);
    const refused = await catchStructured(runner.run({ plan_id: plan.plan_id, subtask_id: "logs", prompt: "go" }));
    expect(refused.code).toBe("CAPABILITY_MISMATCH");
    const batch = await runner.launchReady(plan.plan_id);
    expect(batch.launched).toHaveLength(0);
    expect(batch.skipped).toEqual([expect.objectContaining({ subtask_id: "logs", reason: expect.stringContaining("requires") })]);
    expect(buildInvocation).not.toHaveBeenCalled();
  });

  it("passes the effective cwd to the stream parser", async () => {
    await configure();
    await runner.run(claudeRun());
    expect(parserOptions[0]?.cwd).toBe(root);
  });

  it("attaches access_denials and remediation, warns on a fail verdict, and never changes the status or cools down the harness", async () => {
    await configure();
    denials = [
      { kind: "outside_cwd", tool: "Read", count: 3, sample_target: "/var/log/Xorg.0.log.old" },
      { kind: "tool_not_allowed", tool: "Bash", count: 1 },
    ];
    finalSummary = JSON.stringify({ items: [], verdict: "fail", summary: "could not read the log" });
    const job = await runner.run(claudeRun({ output: "findings" }));
    expect(job.status).toBe("completed");
    expect(job.error).toBeUndefined();
    expect(job.result?.structured).toMatchObject({ verdict: "fail" });
    expect(job.result?.access_denials).toEqual(denials);
    expect(job.result?.remediation).toMatch(/requires: \{ read_scope: "host_readable" \}/);
    expect(job.result?.remediation).toMatch(/Capable harnesses: .*codex/);
    expect(job.result?.remediation).toMatch(/requires: \{ shell: "readonly" \}/);
    expect(job.warnings).toContain("verdict_may_reflect_access_block: Worker returned verdict 'fail' after tool/access denials; " +
      "inspect result.access_denials and result.remediation before treating this as a substantive audit failure.");
    expect(runner.getRuntimeDegradations()).toEqual([]);
    // The harness stays usable for the next job.
    const next = await runner.run(claudeRun({ prompt: "again" }));
    expect(next.status).toBe("completed");
  });

  it("omits the verdict warning for a passing verdict and the fields for a clean run", async () => {
    await configure();
    denials = [{ kind: "outside_cwd", tool: "Read", count: 1, sample_target: "/etc/hosts" }];
    finalSummary = JSON.stringify({ items: [], verdict: "pass" });
    const passed = await runner.run(claudeRun({ output: "findings" }));
    expect(passed.result?.access_denials).toHaveLength(1);
    expect(passed.warnings.some((warning) => warning.startsWith("verdict_may_reflect_access_block"))).toBe(false);
    denials = undefined;
    const clean = await runner.run(claudeRun({ prompt: "clean" }));
    expect(clean.result?.access_denials).toBeUndefined();
    expect(clean.result?.remediation).toBeUndefined();
  });

  it("warns on verdict contract request_changes and block decisions after access denials without cooldown, and skips approve", async () => {
    await configure();
    denials = [{ kind: "outside_cwd", tool: "Read", count: 1, sample_target: "/var/log/syslog" }];
    for (const decision of ["request_changes", "block"] as const) {
      finalSummary = JSON.stringify({ decision, reasons: ["blocked"], must_fix: [] });
      const job = await runner.run(claudeRun({ output: "verdict", prompt: `review ${decision}` }));
      expect(job.status).toBe("completed");
      expect(job.error).toBeUndefined();
      expect(job.result?.structured).toMatchObject({ decision });
      expect(job.warnings).toContain(
        `verdict_may_reflect_access_block: Worker returned decision '${decision}' after tool/access denials; ` +
        "inspect result.access_denials and result.remediation before treating this as a substantive audit failure.",
      );
      expect(runner.getRuntimeDegradations()).toEqual([]);
    }
    finalSummary = JSON.stringify({ decision: "approve", reasons: ["ok"], must_fix: [] });
    const approved = await runner.run(claudeRun({ output: "verdict", prompt: "review approve" }));
    expect(approved.warnings.some((w) => w.startsWith("verdict_may_reflect_access_block"))).toBe(false);
  });

  it("preserves saved requires on bare continuations with context_id and keeps rerouted parent model / explicit model override", async () => {
    await configure();
    const config = loadConfig();
    const inside = join(root, "inside-file");
    await mkdir(inside, { recursive: true });
    const plan = buildPlanPreview({
      config, healthByHarness: allHealth(), cwd: root,
      subtasks: [
        review("audit", { override: { harness: "claude", model: "claude-sonnet-5-5" }, prompt: "audit", requires: { read_scope: "cwd_only" } }),
        review("sibling", { override: { harness: "codex", model: "gpt-6.2-sol" }, prompt: "sibling", requires: { shell: "readonly" } }),
      ],
    });
    runner.savePlan({ ...plan, cwd: root, context_id: "ctx-1" } as PlanPreviewResult);
    const parent = await runner.run({ plan_id: plan.plan_id, subtask_id: "audit", context_id: "ctx-1" });
    expect(parent.status).toBe("completed");
    expect(parent.context_id).toBe("ctx-1");

    // M4: bare continuation when parent has BOTH plan_id and context_id still enforces saved requires.
    const mutated = await catchStructured(runner.run({ continue_from_job_id: parent.job_id, requires: { shell: "none" } }));
    expect(mutated.code).toBe("INVALID_INPUT");

    // M6: bare continuation allows explicit model switch without assertPlanMatches, while still keeping saved requires.
    const switched = await runner.run({ continue_from_job_id: parent.job_id, model: "claude-opus-5-5", prompt: "follow up" });
    expect(switched.status).toBe("completed");
    expect(switched.model).toBe("claude-opus-5-5");
    expect(switched.requires).toEqual({ read_scope: "cwd_only" });

    // M4b: passing a real sibling or unknown subtask_id without plan_id is rejected even when requires is omitted or unchanged.
    for (const badSubtask of ["sibling", "unknown-id"]) {
      const mismatched = await catchStructured(runner.run({ continue_from_job_id: switched.job_id, subtask_id: badSubtask }));
      expect(mismatched.code, badSubtask).toBe("INVALID_INPUT");
      expect(mismatched.message, badSubtask).toContain("subtask_id");
    }

    // Continue the shared subtask into a worktree hop, then evict hop 0, the memory plan cache, AND any persisted ledger file.
    const chained = await runner.run({ continue_from_job_id: switched.job_id, prompt: "chain" });
    expect(chained.status).toBe("completed");
    expect(chained.model).toBe("claude-opus-5-5");
    expect(chained.requires).toEqual({ read_scope: "cwd_only" });
    // Simulate a surviving continuation whose own record had isolation: "worktree" while its saved origin was shared (`keepPathsInsideCwd: false`).
    const chainedState = (runner as unknown as { jobs: Map<string, { record: { isolation: string } }> }).jobs.get(chained.job_id)!;
    chainedState.record.isolation = "worktree";
    // Drain background plan-ledger writes first so removing the file cannot race an in-flight persist.
    await runner.getPersistedPlan(plan.plan_id);
    (runner as unknown as { jobs: Map<string, unknown> }).jobs.delete(parent.job_id);
    (runner as unknown as { plans: Map<string, unknown> }).plans.delete(plan.plan_id);
    await rm(join(root, "runs", "plans", `${plan.plan_id}.json`), { force: true });
    expect(await runner.getPersistedPlan(plan.plan_id)).toBeUndefined();

    const hop2Mutated = await catchStructured(runner.run({ continue_from_job_id: chained.job_id, requires: { shell: "none" } }));
    expect(hop2Mutated.code).toBe("INVALID_INPUT");
    // M4a: synthetic fallback preserves explicit keepPathsInsideCwd: false (from the shared origin) instead of parent's worktree isolation,
    // so an equivalent inside-cwd path in echoed requires still passes validation.
    const hop2Equivalent = await runner.run({
      continue_from_job_id: chained.job_id, isolation: "shared", prompt: "hop2-eq",
      requires: { read_scope: "cwd_only", external_read_paths: [inside] },
    });
    expect(hop2Equivalent.status).toBe("completed");
    expect(hop2Equivalent.model).toBe("claude-opus-5-5");
    expect(hop2Equivalent.requires).toEqual({ read_scope: "cwd_only" });
  });

  it("retains cwd_from normalization context on evicted-plan replay for shared readers", async () => {
    await configure();
    const inside = join(root, "docs");
    await mkdir(inside, { recursive: true });
    // Simulate a saved plan where a shared cwd_from reader kept `inside` in planRequires (since its effective checkout is an upstream worktree).
    runner.savePlan({
      plan_id: "plan-cwd-from", cwd: root,
      items: [{
        id: "reader", title: "reader", task_type: "review", mode: "readonly", isolation: "shared",
        harness: "codex", model: "gpt-6.2-sol", effort: "low", cwd_from: "producer",
        requires: { external_read_paths: [inside] }, prompt: "read",
      }],
    });
    // Record an already-admitted job and evict the plan from memory so replayOfEvictedPlan handles the retry.
    const fakeState = {
      record: {
        job_id: "job-reader-1", status: "completed", plan_id: "plan-cwd-from", subtask_id: "reader",
        isolation: "shared", cwd: root, requires: { external_read_paths: [inside] },
      },
      admission: Promise.resolve(), done: Promise.resolve(),
    };
    (runner as unknown as { jobs: Map<string, unknown> }).jobs.set("job-reader-1", fakeState);
    (runner as unknown as { requests: Map<string, unknown> }).requests.set("evict-cwd-from-1", {
      jobId: "job-reader-1", fingerprint: "fp", planRequires: { external_read_paths: [inside] }, planKeepPathsInsideCwd: true,
    });
    (runner as unknown as { plans: Map<string, unknown> }).plans.delete("plan-cwd-from");

    const replayed = await runner.run({
      plan_id: "plan-cwd-from", subtask_id: "reader", client_request_id: "evict-cwd-from-1",
      requires: { external_read_paths: [inside, `${inside}/`] },
    });
    expect(replayed.job_id).toBe("job-reader-1");
  });

  describe("remediation advice never names a harness the job cannot use", () => {
    const bothDenials: AccessDenial[] = [
      { kind: "outside_cwd", tool: "Read", count: 1, sample_target: "/var/log/syslog" },
      { kind: "tool_not_allowed", tool: "Bash", count: 1 },
    ];
    const capableOf = (remediation: string | undefined) => (remediation ?? "").match(/Capable harnesses: ([^.]*)\./g) ?? [];

    it("names every capable harness when nothing excludes or cools one down (control)", async () => {
      await configure();
      denials = bothDenials;
      const job = await runner.run(claudeRun());
      expect(job.result?.remediation).toMatch(/Capable harnesses: [^.]*codex/);
      expect(job.result?.remediation).toMatch(/Capable harnesses: [^.]*dsh/);
    });

    it("omits a harness on an active cooldown", async () => {
      await configure();
      denials = bothDenials;
      const failedAt = new Date();
      (runner as unknown as { degradations: Map<string, unknown> }).degradations.set(JSON.stringify(["codex"]), {
        harness: "codex", code: "RATE_LIMITED", raw_error: "slow down", scope: "harness",
        failed_at: failedAt.toISOString(), expires_at: new Date(failedAt.getTime() + 600_000).toISOString(),
      });
      const job = await runner.run(claudeRun());
      const advice = capableOf(job.result?.remediation).join(" ");
      expect(advice).toContain("dsh");
      expect(advice).not.toContain("codex");
    });

    it("omits a harness the saved plan excludes", async () => {
      await configure();
      denials = bothDenials;
      runner.savePlan({
        plan_id: "excluding", cwd: root, exclude_harnesses: ["dsh"],
        items: [{ harness: "claude", model: "claude-sonnet-5-5", effort: "low", id: "only", mode: "readonly", isolation: "shared", prompt: "audit" }],
      });
      const job = await runner.run({ plan_id: "excluding", subtask_id: "only" });
      const advice = capableOf(job.result?.remediation).join(" ");
      expect(advice).toContain("codex");
      expect(advice).not.toContain("dsh");
    });

    it("omits a harness whose enabled models are all excluded or on model cooldown", async () => {
      await configure();
      denials = bothDenials;
      const codexModels = Object.entries(configManager.getSnapshot().models)
        .filter(([, model]) => model.enabled && model.harness === "codex")
        .map(([id]) => id);
      runner.savePlan({
        plan_id: "excluding-models", cwd: root, exclude_models: codexModels,
        items: [{ harness: "claude", model: "claude-sonnet-5-5", effort: "low", id: "only", mode: "readonly", isolation: "shared", prompt: "audit" }],
      });
      const excludedJob = await runner.run({ plan_id: "excluding-models", subtask_id: "only" });
      const excludedAdvice = capableOf(excludedJob.result?.remediation).join(" ");
      expect(excludedAdvice).toContain("dsh");
      expect(excludedAdvice).not.toContain("codex");

      const failedAt = new Date();
      for (const modelId of codexModels) {
        (runner as unknown as { degradations: Map<string, unknown> }).degradations.set(JSON.stringify(["codex", modelId]), {
          harness: "codex", model: modelId, code: "RATE_LIMITED", raw_error: "slow down", scope: "model",
          failed_at: failedAt.toISOString(), expires_at: new Date(failedAt.getTime() + 600_000).toISOString(),
        });
      }
      const coolingJob = await runner.run(claudeRun());
      const coolingAdvice = capableOf(coolingJob.result?.remediation).join(" ");
      expect(coolingAdvice).toContain("dsh");
      expect(coolingAdvice).not.toContain("codex");
    });
  });

});

describe("capability routing follow-ups", () => {
  let scratch: string;
  let cwd: string;

  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), "orch-capability-followup-")));
    cwd = join(scratch, "project");
    await mkdir(join(cwd, "docs"), { recursive: true });
  });
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  describe("requirement-bearing explicit override pins respect readiness, exclusions and cooldowns", () => {
    const pinned = () => review("diag", { override: { harness: "codex" }, requires: { shell: "readonly" } });
    const expectBlocked = (plan: PlanPreviewResult, reason: RegExp) => {
      const [item] = plan.items;
      expect(item.harness).toBe("codex");
      expect(item).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH" });
      expect(item.missing_capabilities?.join(" ")).toMatch(reason);
      expect(plan).toMatchObject({ launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" });
    };

    it("keeps a capable, ready pin launchable", () => {
      const [item] = preview([pinned()]).items;
      expect(item).toMatchObject({ harness: "codex", selection_source: "override" });
      expect(item.launchable).toBeUndefined();
    });

    it("blocks a capable pin whose harness is uninstalled or unauthenticated", () => {
      expectBlocked(preview([pinned()], { healthByHarness: allHealth({ codex: { installed: false } }) }), /not installed or not authenticated/);
      expectBlocked(preview([pinned()], { healthByHarness: allHealth({ codex: { auth_status: "unauthenticated" } }) }), /not installed or not authenticated/);
    });

    it("blocks a capable pin whose harness the plan excludes or that is cooling down", () => {
      expectBlocked(preview([pinned()], { excludeHarnesses: ["codex"] }), /excluded/);
      const cooldown = {
        harness: "codex", code: "RATE_LIMITED", raw_error: "slow down", scope: "harness" as const,
        failed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(),
      };
      expectBlocked(preview([pinned()], { runtimeDegradations: [cooldown] }), /on cooldown until/);
    });

    it("leaves a pin without requires exactly as before", () => {
      const plan = preview([review("plain", { override: { harness: "codex" } })], { healthByHarness: allHealth({ codex: { installed: false } }) });
      expect(plan.items[0].launchable).toBeUndefined();
    });
  });

  it("keeps a source-checkout path only for the generated shard a cwd_from reader names, while sibling shared shards drop it", () => {
    const inside = join(cwd, "docs");
    // The reader names one generated shard (`gen#1`), so only `gen#1` (forced into a worktree) and `read` (cwd_from `gen#1`)
    // keep the source-checkout path; `gen#2` runs in the shared checkout and drops the cwd-local path.
    const plan = preview([
      review("gen", { shards: 2, requires: { external_read_paths: [inside] } }),
      review("read", { cwd_from: "gen#1", depends_on: ["gen#1"], requires: { external_read_paths: [inside] } }),
    ], { cwd });
    expect(plan.items.map((item) => item.id)).toEqual(["gen#1", "gen#2", "read"]);
    const [gen1, gen2, read] = plan.items;
    expect(gen1.isolation).toBe("worktree");
    expect(gen1.requires).toEqual({ external_read_paths: [inside] });
    expect(gen1.harness).not.toBe("claude");
    expect(gen2.isolation).toBe("shared");
    expect(gen2.requires).toBeUndefined();
    expect(read.requires).toEqual({ external_read_paths: [inside] });
    expect(read.harness).not.toBe("claude");
    // A producer nobody reads from, in a shared checkout, still drops the path: `docs` is inside its working directory.
    const loner = preview([review("gen", { shards: 2, requires: { external_read_paths: [inside] } })], { cwd });
    for (const item of loner.items) expect(item.requires).toBeUndefined();
  });
});
