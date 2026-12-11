import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ts from "typescript";
import {
  CODEX_MULTI_AGENT_NOTICE_ID, CodexAdapter, codexConfigNoticeHealth, codexSupportsAgentsEnabled, codexVersionBelow, isCodexConfigNotice,
  nativeSubagentArgs, parseCodexVersion, parseCodexVersionFull, resetCodexConfigNotices,
} from "../../src/adapters/codex.js";
import { classifiedFailure, contentRefusalKind, looksLikeContentRefusal, looksLikeModelUnsupported } from "../../src/adapters/probe-utils.js";
import type { BuildInvocationInput, FinishParseInput, NativeSubagentsControl } from "../../src/adapters/types.js";
import { codexMigrationHints } from "../../src/cli/doctor.js";
import { clearCliLimitsCache, discoverCliLimits, emptyCliLimits } from "../../src/config/cli-limits.js";
import { resolveConfig } from "../../src/config/resolver.js";
import { buildNativeSubagentsControl, resolveHarnessConcurrency } from "../../src/runtime/concurrency.js";
import { CatalogSchema, DefaultsSchema, NativeSubagentPolicySchema, type Catalog, type HarnessConfig } from "../../src/config/schema.js";
import type { ErrorCode } from "../../src/types.js";

function finishInput(overrides: Partial<FinishParseInput> = {}): FinishParseInput {
  return { exitCode: 1, signal: null, stderrTail: "", stdoutTruncated: false, oversizedLinesDropped: 0, ...overrides };
}

function failureOf(text: string, input: Partial<FinishParseInput> = {}) {
  return classifiedFailure("Codex", finishInput(input), text, "NON_ZERO_EXIT").error;
}

// ---------------------------------------------------------------------------
// CONTENT_REFUSAL classification
// ---------------------------------------------------------------------------

/** Opening paragraph shared by all four production Codex cyber-refusal diagnostics (job ids are the prefixes). */
const CYBER_REFUSAL_OPENING =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. " +
  "Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier, and note that some " +
  "cybersecurity requests are still limited, even when Daybreak is on.";
const COLLAB_SPAWN_WRAPPER =
  "2026-11-30T11:46:52.594369Z ERROR codex_core::tools::router: error=collab spawn failed: Fatal error: failed to load model context " +
  "for thread 01a22c47-44b6-73c1-a644-52df49423a54: invalid thread-store request: no rollout found for thread id " +
  "01a22c47-44b6-73c1-a644-52df49423a54";
const WEBSOCKET_LINE_SUFFIX = ".294494Z ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown";
/** The stored 293e0f61 diagnostic: the same Responses WebSocket error on 13 lines, timestamped 15:46:47 through 15:47:00. */
const WEBSOCKET_TIMESTAMPS = [
  "15:46:47", "15:46:48", "15:46:49", "15:46:50", "15:46:51", "15:46:52", "15:46:53",
  "15:46:54", "15:46:55", "15:46:56", "15:46:57", "15:46:58", "15:47:00",
];
const WEBSOCKET_NOISE = WEBSOCKET_TIMESTAMPS.map((time) => `2026-11-30T${time}${WEBSOCKET_LINE_SUFFIX}`).join("\n");

const CODEX_REFUSAL_FIXTURES: ReadonlyArray<[string, string]> = [
  ["530d4217 collab spawn failed wrapper", `${CYBER_REFUSAL_OPENING}\n${COLLAB_SPAWN_WRAPPER}`],
  ["293e0f61 responses websocket noise", `${CYBER_REFUSAL_OPENING}\n${WEBSOCKET_NOISE}`],
  ["fd121170 opening paragraph", CYBER_REFUSAL_OPENING],
  ["656c53ac opening paragraph", CYBER_REFUSAL_OPENING],
];

describe("CONTENT_REFUSAL classification", () => {
  it.each(CODEX_REFUSAL_FIXTURES)("classifies the %s as a job-scoped, non-retryable refusal", (_name, text) => {
    expect(looksLikeContentRefusal(text)).toBe(true);
    const error = failureOf(text);
    expect(error).toMatchObject({ code: "CONTENT_REFUSAL", failure_scope: "job", retryable: false, retry_same_model: false });
    expect(error?.remediation).toBe("reroute_independent_once");
    expect(error?.details).toMatchObject({ refusal_kind: "cybersecurity" });
    expect(String(error?.details?.hint)).toContain("access_programs.cyber");
    expect(String(error?.details?.hint)).toMatch(/do not retry the identical request/i);
    expect(error?.raw_error).toContain("flagged for possible cybersecurity risk");
  });

  it("keeps the stored 293e0f61 websocket block at 13 identical lines", () => {
    const lines = WEBSOCKET_NOISE.split("\n");
    expect(lines).toHaveLength(13);
    expect(lines[0]).toContain("T15:46:47");
    expect(lines[12]).toContain("T15:47:00");
    expect(new Set(lines.map((line) => line.slice(line.indexOf("Z ")))).size).toBe(1);
  });

  it("classifies the refusal wrapper as a refusal even though it also reads like a model error", () => {
    const wrapper = CODEX_REFUSAL_FIXTURES[0][1];
    expect(failureOf(wrapper)?.code).toBe("CONTENT_REFUSAL");
    // Alongside model-error wording the refusal class still goes first; without that ordering this would be MODEL_UNSUPPORTED.
    const withModelError = `HTTP 403 model x not found\n${wrapper}`;
    expect(looksLikeModelUnsupported(withModelError)).toBe(true);
    expect(failureOf(withModelError)?.code).toBe("CONTENT_REFUSAL");
  });

  it("finds the refusal in stderr when the reported message is empty", () => {
    expect(failureOf("", { stderrTail: CODEX_REFUSAL_FIXTURES[0][1] })?.code).toBe("CONTENT_REFUSAL");
  });

  it.each([
    ['{"stop_reason": "refusal"}', "content_policy"],
    ["finished with stop_reason=refusal", "content_policy"],
    ["The request was blocked by our safety policy.", "content_policy"],
    ["content flagged by content classifier", "content_policy"],
  ])("labels %j as %s", (text, kind) => {
    expect(looksLikeContentRefusal(text)).toBe(true);
    expect(contentRefusalKind(text)).toBe(kind);
    const error = failureOf(text);
    expect(error).toMatchObject({ code: "CONTENT_REFUSAL" });
    expect(error?.details).toMatchObject({ refusal_kind: kind });
    expect(String(error?.details?.hint)).not.toContain("access_programs.cyber");
  });

  it.each([
    "connect ECONNREFUSED 127.0.0.1:8080",
    "The request was refused",
    "policy file not found at /etc/policy.json",
    "Permission refused by policy",
    "stop_reason: end_turn",
    "request blocked by the firewall",
    "flagged for review",
    "this is a cybersecurity textbook chapter",
    "HTTP 401 Unauthorized: access_programs.cyber_status is not available for this account",
    "HTTP 429 too many requests; response had stop_reason=refusal_pending",
    '{"stop_reason":"refusal_pending"}',
    "access_programs.cyber is set to tier 2",
    "HTTP 429 too many requests; response had stop_reason=refusal-pending",
    "stop_reason=refusal-pending",
    "HTTP 401 Unauthorized: cybersecurity access was blocked by your account tier (access_programs.cyber)",
    "HTTP 401: cybersecurity access blocked for this account tier; access_programs.cyber is not enabled",
  ])("does not read %j as a content refusal", (text) => {
    expect(looksLikeContentRefusal(text)).toBe(false);
  });

  it("keeps an HTTP 401 that mentions access_programs.cyber_status as an auth failure", () => {
    expect(failureOf("HTTP 401 Unauthorized: access_programs.cyber_status is not available for this account")?.code).toBe("AUTH_REQUIRED");
  });

  it("keeps an HTTP 401 about cybersecurity access blocked by the account tier as an auth failure", () => {
    expect(failureOf("HTTP 401 Unauthorized: cybersecurity access was blocked by your account tier (access_programs.cyber)")?.code).toBe("AUTH_REQUIRED");
  });

  it("keeps an HTTP 401 account-tier error that repeats the access_programs.cyber advice as an auth failure", () => {
    const text =
      "HTTP 401 Unauthorized: your account tier does not permit cybersecurity access. " +
      "Confirm that the access_programs.cyber parameter is set to the appropriate tier.";
    expect(looksLikeContentRefusal(text)).toBe(false);
    expect(failureOf(text)?.code).toBe("AUTH_REQUIRED");
    for (const [, fixture] of CODEX_REFUSAL_FIXTURES) {
      expect(failureOf(fixture)?.code).toBe("CONTENT_REFUSAL");
    }
  });

  it("keeps an HTTP 429 that mentions stop_reason=refusal-pending as a rate limit", () => {
    expect(failureOf("HTTP 429 too many requests; response had stop_reason=refusal-pending")?.code).toBe("RATE_LIMITED");
  });

  it("never tells the caller to reword or rephrase the request", () => {
    for (const [, text] of CODEX_REFUSAL_FIXTURES) {
      const hint = String(failureOf(text)?.details?.hint);
      expect(hint).toMatch(/do not retry the identical request or rephrase it/i);
      expect(hint).toContain("access_programs.cyber");
      expect(hint).toContain("safe_to_reroute");
      expect(hint).not.toMatch(/reword|try rephras/i);
    }
    const policyHint = String(failureOf("The request was blocked by our safety policy.")?.details?.hint);
    expect(policyHint).toMatch(/do not retry the identical request or rephrase it/i);
    expect(policyHint).not.toMatch(/reworded/i);
  });

  it("keeps an HTTP 429 that mentions stop_reason=refusal_pending as a rate limit", () => {
    expect(failureOf("HTTP 429 too many requests; response had stop_reason=refusal_pending")?.code).toBe("RATE_LIMITED");
  });

  it.each<[string, ErrorCode]>([
    ["HTTP 403 model claude-x not found", "MODEL_UNSUPPORTED"],
    ["error code: model_not_supported", "MODEL_UNSUPPORTED"],
    ["unknown model gpt-x", "MODEL_UNSUPPORTED"],
    ["The model `gpt-x` does not exist", "MODEL_UNSUPPORTED"],
    ["Not logged in. Please run codex login", "AUTH_REQUIRED"],
    ["Windows sandbox setup failed", "SANDBOX_UNAVAILABLE"],
    ["HTTP 429 too many requests", "RATE_LIMITED"],
  ])("keeps the existing class for %j", (text, code) => {
    expect(failureOf(text)?.code).toBe(code);
  });
});

// ---------------------------------------------------------------------------
// Codex stream parser: config notices vs real errors
// ---------------------------------------------------------------------------

/** The notice Codex printed, recorded verbatim from a production log. */
const DEPRECATION_NOTICE =
  "`[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools " +
  "even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.";
const SHORT_DEPRECATION_NOTICE = "[features].multi_agent is deprecated. It still controls the V1 fallback.";

function parse(lines: unknown[], input: Partial<FinishParseInput> = {}) {
  const parser = new CodexAdapter().createStreamParser();
  for (const line of lines) parser.pushLine(JSON.stringify(line));
  return parser.finish(finishInput({ exitCode: 0, ...input }));
}

describe("Codex deprecation notices", () => {
  // The known notice is never a job warning, only a health count; every test here starts as a fresh process would.
  beforeEach(() => resetCodexConfigNotices());

  it("recognizes the exact notice and nothing broader", () => {
    expect(isCodexConfigNotice(DEPRECATION_NOTICE)).toBe(true);
    expect(isCodexConfigNotice(SHORT_DEPRECATION_NOTICE)).toBe(true);
    expect(isCodexConfigNotice(`  ${DEPRECATION_NOTICE.replaceAll("`", "").replace(/ /g, "\n ")}\n`)).toBe(true);
    expect(isCodexConfigNotice("`[features].multi_agent` is deprecated; use `[agents]` instead")).toBe(false);
    expect(isCodexConfigNotice(`${DEPRECATION_NOTICE} The configuration file is no longer supported.`)).toBe(false);
    expect(isCodexConfigNotice(`${SHORT_DEPRECATION_NOTICE} The configuration file is no longer supported.`)).toBe(false);
    expect(isCodexConfigNotice(`Warning: ${DEPRECATION_NOTICE}`)).toBe(false);
    expect(isCodexConfigNotice("HTTP 429 too many requests")).toBe(false);
    expect(isCodexConfigNotice("model gpt-x is deprecated")).toBe(false);
    expect(isCodexConfigNotice("`[features].multi_agent_v2` is deprecated")).toBe(false);
    expect(isCodexConfigNotice(`${DEPRECATION_NOTICE}\nstream disconnected: 429 rate limit`)).toBe(false);
    expect(isCodexConfigNotice("x".repeat(2000) + DEPRECATION_NOTICE)).toBe(false);
  });

  it("keeps the notice out of a healthy run's warnings (even the first job's) and adds no transient-recovery warning", () => {
    const result = parse([
      { type: "thread.started", thread_id: "t1" },
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    expect(result.ok).toBe(true);
    expect(result.warnings).toBeUndefined();
    expect(codexConfigNoticeHealth()).toMatchObject([{ id: CODEX_MULTI_AGENT_NOTICE_ID, occurrences: 1 }]);
  });

  it("still recovers-with-warning for a real transient error next to the notice", () => {
    const result = parse([
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "error", message: "stream disconnected, reconnecting 1/5" },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed" },
    ]);
    expect(result.ok).toBe(true);
    const joined = result.warnings?.join("\n") ?? "";
    expect(joined).not.toContain("Codex config notice");
    expect(joined).toContain("recovered after transient error(s): stream disconnected");
    expect(joined).not.toMatch(/recovered after transient error\(s\):[^\n]*deprecated/);
  });

  it("never hides a real turn.failed 429 behind the notice", () => {
    const result = parse([
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "turn.failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests" } },
    ], { exitCode: 1 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(result.warnings?.join("\n") ?? "").not.toContain("Codex config notice");
    expect(result.error?.raw_error).not.toContain("deprecated");
  });

  it("keeps a failing run with only the notice classified by its real cause, not by the notice", () => {
    const result = parse([{ type: "error", message: DEPRECATION_NOTICE }], { exitCode: 1, stderrTail: "HTTP 429 too many requests" });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("RATE_LIMITED");
  });

  it("never strips an error event that mixes the notice with a real error", () => {
    const rateLimited = `${DEPRECATION_NOTICE} HTTP 429 too many requests`;
    const authFailed = `${DEPRECATION_NOTICE} Not logged in. Please run codex login`;
    expect(isCodexConfigNotice(rateLimited)).toBe(false);
    expect(isCodexConfigNotice(authFailed)).toBe(false);

    const failed429 = parse([{ type: "error", message: rateLimited }], { exitCode: 1 });
    expect(failed429.ok).toBe(false);
    expect(failed429.error?.code).toBe("RATE_LIMITED");
    expect(failed429.warnings?.join("\n") ?? "").not.toContain("Codex config notice");

    const failedAuth = parse([{ type: "error", message: authFailed }], { exitCode: 1 });
    expect(failedAuth.ok).toBe(false);
    expect(failedAuth.error?.code).toBe("AUTH_REQUIRED");

    const recovered = parse([
      { type: "error", message: rateLimited },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed" },
    ]);
    expect(recovered.ok).toBe(true);
    expect(recovered.warnings?.join("\n")).toContain("recovered after transient error(s)");
    expect(recovered.warnings?.join("\n")).toContain("429");
  });

  it("keeps a mixed notice-plus-429 turn.failed as a rate limit", () => {
    const result = parse([{ type: "turn.failed", error: { message: `${DEPRECATION_NOTICE} HTTP 429 too many requests` } }], { exitCode: 1 });
    expect(result.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });

  it("recognizes the notice delivered as a completed error item (the production log shape)", () => {
    const item = { id: "item_0", type: "error", message: DEPRECATION_NOTICE };
    const result = parse([
      { type: "thread.started", thread_id: "t1" },
      { type: "item.completed", item },
      { type: "item.completed", item },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.warnings).toBeUndefined();
    expect(codexConfigNoticeHealth()).toMatchObject([{ id: CODEX_MULTI_AGENT_NOTICE_ID, occurrences: 1 }]);
  });

  it("deduplicates the exact captured notice: two copies give no warning, no transient errors, and one health count", () => {
    const result = parse([
      { type: "item.completed", item: { id: "item_0", type: "error", message: DEPRECATION_NOTICE } },
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.warnings).toBeUndefined();
    expect(codexConfigNoticeHealth()).toMatchObject([{ occurrences: 1 }]);
  });

  it("keeps a completed error item that mixes the notice with a 429 or an auth error as a real error", () => {
    const rateLimited = parse([
      { type: "item.completed", item: { id: "item_0", type: "error", message: `${DEPRECATION_NOTICE} HTTP 429 too many requests` } },
    ], { exitCode: 1 });
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.error?.code).toBe("RATE_LIMITED");
    expect(rateLimited.warnings?.join("\n") ?? "").not.toContain("Codex config notice");

    const unauthenticated = parse([
      { type: "item.completed", item: { id: "item_0", type: "error", message: `${DEPRECATION_NOTICE} Not logged in. Please run codex login` } },
    ], { exitCode: 1 });
    expect(unauthenticated.ok).toBe(false);
    expect(unauthenticated.error?.code).toBe("AUTH_REQUIRED");

    const recovered = parse([
      { type: "item.completed", item: { id: "item_0", type: "error", message: "stream disconnected, reconnecting 1/5" } },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed" },
    ]);
    expect(recovered.ok).toBe(true);
    expect(recovered.warnings?.join("\n")).toContain("recovered after transient error(s): stream disconnected");
  });

  it("does not let a completed error item with the notice turn a failed run into a different failure", () => {
    const result = parse([
      { type: "item.completed", item: { id: "item_0", type: "error", message: DEPRECATION_NOTICE } },
      { type: "turn.failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests" } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("RATE_LIMITED");
    expect(result.error?.raw_error).not.toContain("deprecated");
  });

  it("classifies a cyber refusal delivered as turn.failed", () => {
    const result = parse([
      { type: "turn.failed", error: { message: CODEX_REFUSAL_FIXTURES[0][1] } },
    ], { exitCode: 1 });
    expect(result.error).toMatchObject({ code: "CONTENT_REFUSAL", failure_scope: "job", retryable: false });
  });
});

// ---------------------------------------------------------------------------
// agents.enabled flag with version gate
// ---------------------------------------------------------------------------

const OFF: NativeSubagentsControl = { policy: "off", maxDepth: 0 };

describe("Codex native subagent off-switch", () => {
  it.each([
    ["codex-cli 0.172.0", true], ["0.160.0", true], ["0.160.1", true], ["1.0.0", true], ["0.159.9", false], ["codex-cli 0.99.0", false],
    [undefined, true], ["not a version", true],
  ])("version %j supports agents.enabled: %s", (version, expected) => {
    expect(codexSupportsAgentsEnabled(version)).toBe(expected);
  });

  it("parses the version triple out of a version line", () => {
    expect(parseCodexVersion("codex-cli 0.172.0")).toEqual([0, 172, 0]);
    expect(parseCodexVersion("nothing")).toBeUndefined();
    expect(parseCodexVersionFull("codex-cli 0.160.0-alpha.1")).toEqual({ core: [0, 160, 0], prerelease: "alpha.1" });
  });

  it("orders a prerelease strictly before its release", () => {
    expect(codexVersionBelow("0.160.0-alpha.1", [0, 160, 0])).toBe(true);
    expect(codexVersionBelow("0.160.0", [0, 160, 0])).toBe(false);
    expect(codexVersionBelow("0.160.1-rc.1", [0, 160, 0])).toBe(false);
    expect(codexVersionBelow("0.159.9", [0, 160, 0])).toBe(true);
    expect(codexVersionBelow(undefined, [0, 160, 0])).toBe(false);
    expect(codexSupportsAgentsEnabled("codex-cli 0.160.0-alpha.1")).toBe(false);
    expect(nativeSubagentArgs(OFF, "codex-cli 0.160.0-alpha.1")).toEqual(["-c", "features.multi_agent=false"]);
    expect(nativeSubagentArgs(OFF, "codex-cli 0.160.0")).toEqual(["-c", "agents.enabled=false"]);
  });

  it("uses agents.enabled=false for modern versions and both off-switches for an unknown version", () => {
    // An unprobed version may be an old CLI that predates agents.enabled, so it gets both keys.
    expect(nativeSubagentArgs(OFF)).toEqual(["-c", "agents.enabled=false", "-c", "features.multi_agent=false"]);
    expect(nativeSubagentArgs(OFF, "codex-cli 0.172.0")).toEqual(["-c", "agents.enabled=false"]);
    expect(nativeSubagentArgs({ policy: "cli_limit", maxDepth: 0 }, "0.160.0")).toEqual(["-c", "agents.enabled=false"]);
  });

  it("falls back to features.multi_agent=false only for a version older than 0.160.0", () => {
    expect(nativeSubagentArgs(OFF, "codex-cli 0.150.2")).toEqual(["-c", "features.multi_agent=false"]);
  });

  it("still switches multi_agent_v2 off when the user's config carries it, and adds nothing for a plain depth", () => {
    expect(nativeSubagentArgs({ ...OFF, discoveredKeys: ["features.multi_agent_v2.enabled"] }))
      .toEqual(["-c", "agents.enabled=false", "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2.enabled=false"]);
    expect(nativeSubagentArgs({ policy: "cli_limit", maxDepth: 1 })).toEqual([]);
    expect(nativeSubagentArgs(undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// cli-limits and doctor
// ---------------------------------------------------------------------------

describe("Codex config discovery of agents.enabled", () => {
  let root: string;
  let home: string;
  const codexHarness: HarnessConfig = { driver: "codex", display_name: "codex", binary: "codex", enabled: true };

  beforeEach(async () => {
    clearCliLimitsCache();
    root = await mkdtemp(join(tmpdir(), "orch-v040-"));
    home = join(root, "home");
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(join(root, "project"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const options = () => ({ env: {}, home, cwd: join(root, "project"), platform: "linux" as const, cacheTtlMs: 0, systemRoot: join(root, "system") });
  const writeConfig = (text: string) => writeFile(join(home, ".codex", "config.toml"), text);

  it("reads [agents].enabled = false as disabled by config and records the key", async () => {
    await writeConfig("[agents]\nenabled = false\n");
    const limits = await discoverCliLimits("codex", codexHarness, options());
    expect(limits.native_subagents).toBe("disabled_by_config");
    expect(limits.discovered_keys).toContain("agents.enabled");
    expect(limits.deprecated_keys).toBeUndefined();
  });

  it("lets [agents].enabled win over the legacy [features].multi_agent and flags the legacy key as deprecated", async () => {
    await writeConfig("[features]\nmulti_agent = false\n[agents]\nenabled = true\n");
    const limits = await discoverCliLimits("codex", codexHarness, options());
    expect(limits.native_subagents).toBe("enabled");
    expect(limits.deprecated_keys).toEqual(["features.multi_agent"]);
  });

  it("still honours the legacy key on its own and reports it as deprecated", async () => {
    await writeConfig("[features]\nmulti_agent = false\n");
    const limits = await discoverCliLimits("codex", codexHarness, options());
    expect(limits).toMatchObject({ native_subagents: "disabled_by_config", deprecated_keys: ["features.multi_agent"] });
  });

  it("produces a non-mutating doctor hint only for a Codex harness with the deprecated key", async () => {
    const configPath = join(home, ".codex", "config.toml");
    const original = "[features]\nmulti_agent = true\n";
    await writeConfig(original);
    const limits = await discoverCliLimits("codex", codexHarness, options());
    const hints = codexMigrationHints(
      [{ harness: "codex", driver: "codex" }, { harness: "claude", driver: "claude" }],
      { codex: limits, claude: emptyCliLimits("claude") },
    );
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("[features].multi_agent");
    expect(hints[0]).toContain("[agents]");
    expect(hints[0]).toContain("does not edit");
    expect(hints[0]).toContain(configPath);
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(configPath, "utf8")).toBe(original);

    await writeConfig("[agents]\nenabled = true\n");
    clearCliLimitsCache();
    const clean = await discoverCliLimits("codex", codexHarness, options());
    expect(codexMigrationHints([{ harness: "codex", driver: "codex" }], { codex: clean })).toEqual([]);
    expect(codexMigrationHints([{ harness: "codex", driver: "codex" }], {})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// doctor migration advice depends on the Codex CLI version
// ---------------------------------------------------------------------------

describe("codex migration hints by CLI version", () => {
  const limits = (keys: string[]) => ({ ...emptyCliLimits("codex"), deprecated_keys: ["features.multi_agent"], discovered_keys: keys, config_files: ["/home/u/.codex/config.toml"] });
  const hintFor = (version: string | undefined, keys: string[]) =>
    codexMigrationHints([{ harness: "codex", driver: "codex", version }], { codex: limits(keys) });

  it("tells a CLI older than 0.160.0 to keep the legacy key until it is upgraded", () => {
    const [hint] = hintFor("0.150.2", ["features.multi_agent"]);
    expect(hint).toContain("keep the legacy key");
    expect(hint).toContain("0.160.0");
    expect(hint).not.toContain("Replace it with");
    expect(hintFor("0.160.0-alpha.1", ["features.multi_agent"])[0]).toContain("keep the legacy key");
  });

  it("tells a modern CLI to migrate", () => {
    const [hint] = hintFor("0.172.0", ["features.multi_agent"]);
    expect(hint).toContain("Replace it with `[agents]`");
    expect(hint).toContain("matching the old value");
    expect(hintFor(undefined, ["features.multi_agent"])[0]).toContain("Replace it with");
  });

  it("preserves an existing agents.enabled value when migrating", () => {
    const [hint] = hintFor("0.172.0", ["features.multi_agent", "agents.enabled"]);
    expect(hint).toContain("Remove the legacy key");
    expect(hint).toContain("already takes precedence");
    expect(hint).not.toContain("Replace it with");
  });
});

// ---------------------------------------------------------------------------
// Probed version cache is keyed by binary path
// ---------------------------------------------------------------------------

describe("Codex probed version cache", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-v040-bin-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function fakeCodex(name: string, version: string): Promise<string> {
    const path = join(root, name);
    await writeFile(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli ${version}"; else echo "Logged in using ChatGPT"; fi\n`);
    await chmod(path, 0o755);
    return path;
  }

  function harnessFor(binary: string): HarnessConfig {
    return { driver: "codex", display_name: "codex", binary, enabled: true };
  }

  async function offArgs(harnessId: string, binary: string, jobName: string): Promise<string[]> {
    const jobDir = join(root, jobName);
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    const input: BuildInvocationInput = {
      harnessId, harness: harnessFor(binary), modelId: "test",
      model: {
        display_name: "Test", harness: "codex", cli_model: "demo", tier: "standard", efforts: ["medium", "high"], default_effort: "medium",
        cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [], weaknesses: [], best_for: [], avoid_for: [],
        checked_at: "2026-11-25", enabled: true,
      },
      effort: "high", mode: "write", prompt: "question", cwd: root, jobDir, inheritMcp: false, isGitRepo: true, nativeSubagents: OFF,
    };
    return (await new CodexAdapter().buildInvocation(input)).args;
  }

  it("picks the off-switch per binary even when two binaries share one harness ID", async () => {
    const adapter = new CodexAdapter();
    const oldBinary = await fakeCodex("codex-old", "0.150.2");
    const newBinary = await fakeCodex("codex-new", "0.172.0");
    expect((await adapter.probe("shared-id", harnessFor(oldBinary))).version).toBe("0.150.2");
    expect((await adapter.probe("shared-id", harnessFor(newBinary))).version).toBe("0.172.0");
    const oldArgs = await offArgs("shared-id", oldBinary, "job-old");
    const newArgs = await offArgs("shared-id", newBinary, "job-new");
    expect(oldArgs).toEqual(expect.arrayContaining(["-c", "features.multi_agent=false"]));
    expect(oldArgs).not.toContain("agents.enabled=false");
    expect(newArgs).toEqual(expect.arrayContaining(["-c", "agents.enabled=false"]));
    expect(newArgs).not.toContain("features.multi_agent=false");
  });

  it("forgets a stale version when the same binary is probed again after an upgrade", async () => {
    const adapter = new CodexAdapter();
    const binary = await fakeCodex("codex-upgraded", "0.150.2");
    await adapter.probe("upgraded-id", harnessFor(binary));
    expect(await offArgs("upgraded-id", binary, "job-before")).toEqual(expect.arrayContaining(["features.multi_agent=false"]));
    await fakeCodex("codex-upgraded", "0.172.0");
    await adapter.probe("upgraded-id", harnessFor(binary));
    expect(await offArgs("upgraded-id", binary, "job-after")).toEqual(expect.arrayContaining(["agents.enabled=false"]));
  });

  it("forgets the cached version when a later --version probe of the same binary fails", async () => {
    const adapter = new CodexAdapter();
    const binary = await fakeCodex("codex-broken-later", "0.150.2");
    await adapter.probe("broken-id", harnessFor(binary));
    expect(await offArgs("broken-id", binary, "job-ok")).toEqual(expect.arrayContaining(["features.multi_agent=false"]));
    await writeFile(binary, "#!/bin/sh\nexit 3\n");
    await chmod(binary, 0o755);
    const health = await adapter.probe("broken-id", harnessFor(binary));
    expect(health.note).toContain("--version");
    // The stale 0.150.2 is gone: an unknown version gets both off-switches, not the old-only one.
    const args = await offArgs("broken-id", binary, "job-after-failure");
    expect(args).toEqual(expect.arrayContaining(["-c", "agents.enabled=false", "-c", "features.multi_agent=false"]));
    expect(args.filter((arg) => arg === "agents.enabled=false")).toHaveLength(1);
  });

  it("builds the launch and the version-gated flags from one resolved binary even when PATH changes", async () => {
    const adapter = new CodexAdapter();
    const oldDir = join(root, "bin-old");
    const newDir = join(root, "bin-new");
    await mkdir(oldDir);
    await mkdir(newDir);
    for (const [dir, version] of [[oldDir, "0.150.2"], [newDir, "0.172.0"]] as const) {
      const path = join(dir, "codex");
      await writeFile(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli ${version}"; fi\n`);
      await chmod(path, 0o755);
    }
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = oldDir;
      await adapter.probe("path-id", harnessFor("codex"));
      process.env.PATH = newDir;
      await adapter.probe("path-id", harnessFor("codex"));
      process.env.PATH = oldDir;
      const jobDir = join(root, "job-path");
      await mkdir(jobDir, { recursive: true, mode: 0o700 });
      const built = await adapter.buildInvocation({
        harnessId: "path-id", harness: harnessFor("codex"), modelId: "test",
        model: {
          display_name: "Test", harness: "codex", cli_model: "demo", tier: "standard", efforts: ["medium", "high"], default_effort: "medium",
          cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [], weaknesses: [], best_for: [], avoid_for: [],
          checked_at: "2026-11-25", enabled: true,
        },
        effort: "high", mode: "write", prompt: "question", cwd: root, jobDir, inheritMcp: false, isGitRepo: true, nativeSubagents: OFF,
      });
      // The command that is launched is the 0.150.2 binary, so the flag must be that version's, not the other binary's.
      expect(built.command).toBe(join(oldDir, "codex"));
      expect(built.args).toEqual(expect.arrayContaining(["-c", "features.multi_agent=false"]));
      expect(built.args).not.toContain("agents.enabled=false");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("treats a prerelease of 0.160.0 as older than the release", async () => {
    const adapter = new CodexAdapter();
    const binary = await fakeCodex("codex-alpha", "0.160.0-alpha.1");
    expect((await adapter.probe("alpha-id", harnessFor(binary))).version).toBe("0.160.0-alpha.1");
    expect(await offArgs("alpha-id", binary, "job-alpha")).toEqual(expect.arrayContaining(["features.multi_agent=false"]));
  });

  it("keeps working past the cache bound (the oldest binaries are forgotten, never a crash)", async () => {
    const adapter = new CodexAdapter();
    const binaries: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const binary = await fakeCodex(`codex-bulk-${index}`, "0.150.2");
      binaries.push(binary);
      await adapter.probe(`bulk-${index}`, harnessFor(binary));
    }
    // The newest binary is still remembered as old; the oldest was evicted and falls back to the modern flag.
    expect(await offArgs("bulk-39", binaries[39], "job-newest")).toEqual(expect.arrayContaining(["features.multi_agent=false"]));
    expect(await offArgs("bulk-0", binaries[0], "job-oldest")).toEqual(expect.arrayContaining(["agents.enabled=false"]));
  }, 30_000);
});

// ---------------------------------------------------------------------------
// agents.enabled = false next to an enabled multi_agent_v2
// ---------------------------------------------------------------------------

describe("multi_agent_v2 precedence over agents.enabled = false", () => {
  let root: string;
  let home: string;
  const codexHarness: HarnessConfig = { driver: "codex", display_name: "codex", binary: "codex", enabled: true };
  const defaults = { max_concurrency: 8, default_harness_concurrency: 5, native_subagents: "cli_limit" as const, native_subagent_depth: 2 };

  beforeEach(async () => {
    clearCliLimitsCache();
    root = await mkdtemp(join(tmpdir(), "orch-v040-v2-"));
    home = join(root, "home");
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(join(root, "project"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const discover = () => discoverCliLimits("codex", codexHarness,
    { env: {}, home, cwd: join(root, "project"), platform: "linux", cacheTtlMs: 0, systemRoot: join(root, "system") });

  it("is not reported as disabled and keeps its depth, so no off-switch is emitted under cli_limit", async () => {
    await writeFile(join(home, ".codex", "config.toml"),
      "[agents]\nenabled = false\n[features.multi_agent_v2]\nenabled = true\nmax_concurrent_threads_per_session = 4\n");
    const limits = await discover();
    expect(limits.native_subagents).toBe("enabled");
    expect(limits.discovered_keys).toEqual(expect.arrayContaining(["agents.enabled", "features.multi_agent_v2.enabled"]));
    const info = resolveHarnessConcurrency({ harnessId: "codex", harness: {}, defaults, cliLimits: limits });
    expect(info.native_subagents).toBe("enabled");
    expect(info.native_max_depth).toBeGreaterThan(0);
    const control = buildNativeSubagentsControl(info, limits, "cli_limit");
    expect(control.maxDepth).toBeGreaterThan(0);
    expect(nativeSubagentArgs(control)).toEqual([]);
  });

  it("keeps v2 active when the legacy agents.max_threads = 0 sits next to agents.enabled = false and an enabled v2", async () => {
    await writeFile(join(home, ".codex", "config.toml"),
      "[agents]\nenabled = false\nmax_threads = 0\n[features.multi_agent_v2]\nenabled = true\n");
    const limits = await discover();
    expect(limits.native_subagents).toBe("enabled");
    const info = resolveHarnessConcurrency({ harnessId: "codex", harness: {}, defaults, cliLimits: limits });
    expect(info.native_subagents).toBe("enabled");
    expect(info.native_max_depth).toBeGreaterThan(0);
    const control = buildNativeSubagentsControl(info, limits, "cli_limit");
    expect(control.maxDepth).toBeGreaterThan(0);
    expect(nativeSubagentArgs(control)).toEqual([]);
    expect(nativeSubagentArgs(control)).not.toContain("features.multi_agent_v2.enabled=false");
  });

  it("still reads agents.enabled = false as disabled when v2 is off or absent", async () => {
    await writeFile(join(home, ".codex", "config.toml"), "[agents]\nenabled = false\n[features.multi_agent_v2]\nenabled = false\n");
    expect((await discover()).native_subagents).toBe("disabled_by_config");
    clearCliLimitsCache();
    await writeFile(join(home, ".codex", "config.toml"), "[agents]\nenabled = false\n");
    expect((await discover()).native_subagents).toBe("disabled_by_config");
  });
});

// ---------------------------------------------------------------------------
// Schema defaults
// ---------------------------------------------------------------------------

describe("v0.4.0 config schema additions", () => {
  it("gives the new defaults keys safe values", () => {
    expect(DefaultsSchema.parse({})).toMatchObject({
      dirty_worktree_snapshot: false, max_review_rounds: 3, max_extensions: 2, worktree_seed: [], native_subagents: "cli_limit",
    });
  });

  it("enforces the bounds of the new defaults", () => {
    expect(DefaultsSchema.safeParse({ max_review_rounds: 0 }).success).toBe(false);
    expect(DefaultsSchema.safeParse({ max_review_rounds: 11 }).success).toBe(false);
    expect(DefaultsSchema.safeParse({ max_extensions: -1 }).success).toBe(false);
    expect(DefaultsSchema.safeParse({ max_extensions: 11 }).success).toBe(false);
    expect(DefaultsSchema.safeParse({ worktree_seed: [""] }).success).toBe(false);
    expect(DefaultsSchema.safeParse({ max_review_rounds: 10, max_extensions: 0, worktree_seed: [".env.example"] }).success).toBe(true);
  });

  it("exports a reusable native subagent policy enum", () => {
    expect(NativeSubagentPolicySchema.options).toEqual(["cli_limit", "off"]);
    expect(NativeSubagentPolicySchema.safeParse("off").success).toBe(true);
    expect(NativeSubagentPolicySchema.safeParse("max").success).toBe(false);
  });

  it("has no presets table and no preset defaults left in the strict catalog schema", () => {
    expect(Object.keys(CatalogSchema.shape)).not.toContain("presets");
    expect(Object.keys(DefaultsSchema.shape)).not.toContain("default_preset");
    expect(Object.keys(DefaultsSchema.shape)).not.toContain("auto_presets");
    // The built-in catalog is strict: only the user-file loader tolerates the retired keys (see legacy-preset-shim.test.ts).
    const preset = { description: "d", roles: { coder: { harness: "codex", model: "m", effort: "high" } } };
    expect(CatalogSchema.safeParse({ schema_version: 1, presets: { balanced: preset } }).success).toBe(false);
    expect(CatalogSchema.safeParse({ schema_version: 1, defaults: { default_preset: "auto" } }).success).toBe(false);
    expect(CatalogSchema.safeParse({ schema_version: 1, defaults: { auto_presets: { fast: "budget" } } }).success).toBe(false);
  });

  it("accepts an optional latency table on the catalog and stays valid without it", () => {
    expect(CatalogSchema.parse({ schema_version: 1 }).latency).toBeUndefined();
    const catalog = CatalogSchema.parse({
      schema_version: 1, latency: { "model-a": { readonly_p50_sec: 20, write_p90_sec: 300 }, "model-b": {} },
    });
    expect(catalog.latency?.["model-a"]).toEqual({ readonly_p50_sec: 20, write_p90_sec: 300 });
    expect(CatalogSchema.safeParse({ schema_version: 1, latency: { x: { p50: 1 } } }).success).toBe(false);
    expect(CatalogSchema.safeParse({ schema_version: 1, latency: { x: { readonly_p50_sec: -1 } } }).success).toBe(false);
  });
});

describe("legacy DefaultsConfig callers and the resolved latency table", () => {
  const legacyKeys = Object.keys(DefaultsSchema.shape).filter((key) =>
    !["dirty_worktree_snapshot", "max_review_rounds", "max_extensions", "worktree_seed", "mcp_allowlist"].includes(key));
  const legacyValues = DefaultsSchema.parse({}) as unknown as Record<string, unknown>;
  const defaultsLiteral = (keys: string[]) => `{ ${keys.map((key) => `${key}: ${JSON.stringify(legacyValues[key])}`).join(", ")} }`;

  /** Type-checks `export const legacy: <typeName> = <literal>` against the real schema module and returns the diagnostics. */
  const diagnosticsFor = (typeName: "DefaultsConfig" | "Catalog", literalText: string): string[] => {
    const schemaModule = join(process.cwd(), "src", "config", "schema.js").replaceAll("\\", "/");
    const dir = join(tmpdir(), `orch-v040-ts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const file = join(dir, "legacy-literal.mts");
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(file, `import type { ${typeName} } from "${schemaModule}";\nexport const legacy: ${typeName} = ${literalText};\n`);
      const program = ts.createProgram([file], {
        strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [],
      });
      return ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("compiles for a hand-built DefaultsConfig without the four v0.4.0 keys, and a missing legacy key still fails", () => {
    expect(diagnosticsFor("DefaultsConfig", defaultsLiteral(legacyKeys))).toEqual([]);
    const negative = diagnosticsFor("DefaultsConfig", defaultsLiteral(legacyKeys.slice(1)));
    expect(negative.length).toBeGreaterThan(0);
    expect(negative.join("\n")).toContain(legacyKeys[0]);
    // Parsed output still carries the four new values.
    expect(DefaultsSchema.parse(legacyValues)).toMatchObject({ dirty_worktree_snapshot: false, max_review_rounds: 3, max_extensions: 2, worktree_seed: [] });
  }, 60_000);

  it("compiles for a hand-built legacy Catalog whose defaults omit the v0.4.0 keys, while CatalogSchema still fills them", () => {
    const catalogLiteral = (defaults: string) => `{ schema_version: 1, defaults: ${defaults}, aliases: {}, harnesses: {}, models: {} }`;
    expect(diagnosticsFor("Catalog", catalogLiteral(defaultsLiteral(legacyKeys)))).toEqual([]);
    const negative = diagnosticsFor("Catalog", catalogLiteral(defaultsLiteral(legacyKeys.slice(1))));
    expect(negative.length).toBeGreaterThan(0);
    expect(negative.join("\n")).toContain(legacyKeys[0]);
    const parsed = CatalogSchema.parse({ schema_version: 1, defaults: legacyValues });
    expect(parsed.defaults).toMatchObject({ dirty_worktree_snapshot: false, max_review_rounds: 3, max_extensions: 2, worktree_seed: [] });
  }, 60_000);

  const catalog = (latency?: Catalog["latency"]): Catalog => ({ ...CatalogSchema.parse({ schema_version: 1 }), ...(latency ? { latency } : {}) }) as Catalog;

  it("keeps the catalog latency table on the resolved config", () => {
    const resolved = resolveConfig(catalog({ "model-a": { readonly_p50_sec: 20 } }));
    expect(resolved.latency).toEqual({ "model-a": { readonly_p50_sec: 20 } });
    expect(resolveConfig(catalog()).latency).toBeUndefined();
  });

  it("merges user latency entries over the catalog and drops invalid ones", () => {
    const resolved = resolveConfig(catalog({ "model-a": { readonly_p50_sec: 20 }, "model-b": { write_p90_sec: 300 } }), {
      latency: { "model-a": { readonly_p50_sec: 25 }, "model-c": { write_p50_sec: 40 }, "model-d": { bogus: 1 }, "model-e": "slow" },
    });
    expect(resolved.latency).toEqual({
      "model-a": { readonly_p50_sec: 25 }, "model-b": { write_p90_sec: 300 }, "model-c": { write_p50_sec: 40 },
    });
    expect(resolveConfig(catalog(), { latency: { "model-a": { readonly_p50_sec: 5 } } }).latency).toEqual({ "model-a": { readonly_p50_sec: 5 } });
  });
});
