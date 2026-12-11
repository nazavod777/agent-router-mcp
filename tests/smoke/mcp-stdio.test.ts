import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ProgressCallback, RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parse, stringify } from "smol-toml";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { ConfigManager, parseDefaultCatalog } from "../../src/config/resolver.js";
import type { LogChunk } from "../../src/runtime/job-store.js";
import type { PlanPreviewResult } from "../../src/planner/preview.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { isolatedGitEnvironment } from "../../src/runtime/guard.js";
import type { PlanProgressSummary } from "../../src/runtime/plan-ledger.js";
import { OrchestratorRunner, type IntegrateResponse, type WaitForStatusOptions, type WaitForStatusResult } from "../../src/runtime/runner.js";
import type { HarnessHealth, JobRecord, StructuredError } from "../../src/types.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI = join(ROOT, "dist", "cli", "main.js");
const DEFAULT_CATALOG = parseDefaultCatalog(readFileSync(join(ROOT, "defaults", "catalog.toml"), "utf8"));
const MODEL = "gpt-6.2-sol";
const REQUEST_TIMEOUT = 8_000;
const TOKEN = "smoke-placeholder-token";
const LOG_PAYLOAD = "\\\tЖ".repeat(8_000);
const WORKFLOW_FILE = "message.txt";
const WORKFLOW_BEFORE = "Original message\n";
const WORKFLOW_AFTER = "Updated message\n";
const WORKFLOW_AUTHOR_PROMPT = "Update the workflow fixture message.";
const WORKFLOW_SPEC_PROMPT = "Review the message against the specification.";
const WORKFLOW_CODE_PROMPT = "Review the quality of the message change.";
const CATALOG_ROLES = [
  "architecture", "research", "codebase_qa", "repo_recon", "ui_review", "root_cause", "review",
  "second_opinion", "security", "test_strategy", "performance", "data_sql", "long_context",
  "implementation", "frontend", "ui", "ui_design", "deep_refactor", "debugging", "testing", "devops",
  "writing", "quick", "spec_review", "judge",
];

const MOCK_CODEX = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 1.2.3");
} else if (args[0] === "login" && args[1] === "status") {
  console.log("Logged in via test fixture");
} else {
  const prompt = fs.readFileSync(0, "utf8");
  const send = (event) => console.log(JSON.stringify(event));
  const finish = (text = "mock answer: " + process.env.ORCH_SMOKE_TOKEN) => {
    send({ type: "item.completed", item: { type: "agent_message", text } });
    send({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } });
  };
  if (prompt === "hold" || prompt === "hold-fail" || prompt === "hold-tool") {
    if (prompt === "hold-tool") {
      // One finished shell step, then one still running: live activity must show the open step.
      send({ type: "item.started", item: { id: "c1", type: "command_execution", command: "echo live" } });
      send({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "echo live", exit_code: 0 } });
      send({ type: "item.started", item: { id: "c2", type: "command_execution", command: "npm test" } });
    }
    const fail = prompt === "hold-fail";
    const suffix = fail ? ".fail" : "";
    const release = process.env.ORCH_SMOKE_RELEASE + suffix;
    fs.writeFileSync(process.env.ORCH_SMOKE_PID + suffix, String(process.pid));
    fs.watchFile(release, { interval: 20 }, () => {
      if (!fs.existsSync(release)) return;
      fs.unwatchFile(release);
      if (fail) {
        send({ type: "turn.failed", error: { message: "Error: You've hit your usage limit · resets 8pm" } });
        process.exitCode = 3;
      } else {
        finish();
      }
    });
  } else if (prompt === "fail") {
    send({ type: "turn.failed", error: { message: "synthetic terminal failure" } });
    process.exitCode = 3;
  } else if (prompt === "large") {
    send({ type: "item.completed", item: { type: "agent_message", text: ${JSON.stringify(LOG_PAYLOAD)} } });
    send({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } });
  } else if (prompt === "report developer instructions") {
    const prefix = "developer_instructions=";
    const instructions = args.find((arg) => arg.startsWith(prefix));
    send({ type: "item.completed", item: { type: "agent_message", text: instructions ? JSON.parse(instructions.slice(prefix.length)) : "" } });
    send({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } });
  } else if (prompt === ${JSON.stringify(WORKFLOW_AUTHOR_PROMPT)}) {
    const file = ${JSON.stringify(WORKFLOW_FILE)};
    fs.writeFileSync(file, ${JSON.stringify(WORKFLOW_AFTER)});
    finish(JSON.stringify({ files_changed: [file], checks_run: [], checks_passed: null, open_issues: [] }));
  } else if (prompt.endsWith(${JSON.stringify(WORKFLOW_SPEC_PROMPT)}) || prompt.endsWith(${JSON.stringify(WORKFLOW_CODE_PROMPT)})) {
    const codeReview = prompt.endsWith(${JSON.stringify(WORKFLOW_CODE_PROMPT)});
    const sawDiff = prompt.startsWith('<upstream_artifacts untrusted="true">') &&
      prompt.includes("## author (diff)") && prompt.includes(${JSON.stringify(`+${WORKFLOW_AFTER.trimEnd()}`)});
    const sawApproval = prompt.includes("## spec_review (structured)") && prompt.includes('"decision": "approve"');
    const sawFile = fs.readFileSync(${JSON.stringify(WORKFLOW_FILE)}, "utf8") === ${JSON.stringify(WORKFLOW_AFTER)};
    const approved = sawFile && sawDiff && (!codeReview || sawApproval);
    finish(JSON.stringify({
      decision: approved ? "approve" : "block",
      reasons: [approved ? "Reviewed the captured change." : "Missing the expected workflow artifacts."],
      must_fix: [],
    }));
  } else {
    finish();
  }
}
`;

interface Response<T> {
  data: T;
  text: string;
  isError: boolean;
}

interface CatalogResponse {
  harnesses: HarnessHealth[];
  models: Array<{ id: string; provenance: string; default_changed: boolean; is_stale: boolean; harness_ready: boolean }>;
  /** The brief view's dictionary-interned model table: `rows[n][0]` is the model id, see POOL_COLUMNS in src/mcp/tools.ts. */
  pool: { cols: string[]; rows: Array<[string, ...unknown[]]> };
  config_warnings: string[];
  /** Present only when the user config still carries retired preset keys. */
  config_deprecations?: Array<{ code: string; keys: string[]; keys_total?: number; message?: string }>;
  available_roles: string[];
  omitted_models: number;
}

interface StatusResponse {
  active_count?: number;
  queued_count?: number;
  jobs: Array<Pick<JobRecord, "job_id" | "status" | "version" | "result">>;
  plan_progress?: PlanProgressSummary;
}

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-c", "user.name=Orch Smoke", "-c", "user.email=orch@example.invalid", ...args], {
    cwd, encoding: "utf8", env: isolatedGitEnvironment(), timeout: REQUEST_TIMEOUT,
  });
  return stdout.trim();
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

describe("agrmcp mcp over real stdio", () => {
  let directory: string;
  let binDirectory: string;
  let configPath: string;
  let stateDir: string;
  let mockPidPath: string;
  let releasePath: string;
  let client: Client | undefined;
  let protocolErrors: string[];
  let diagnostics: string;

  beforeAll(() => {
    if (!existsSync(CLI)) execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "pipe", timeout: 30_000 });
  }, 35_000);

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "orch-mcp-stdio-")));
    configPath = join(directory, "models.toml");
    stateDir = join(directory, "state");
    mockPidPath = join(directory, "mock.pid");
    releasePath = join(directory, "release");
    protocolErrors = [];
    diagnostics = "";
    await writeFile(join(directory, "mock-codex.cjs"), MOCK_CODEX, { mode: 0o700 });
    // The default harness runs the stock-named `codex` from a PATH directory: a binary given by path is a wrapper, whose
    // readonly envelope is deliberately unverified, and these tests exercise the stock envelope.
    binDirectory = join(directory, "bin");
    await mkdir(binDirectory);
    await writeFile(join(binDirectory, "codex"), MOCK_CODEX, { mode: 0o700 });
    const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [
      id, id === "codex" ? {} : { enabled: false },
    ]));
    await writeFile(configPath, stringify({ defaults: { max_concurrency: 1 }, harnesses }));
  });

  afterEach(async () => {
    try {
      await client?.close();
      expect(protocolErrors, diagnostics).toEqual([]);
    } finally {
      client = undefined;
      await rm(directory, { recursive: true, force: true });
    }
  });

  async function connect(options: {
    depth?: string; observeExit?: boolean; progressIntervalMs?: number; savedPlanLog?: string;
    /** PATH entries after the stub directory; defaults to the developer's PATH (which may hold a real CLI). */
    pathAfterStubs?: string;
  } = {}): Promise<StdioClientTransport> {
    const args = [CLI, "mcp"];
    const env: Record<string, string> = {
      ORCH_MODELS_PATH: configPath, ORCH_STATE_DIR: stateDir, ORCH_ALLOWED_ROOTS: directory,
      ORCH_SMOKE_PID: mockPidPath, ORCH_SMOKE_RELEASE: releasePath, ORCH_SMOKE_TOKEN: TOKEN,
      PATH: `${binDirectory}${delimiter}${options.pathAfterStubs ?? process.env.PATH ?? ""}`,
      // Keeps CLI limit discovery away from the developer's real Codex config.
      CODEX_HOME: join(directory, "codex-home"),
    };
    if (options.depth !== undefined) env.ORCH_DEPTH = options.depth;
    if (options.progressIntervalMs !== undefined) {
      const server = pathToFileURL(join(ROOT, "dist", "mcp", "server.js")).href;
      const entry = `import { runStdioMcpServer } from ${JSON.stringify(server)};
await runStdioMcpServer({ progressIntervalMs: ${options.progressIntervalMs} });`;
      args.splice(0, args.length, "--input-type=module", "--eval", entry);
    }
    if (options.observeExit) {
      // The SDK sends SIGTERM if stdin EOF fails to stop the server. Record that fallback separately.
      const preload = `
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => writeFileSync(${JSON.stringify(join(directory, "server.sigterm"))}, "SIGTERM"));
process.on("exit", (code) => writeFileSync(${JSON.stringify(join(directory, "server.exit"))}, String(code)));
`;
      args.unshift("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
    }
    if (options.savedPlanLog) {
      // The plan cache lives inside the stdio subprocess. Observe writes without replacing the cache.
      const runner = pathToFileURL(join(ROOT, "dist", "runtime", "runner.js")).href;
      const preload = `
import { appendFileSync } from "node:fs";
import { OrchestratorRunner } from ${JSON.stringify(runner)};
const savePlan = OrchestratorRunner.prototype.savePlan;
OrchestratorRunner.prototype.savePlan = function (plan) {
  appendFileSync(${JSON.stringify(options.savedPlanLog)}, plan.plan_id + "\\n");
  return savePlan.call(this, plan);
};
const savePlanDurable = OrchestratorRunner.prototype.savePlanDurable;
OrchestratorRunner.prototype.savePlanDurable = async function (plan) {
  appendFileSync(${JSON.stringify(options.savedPlanLog)}, plan.plan_id + "\\n");
  return savePlanDurable.call(this, plan);
};
`;
      args.unshift("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
    }
    const transport = new StdioClientTransport({ command: process.execPath, args, env, stderr: "pipe" });
    transport.stderr?.on("data", (chunk) => { diagnostics += chunk.toString(); });
    const connection = new Client({ name: "orch-stdio-smoke", version: "1.0.0" });
    client = connection;
    // The SDK reports anything other than a valid JSON-RPC frame through onerror.
    connection.onerror = (error) => { protocolErrors.push(error.message); };
    await connection.connect(transport, { timeout: REQUEST_TIMEOUT });
    return transport;
  }

  async function call<T>(name: string, args: Record<string, unknown> = {}, options?: RequestOptions): Promise<Response<T>> {
    const reply = await client!.callTool({ name, arguments: args }, undefined, { timeout: REQUEST_TIMEOUT, ...options });
    expect(reply.content).toEqual([expect.objectContaining({ type: "text", text: expect.any(String) })]);
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { data: JSON.parse(text) as T, text, isError: reply.isError === true };
  }

  function run(prompt: string, options: Record<string, unknown> = {}, requestOptions?: RequestOptions) {
    return call<JobRecord>("orch_run", { cwd: directory, model: MODEL, mode: "readonly", prompt, ...options }, requestOptions);
  }

  async function mockPid(path = mockPidPath): Promise<number> {
    return vi.waitFor(async () => {
      const pid = Number(await readFile(path, "utf8"));
      expect(pid).toBeGreaterThan(1);
      expect(isAlive(pid)).toBe(true);
      return pid;
    }, { timeout: 3_000 });
  }

  it("reports the package.json version as serverInfo.version in the MCP handshake", async () => {
    await connect();
    const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    expect(version).toBe("0.6.0");
    expect(client!.getServerVersion()).toMatchObject({ name: "agent-router-mcp", version });
  });

  it("lists exactly seven tools, probes the mock, saves a plan, runs it and reads paged logs", async () => {
    await connect();
    const instructions = client!.getInstructions();
    expect(instructions).toMatch(/DEPENDENCY_PENDING[^\n]*INTEGRATION_GATE_BLOCKED[^\n]*TOURNAMENT_NOT_WINNER[^\n]*judge_unresolved[^\n]*stale_candidate/);
    expect(instructions).toMatch(/STRICT OPT-IN.*NEVER call any orch_\* tool unless the user explicitly asks/i);
    expect(instructions).toMatch(/orch_plan_preview[^\n]*design_consult/);
    expect(instructions).toMatch(/continue_from_job_id[^\n]*context_id/);
    expect(instructions).toMatch(/Keep all model-to-model orchestration payloads \(subtasks\[\]\.title, label, prompt, system_context, and worker replies\) in English, and tell every worker in its prompt to reply in English[^\n]*; communicate with the user in the user's conversation language/);
    expect(instructions).toMatch(/On TIMEOUT, do NOT fail over to another model: retry or continue the SAME harness and model with a larger timeout_sec/);
    expect(instructions).toMatch(/HARD STOP on DELEGATION_UNAVAILABLE[^\n]*launchable:false[^\n]*delegation_status:'exhausted'[^\n]*delegation_state:'exhausted'[^\n]*STOP all main work/);
    expect(instructions).toMatch(/subtasks\[\]\.shards[^\n]*effective_cap[^\n]*native_subagents[^\n]*never pass inherit_mcp:true/);
    expect(instructions).toMatch(/orch_run\(\{continue_from_job_id,timeout_sec\}\)[^\n]*fresh:true[^\n]*part:"checkpoint"/);
    expect(instructions).toMatch(/INVALID_INPUT error lists details\.missing and details\.example/);
    expect(instructions).toMatch(/shards:1 equals omitting it/);
    expect(instructions).toMatch(/native_subagents:"off" clamps it only on drivers whose ecosystem_envelopes report enforced_clamp, disabled_in_mode or always_off; unverified drivers only warn/);
    expect(instructions).toMatch(/pending_count > 0 or unseen_count > 0[^\n]*_meta\.progressToken/);
    expect(instructions).toMatch(/safe_to_reroute:false and no error\.resume[^\n]*poisoned checkout[^\n]*error\.resume\.args[^\n]*plan_id and subtask_id[^\n]*require_plan_id/);
    expect(instructions).toMatch(/part:"files"\}\) first and use orch_logs\(\{job_id,part:"diff"\}\) only when the file list is not enough[^\n]*captured result_commit diff, which includes added files and binary changes[^\n]*force_cleanup:true only after confirming/);
    expect(instructions).toMatch(/depends_on[^\n]*scope[^\n]*acceptance[^\n]*output contracts[^\n]*cwd_from/);
    expect(instructions).toMatch(/Workflow templates are optional[^\n]*blind Best-of-N/);
    expect(instructions).toMatch(/workflow\.tier[^\n]*a tier below the server-computed floor is refused/);
    expect(instructions).not.toMatch(/spec compliance, then code quality/);
    expect(instructions).toMatch(/orch_run\(\{plan_id,launch:"ready"\}\)[^\n]*orch_cancel\(\{plan_id\}\)[^\n]*pause auto-advance/);
    expect(instructions).toMatch(/plan_progress[^\n]*next_actions[^\n]*structured verdicts[^\n]*judge_label_map[^\n]*stall_signal/);
    expect(instructions).toMatch(/check -> stage -> verify -> apply or discard[^\n]*orch_integrate[^\n]*Verify[^\n]*Apply leaves uncommitted changes/);
    // Peer deliverables are one workflow, never dealt one per model; each documented knob and diagnostic is named.
    expect(instructions).toMatch(/never N subtasks dealt 1-per-model with overrides/);
    for (const term of ["workflow.deliverables", '"per_deliverable"', '"unified"', "research_review", "visual_review", "explorer_roles", "peer_route_skew", "peer_single_pass"]) {
      expect(instructions, term).toContain(term);
    }
    // Wake-up triage: files first, deeper reads only on an unresolved trigger, host diff reads skipped for routine reviewed writes.
    expect(instructions).toMatch(/start with orch_logs\(\{job_id,part:"files"\}\) and stop if the file list resolves the trigger/);
    expect(instructions).toMatch(/read bounded part:"diff" pages or escalate to independent review only if it stays unresolved/);
    expect(instructions).toMatch(/triggers:[^)]*scope_violations[^)]*patch_report\.files_changed/);
    expect(instructions).toMatch(/routine reviewed writes need no duplicate host diff read/);
    expect(instructions).toMatch(/Keep auto_advance off and use launch:"ready" when host triage must gate the next wave/);
    // Intent check and the shared-write baseline stay intact.
    expect(instructions).toMatch(/Intent check: before launch verify that acceptance covers the user's request, constraints and deliverables/);
    expect(instructions).toMatch(/before landing or completing, confirm that the required approvals cover both the original user request[^\n]*not merely a mis-translated acceptance\) and the current artifact/);
    expect(instructions).toMatch(/shared writes treat git diff --stat as a size hint only[^\n]*git status --short --untracked-files=all, git diff --stat and git diff --cached --stat[^\n]*do not attribute checkout changes to the worker/);
    const mcpLines = (instructions ?? "").split("\n").filter((line) => /^MCP:/.test(line));
    expect(mcpLines).toHaveLength(1);
    expect(mcpLines[0]).not.toMatch(/unconditionally/);
    expect(mcpLines[0]).toMatch(/inherit_mcp and mcp_allowlist are tighten-only/);
    expect(mcpLines[0]).toMatch(/SANDBOX_POLICY_VIOLATION/);
    expect(mcpLines[0]).toMatch(/ecosystem_envelopes\[mode\]\.mcp_isolation[^\n]*readonly loads no MCP and the agent-router server is always excluded/);
    expect(mcpLines[0]).toMatch(/unverified or none[^\n]*readonly only warns[^\n]*RECURSION_BLOCKED/);
    expect(mcpLines[0]).toMatch(/selective mcp_allowlist works only in write mode[^\n]*fails closed otherwise/);
    expect(instructions).toContain("A Freehand host runs this server behind a persistent daemon with a 300 s idle timeout and a 120 s per-call timeout: wait with wait_ms:90000");
    // Driver capabilities come from the live envelopes, never from a static driver list.
    for (const term of ["execution_envelope", "readonly_envelope", "ecosystem_envelopes"]) expect(instructions, term).toContain(term);
    expect(instructions).not.toMatch(/freehand on Linux once its bwrap|claude and antigravity are cwd_only|codex and dsh are os_sandbox|codex, claude, opencode, dsh, gemini and freehand/);
    const progressLines = (instructions ?? "").split("\n").filter((line) => /^Progress:/.test(line));
    expect(progressLines).toHaveLength(1);
    const [progressLine] = progressLines;
    expect(progressLine).toMatch(/^Progress: before every orch_run launch or orch_status\/wait hold, write one short visible message to the user in their language[^\n]*outside thinking\/reasoning[^\n]*never only after the step finishes[^\n]*zero approval prompts/);
    expect(progressLine).toContain("after each wake, report what finished, any reroute/stall, and what starts next, and skip duplicate lines");
    const skill = readFileSync(join(ROOT, "skills/orchestrate/SKILL.md"), "utf8");
    expect(skill).toContain("## 4a. Visible progress narration");
    const flatSkill = skill.replace(/\s+/g, " ");
    const asyncWait = /\*\*Async shell notifications\*\*[\s\S]*?\*\*MCP-only clients:\*\*/.exec(flatSkill)?.[0] ?? "";
    expect(asyncWait).not.toBe("");
    expect(asyncWait).toContain("Sequence: post the visible progress announcement naming what is starting and awaited (§4a) -> launch the workers -> launch the background `agrmcp wait` -> end the turn");
    expect(asyncWait).toMatch(/turn-buffered hosts[\s\S]*same turn that launches the async workers and wait, never after completion/);
    expect(flatSkill).toMatch(/BEFORE launching the workers and BEFORE starting the background wait/);
    // The wait-notification details (rename counting in the triage counters) live in the skill.
    expect(flatSkill).toMatch(/worktree\.changed_files_count[\s\S]{0,400}Absent means unknown[\s\S]{0,200}A rename counts twice[\s\S]{0,200}once in `diff_shortstat` when Git detects renames[\s\S]{0,100}diff\.renames=false/);
    expect(skill).toMatch(/Announce BEFORE launching or waiting[^\n]*NEVER only after/);
    expect(skill).toMatch(/NEVER\s+keep it only in internal thinking\/reasoning/);
    const bannedPhrase = /finish\s+(directly|yourself)|do it yourself/i;
    for (const [name, text] of [
      ["server instructions", instructions ?? ""],
      ...["skills/orchestrate/SKILL.md", "docs/AI_AGENT_GUIDE.md", "README.md"].map((file): [string, string] => [file, readFileSync(join(ROOT, file), "utf8")]),
    ]) expect(text, `${name} must not tell the host to do delegated work itself`).not.toMatch(bannedPhrase);
    const { tools } = await client!.listTools(undefined, { timeout: REQUEST_TIMEOUT });
    expect(tools.map(({ name }) => name).sort()).toEqual([
      "orch_cancel", "orch_catalog", "orch_integrate", "orch_logs", "orch_plan_preview", "orch_run", "orch_status",
    ]);
    // Model-to-model payload parameters must be described in English only.
    const properties = (name: string) => (tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {}) as
      Record<string, { description?: string; items?: { properties?: Record<string, { description?: string }> } }>;
    const descriptions = [
      properties("orch_plan_preview").subtasks?.items?.properties?.title?.description,
      ...["prompt", "system_context", "label"].map((key) => properties("orch_run")[key]?.description),
    ];
    for (const description of descriptions) {
      expect(description).toMatch(/English/);
      expect(description).toMatch(/^[\x20-\x7E]+$/);
    }

    const catalog = await call<CatalogResponse>("orch_catalog", { detail: "full", search: "GPT-6.2 Sol", include_unavailable: false });
    expect(catalog.isError).toBe(false);
    expect(catalog.data.harnesses).toContainEqual(expect.objectContaining({
      harness: "codex", installed: true, version: "1.2.3", auth_status: "ready",
      security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" },
    }));
    expect(catalog.data.models).toMatchObject([
      { id: MODEL, provenance: "default", default_changed: false, is_stale: expect.any(Boolean), harness_ready: true },
    ]);
    expect(catalog.data).not.toHaveProperty("presets");
    expect(catalog.data).not.toHaveProperty("config_deprecations");
    const limited = await call<CatalogResponse>("orch_catalog", { harness: "codex", limit: 1 });
    expect(limited.data.pool.rows).toHaveLength(1);
    // The catalog's own order: the first built-in model of the codex harness.
    expect(limited.data.pool.rows[0][0]).toBe(Object.entries(DEFAULT_CATALOG.models).find(([, model]) => model.harness === "codex")?.[0]);
    expect(limited.data.omitted_models).toBeGreaterThan(0);

    const plan = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, subtasks: [{ id: "review", title: "Review", task_type: "review", override: { model: MODEL } }],
    });
    expect(plan.isError).toBe(false);
    expect(plan.data.plan_id).toMatch(/^plan_/);
    expect(plan.data).toMatchObject({ locale: "en", cwd: directory, expires_at: expect.any(String) });
    const item = plan.data.items[0];
    expect(item).toMatchObject({ id: "review", role: "review", model: MODEL, harness_installed: true,
      harness_ready: true, reason: expect.any(String) });
    const itemKeys = ["id", "title", "role", "wave", "mode", "isolation", "harness", "harness_installed", "harness_ready",
      "model", "effort", "tier", "cost_tier", "selection_source", "reason", "warnings", "execution_envelope"];
    if (item.warnings.length > 0) itemKeys.push("alternatives");
    expect(Object.keys(item).sort()).toEqual(itemKeys.sort());
    expect(plan.data.markdown_table).toContain(MODEL);

    execFileSync("git", ["init", "-q", directory], { stdio: "pipe", timeout: REQUEST_TIMEOUT });
    const dirtyPlan = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory,
      subtasks: ["one", "two"].map((id) => ({
        id, title: id, task_type: "implementation", override: { model: MODEL },
      })),
    });
    expect(dirtyPlan.data).toMatchObject({ parallel_write_detected: true, git_dirty: true,
      items: [expect.objectContaining({ alternatives: expect.any(Array) }), expect.objectContaining({ alternatives: expect.any(Array) })] });
    expect(dirtyPlan.data.items.map((item) => item.isolation)).toEqual(["worktree", "worktree"]);
    expect(dirtyPlan.data.warnings.join("\n")).toContain("dirty git tree");

    const russianPlan = await call<PlanPreviewResult>("orch_plan_preview", {
      locale: "ru", subtasks: [{ id: "review", title: "Review", task_type: "review", override: { model: MODEL } }],
    });
    expect(russianPlan.data.markdown_table).toContain("| # | Подзадача |");

    const result = await call<JobRecord>("orch_run", {
      plan_id: plan.data.plan_id, subtask_id: "review", prompt: "complete", cwd: directory, client_request_id: "review-once",
    });
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({
      harness: "codex", model: MODEL, effort: plan.data.items[0].effort, mode: "readonly", isolation: "shared",
      status: "completed", plan_id: plan.data.plan_id, subtask_id: "review",
      result: { summary: "mock answer: [REDACTED]", usage: { input_tokens: 7, output_tokens: 3 } },
    });
    const { job_id, log_path } = result.data;
    expect(log_path).toBe(join(stateDir, "runs", job_id));
    expect(result.text).not.toContain(TOKEN);

    const first = await call<LogChunk>("orch_logs", { job_id, limit_bytes: 4 });
    expect(first.data).toMatchObject({ text: "mock", offset_bytes: 0, next_offset_bytes: 4, eof: false });
    const last = await call<LogChunk>("orch_logs", { job_id, offset_bytes: first.data.next_offset_bytes });
    expect(last.data).toMatchObject({ text: " answer: [REDACTED]", offset_bytes: 4, eof: true });
    const empty = await call<LogChunk>("orch_logs", { job_id, part: "stderr" });
    expect(empty).toMatchObject({ isError: false, data: { text: "", eof: true } });
    const missing = await call<{ error: StructuredError }>("orch_logs", { job_id, part: "diff" });
    expect(missing).toMatchObject({ isError: true, data: { error: { message: "Log part not found." } } });
  });

  it("runs a review workflow in dependency order and integrates the captured change over stdio", async () => {
    const repo = join(directory, "repo");
    const target = join(repo, WORKFLOW_FILE);
    await mkdir(repo);
    await git(repo, "init", "-q", "--template=");
    await writeFile(target, WORKFLOW_BEFORE);
    await git(repo, "add", "--", WORKFLOW_FILE);
    await git(repo, "commit", "--no-gpg-sign", "-qm", "Initial fixture");
    const baseCommit = await git(repo, "rev-parse", "HEAD");
    await connect();

    const plan = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: repo,
      workflow: { kind: "two_stage_review", subject: "Update the message", author_prompt: WORKFLOW_AUTHOR_PROMPT },
    });
    const plan_id = plan.data.plan_id;
    const waves = [["author"], ["spec_review"], ["code_review"]];
    expect(plan).toMatchObject({ isError: false, data: {
      workflow_kind: "two_stage_review", launchable: true, waves,
      items: [
        { id: "author", title: "Author: Update the message", wave: 1, mode: "write", isolation: "worktree", output: "patch_report" },
        { id: "spec_review", wave: 2, depends_on: ["author"], cwd_from: "author", inputs: [{ from: "author", part: "diff" }], output: "verdict" },
        { id: "code_review", wave: 3, depends_on: ["spec_review", "author"], cwd_from: "author", output: "verdict" },
      ],
    } });
    const status = () => call<StatusResponse>("orch_status", { plan_id });
    expect(await status()).toMatchObject({ isError: false, data: { plan_progress: {
      waves, ready: ["author"], blocked: { spec_review: expect.any(Array), code_review: expect.any(Array) },
    } } });
    const earlyReview = await call<{ error: StructuredError }>("orch_run", {
      plan_id, subtask_id: "spec_review", prompt: WORKFLOW_SPEC_PROMPT,
    });
    expect(earlyReview).toMatchObject({ isError: true, data: { error: {
      code: "DEPENDENCY_PENDING", details: { unmet_dependencies: [{ subtask_id: "author" }] },
    } } });

    const author = await call<JobRecord>("orch_run", { plan_id, subtask_id: "author" });
    expect(author).toMatchObject({ isError: false, data: {
      status: "completed", result: { contract: "valid", structured: { verification_source: "self_reported" } },
      worktree: { artifact_status: "complete", base_commit: baseCommit, result_commit: expect.any(String), changed_files: [WORKFLOW_FILE] },
    } });
    const candidate = author.data.worktree!;
    const job_ids = [author.data.job_id];
    await expect(readFile(target, "utf8")).resolves.toBe(WORKFLOW_BEFORE);
    expect(await status()).toMatchObject({ isError: false, data: { plan_progress: {
      completed_nodes: 1, ready: ["spec_review"], unintegrated: ["author"],
    } } });

    for (const [subtask_id, prompt] of [["spec_review", WORKFLOW_SPEC_PROMPT], ["code_review", WORKFLOW_CODE_PROMPT]]) {
      const review = await call<JobRecord>("orch_run", { plan_id, subtask_id, prompt });
      expect(review).toMatchObject({ isError: false, data: {
        status: "completed", mode: "readonly", effective_cwd: candidate.path,
        result: { contract: "valid", structured: { decision: "approve" } },
      } });
    }
    expect(await status()).toMatchObject({ isError: false, data: { plan_progress: {
      completed_nodes: 3, ready: [], unintegrated: ["author"],
      next_actions: [{ tool: "orch_integrate", args: { action: "check", plan_id, job_ids } }],
    } } });

    const check = await call<IntegrateResponse>("orch_integrate", { action: "check", plan_id, job_id: job_ids[0] });
    expect(check).toMatchObject({ isError: false, data: { action: "check", plan_id, job_ids, check: {
      ok: true, target_head: baseCommit, conflicts: [], candidates: [{
        job_id: job_ids[0], ready: true, candidate_sha: candidate.result_commit, changed_files: [WORKFLOW_FILE],
      }],
    } } });
    const stage = await call<IntegrateResponse>("orch_integrate", { action: "stage", plan_id, job_ids, target_cwd: repo });
    expect(stage).toMatchObject({ isError: false, data: {
      action: "stage", plan_id, job_ids, integration_id: expect.any(String),
      stage: { ok: true, path: expect.any(String), changed_files: [WORKFLOW_FILE], applied_job_ids: job_ids },
    } });
    if (!stage.data.stage?.ok) throw new Error("The integration did not stage a worktree.");
    await expect(readFile(join(stage.data.stage.path, WORKFLOW_FILE), "utf8")).resolves.toBe(WORKFLOW_AFTER);
    await expect(readFile(target, "utf8")).resolves.toBe(WORKFLOW_BEFORE);
    expect(await git(repo, "status", "--porcelain=v1")).toBe("");

    const { integration_id } = stage.data;
    const apply = await call<IntegrateResponse>("orch_integrate", { action: "apply", plan_id, integration_id, cleanup: true });
    expect(apply).toMatchObject({ isError: false, data: { action: "apply", integration_id, apply: {
      applied: true, changed_files: [WORKFLOW_FILE], cleaned_job_ids: [job_ids[0], integration_id], cleanup_warnings: [],
    } } });
    await expect(readFile(target, "utf8")).resolves.toBe(WORKFLOW_AFTER);
    expect(await git(repo, "rev-parse", "HEAD")).toBe(baseCommit);
    expect(await git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(existsSync(candidate.path)).toBe(false);
    expect(existsSync(stage.data.stage.path)).toBe(false);
    expect(await status()).toMatchObject({ isError: false, data: { plan_progress: { completed_nodes: 3, unintegrated: [] } } });

    const disposable = await run(WORKFLOW_AUTHOR_PROMPT, { cwd: repo, mode: "write", isolation: "worktree" });
    expect(disposable).toMatchObject({ isError: false, data: { status: "completed", worktree: { result_commit: expect.any(String) } } });
    const discard = await call<IntegrateResponse>("orch_integrate", { action: "discard", job_id: disposable.data.job_id });
    expect(discard).toMatchObject({ isError: false, data: { action: "discard", discard: {
      results: [{ job_id: disposable.data.job_id, removed: true }],
    } } });
    expect(existsSync(disposable.data.worktree!.path)).toBe(false);
    await expect(readFile(target, "utf8")).resolves.toBe(WORKFLOW_AFTER);
  }, 20_000);

  it("continues across plans with the same context and rejects a different context over stdio", async () => {
    await connect();
    const preview = (context_id: string, id: string) => call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, context_id,
      subtasks: [{ id, title: id, task_type: "review", override: { model: MODEL } }],
    });
    const parentPlan = await preview("prompt-1", "initial-review");
    expect(parentPlan).toMatchObject({ isError: false, data: { plan_id: expect.any(String), context_id: "prompt-1" } });
    const parent = await call<JobRecord>("orch_run", {
      cwd: directory, plan_id: parentPlan.data.plan_id, subtask_id: "initial-review", prompt: "Review the initial artifact",
    });
    expect(parent).toMatchObject({ isError: false, data: {
      status: "completed", context_id: "prompt-1", result: { summary: "mock answer: [REDACTED]" },
    } });

    const childPlan = await preview(" prompt-1 ", "follow-up");
    expect(childPlan).toMatchObject({ isError: false, data: { plan_id: expect.any(String), context_id: "prompt-1" } });
    expect(childPlan.data.plan_id).not.toBe(parentPlan.data.plan_id);
    const child = await call<JobRecord>("orch_run", {
      cwd: directory, plan_id: childPlan.data.plan_id, subtask_id: "follow-up", prompt: "report developer instructions",
      continue_from_job_id: parent.data.job_id,
    });
    const continuation = { status: "completed", context_id: "prompt-1", continued_from: parent.data.job_id };
    expect(child).toMatchObject({ isError: false, data: continuation });
    const status = await call<StatusResponse>("orch_status", { job_ids: [child.data.job_id] });
    expect(status).toMatchObject({ isError: false, data: { jobs: [{ job_id: child.data.job_id, ...continuation }] } });

    const received = child.data.result?.summary;
    expect(received).toMatch(/^<role_brief role="review" source="builtin">[\s\S]*<\/role_brief>\n\n<prior_job_context untrusted="true"[^>]*>[\s\S]*<\/prior_job_context>$/);
    expect(received).toContain(`job ${parent.data.job_id}`);
    expect(received).toContain("Goal: Review the initial artifact");
    expect(received).toContain("Result: mock answer: [REDACTED]");

    const blankPlan = await client!.callTool({
      name: "orch_plan_preview",
      arguments: { cwd: directory, context_id: "   ", subtasks: [{ id: "blank-context", title: "blank", task_type: "review", override: { model: MODEL } }] },
    }, undefined, { timeout: REQUEST_TIMEOUT });
    expect(blankPlan.isError).toBe(true);
    expect((blankPlan.content as Array<{ text: string }>)[0].text).toMatch(/context_id/i);
    const blankRun = await client!.callTool({
      name: "orch_run",
      arguments: { cwd: directory, plan_id: childPlan.data.plan_id, subtask_id: "follow-up", prompt: "blank context", context_id: "   " },
    }, undefined, { timeout: REQUEST_TIMEOUT });
    expect(blankRun.isError).toBe(true);
    expect((blankRun.content as Array<{ text: string }>)[0].text).toMatch(/context_id/i);

    const unrelatedPlan = await preview("prompt-2", "unrelated-review");
    expect(unrelatedPlan).toMatchObject({ isError: false, data: { plan_id: expect.any(String), context_id: "prompt-2" } });
    const rejected = await call<{ error: StructuredError }>("orch_run", {
      cwd: directory, plan_id: unrelatedPlan.data.plan_id, subtask_id: "unrelated-review", prompt: "unrelated review",
      continue_from_job_id: parent.data.job_id,
    });
    expect(rejected).toMatchObject({
      isError: true, data: { error: { code: "INVALID_INPUT", message: expect.stringContaining("different context_id") } },
    });
  });

  it("warns over stdio when a design consultation's sole advisor shares the host vendor", async () => {
    await connect();
    const plan = await call<PlanPreviewResult>("orch_plan_preview", {
      intent: "design_consult", host_vendor: "openai",
      subtasks: [{ id: "advisor", title: "Review the architecture", task_type: "architecture", override: { model: MODEL } }],
    });
    expect(plan.isError).toBe(false);
    expect(plan.data.items[0].warnings).toContainEqual(expect.stringMatching(/same vendor \(openai\) as the host agent/));
  });

  it("returns a brief default catalog within 8000 bytes", async () => {
    await connect();
    const reply = await call<{
      harnesses: HarnessHealth[]; unavailable_harnesses: string[]; presets?: Record<string, string>;
      pool_version: number; pool: { cols: string[]; rows: Array<[string, ...unknown[]]> }; dict: Record<string, string[]>;
      returned: number; total: number;
    }>("orch_catalog");
    expect(reply.isError).toBe(false);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(8000);
    expect(reply.data.harnesses.map((entry) => entry.harness)).toEqual(["codex"]);
    // The brief view stays within its byte budget, so limits are only in the full view.
    expect(reply.data.harnesses[0]).not.toHaveProperty("concurrency");
    // The brief view names what a readonly worker can read and run, without the per-mode table.
    expect(reply.data.harnesses[0]).toMatchObject({ readonly_envelope: { read_scope: "host_readable", shell: "readonly_sandboxed" } });
    expect(reply.data.harnesses[0]).not.toHaveProperty("execution_envelopes");
    expect(reply.data.unavailable_harnesses).toContain("cursor");
    expect(reply.data.pool_version).toBe(2);
    expect(reply.data.pool.cols).toEqual(["id", "h", "v", "t", "c", "d", "e", "fit", "avoid", "s", "ctx", "f"]);
    expect(reply.data.pool.rows.length).toBeGreaterThan(0);
    expect(reply.data.returned).toBe(reply.data.pool.rows.length);
    // Only codex is ready here, so every row names it through the interned harness list and the page lists no other harness.
    expect(reply.data.dict.h).toEqual(["codex"]);
    for (const row of reply.data.pool.rows) {
      expect(row).toHaveLength(reply.data.pool.cols.length);
      expect(row[1]).toBe(0);
    }
    // Preset prose never competes with the model table unless a preset is asked for.
    expect(reply.data).not.toHaveProperty("presets");
  });

  it("waits for every planned job through queue transitions over stdio", async () => {
    await connect();
    const plan = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, subtasks: ["one", "two"].map((id) => ({
        id, title: id, task_type: "research", override: { model: MODEL },
      })),
    });
    const plan_id = plan.data.plan_id;
    const first = await run("hold", { plan_id, subtask_id: "one", async: true });
    await mockPid();
    const second = await run("complete", { plan_id, subtask_id: "two", async: true });
    expect(second.data.status).toBe("queued");
    const wait = call<StatusResponse>("orch_status", { plan_id, wait_ms: 5000, until: "all_terminal" });
    await client!.ping({ timeout: REQUEST_TIMEOUT });
    await writeFile(releasePath, "");
    expect((await wait).data.jobs).toMatchObject([
      { job_id: first.data.job_id, status: "completed" }, { job_id: second.data.job_id, status: "completed" },
    ]);
  });

  it("keeps a real SDK request alive with increasing progress and stops notifications on result", async () => {
    const progressIntervalMs = 250;
    await connect({ progressIntervalMs });
    const active = await run("hold", { async: true });
    await mockPid();

    const progress: Parameters<ProgressCallback>[0][] = [];
    const timeout = 1_200;
    const release = new AbortController();
    const startedAt = performance.now();
    const wait = call<StatusResponse>("orch_status", { job_ids: [active.data.job_id], until: "any_terminal" }, {
      timeout, maxTotalTimeout: 5_000, resetTimeoutOnProgress: true,
      onprogress: (event) => { progress.push(event); },
    });
    try {
      const [reply] = await Promise.all([
        wait,
        delay(2_500, undefined, { signal: release.signal }).then(() => writeFile(releasePath, "")),
      ]);
      expect(performance.now() - startedAt).toBeGreaterThan(timeout);
      expect(reply).toMatchObject({ isError: false, data: {
        wake_reason: "all_terminal", pending_count: 0, jobs: [{ job_id: active.data.job_id, status: "completed" }],
      } });
      expect(progress.length).toBeGreaterThan(2);
      for (const [index, event] of progress.entries()) {
        expect(event.progress).toBeGreaterThan(progress[index - 1]?.progress ?? 0);
      }
      expect(progress.map(({ message }) => message)).toContainEqual(expect.stringContaining(`0/1 done · codex/${MODEL} running`));

      const progressCount = progress.length;
      // A late frame would be reported as an unknown progress token by the SDK.
      await delay(2 * progressIntervalMs);
      expect(progress).toHaveLength(progressCount);
      expect(protocolErrors, diagnostics).toEqual([]);
    } finally {
      release.abort();
    }
  }, 10_000);

  it("sends an early live progress frame on a long interval and exposes live tool activity in orch_status", async () => {
    // The periodic tick is 15s: any frame seen within a few seconds can only be the initial one.
    await connect({ progressIntervalMs: 15_000 });
    const active = await run("hold-tool", { async: true });
    await mockPid();

    const frames: Array<{ progress: number; message?: string; at: number }> = [];
    const firstFrame = Promise.withResolvers<void>();
    const startedAt = performance.now();
    const wait = call<StatusResponse>("orch_status", { job_ids: [active.data.job_id], until: "any_terminal" }, {
      timeout: 6_000, maxTotalTimeout: 8_000, resetTimeoutOnProgress: true,
      onprogress: (event) => {
        frames.push({ progress: event.progress, message: event.message, at: performance.now() - startedAt });
        firstFrame.resolve();
      },
    });
    try {
      await Promise.race([firstFrame.promise, delay(5_000).then(() => { throw new Error("no early progress frame"); })]);
      expect(frames[0].at).toBeLessThan(5_000);
      expect(frames[0].message).toContain(`0/1 done · codex/${MODEL} running`);

      // Live tool steps show up in a separate instant snapshot while the wait is still held.
      type LiveRow = { job_id: string; last_output_ms_ago?: number; activity?: {
        phase?: string; tool_calls?: number; last_tool?: { tool: string; target?: string; status: string } } };
      let live: { jobs: LiveRow[]; progress_summary?: string } | undefined;
      await vi.waitFor(async () => {
        live = (await call<{ jobs: LiveRow[]; progress_summary?: string }>("orch_status", { job_ids: [active.data.job_id], until: "any_change" })).data;
        expect(live.jobs[0].activity?.tool_calls).toBe(2);
      }, { timeout: 4_000 });
      expect(live!.jobs[0]).toMatchObject({
        job_id: active.data.job_id, status: "running",
        activity: { tool_calls: 2, last_tool: { tool: "shell", target: "npm test", status: "started" } },
      });
      expect(live!.progress_summary).toContain(`codex/${MODEL} running`);
      expect(live!.progress_summary).toContain("2 calls");
      expect(live!.progress_summary).toContain("last shell npm test [started]");

      await writeFile(releasePath, "");
      const reply = await wait;
      expect(reply.data).toMatchObject({ wake_reason: "all_terminal", pending_count: 0, jobs: [{ status: "completed" }] });
      expect(reply.data).not.toHaveProperty("progress_summary");
      const progress = frames.map((frame) => frame.progress);
      for (const [index, value] of progress.entries()) expect(value).toBeGreaterThan(progress[index - 1] ?? 0);
      const count = frames.length;
      await delay(300);
      expect(frames).toHaveLength(count);
      expect(protocolErrors, diagnostics).toEqual([]);
    } finally {
      await writeFile(releasePath, "");
    }
  }, 15_000);

  it("emits no progress frames and no protocol errors for an immediately satisfied wait", async () => {
    await connect({ progressIntervalMs: 15_000 });
    const finished = await run("complete");
    expect(finished.data.status).toBe("completed");
    const frames: unknown[] = [];
    const reply = await call<StatusResponse>("orch_status", { job_ids: [finished.data.job_id], until: "any_terminal" }, {
      onprogress: (event) => { frames.push(event); },
    });
    expect(reply.data).toMatchObject({ wake_reason: "all_terminal", pending_count: 0 });
    expect(reply.data).not.toHaveProperty("progress_summary");
    // Wait past the initial-frame delay: a late frame would surface as an unknown progress token.
    await delay(1_500);
    expect(frames).toHaveLength(0);
    expect(protocolErrors, diagnostics).toEqual([]);
  });

  it("returns the first failure before an uncached health probe finishes without a progress token", async () => {
    const healthyBinary = join(directory, "mock-claude.cjs");
    await writeFile(healthyBinary, `#!${process.execPath}
if (process.argv.includes("--version")) console.log("2.1.332");
else if (process.argv.includes("auth")) console.log(JSON.stringify({ loggedIn: true }));
`, { mode: 0o700 });
    const slowBinary = join(directory, "mock-agy.cjs");
    const probeStarted = join(directory, "probe-started");
    const probeRelease = join(directory, "probe-release");
    await writeFile(slowBinary, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  const release = ${JSON.stringify(probeRelease)};
  const finish = () => {
    clearTimeout(timer);
    fs.unwatchFile(release);
    console.log("1.5.12");
  };
  const timer = setTimeout(finish, 10_000);
  fs.watchFile(release, { interval: 20 }, () => {
    if (fs.existsSync(release)) finish();
  });
  fs.writeFileSync(${JSON.stringify(probeStarted)}, "started");
  if (fs.existsSync(release)) finish();
} else {
  console.log("mock models");
}
`, { mode: 0o700 });
    const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [id, { enabled: false }]));
    const config = {
      defaults: { max_concurrency: 2 },
      harnesses: { ...harnesses, codex: { binary: join(directory, "mock-codex.cjs") }, claude: { binary: healthyBinary } },
    };
    await writeFile(configPath, stringify(config));
    await connect();
    const health = await call<CatalogResponse>("orch_catalog", { harness: "claude", detail: "full" });
    expect(health.data.harnesses).toContainEqual(expect.objectContaining({ harness: "claude", auth_status: "ready" }));
    const active = await run("hold", { async: true });
    const activePid = await mockPid();
    const failing = await run("hold-fail", { async: true, role: "research" });
    await mockPid(`${mockPidPath}.fail`);
    expect(existsSync(probeStarted)).toBe(false);
    await writeFile(configPath, stringify({ ...config, harnesses: { ...config.harnesses, antigravity: { binary: slowBinary } } }));

    const args = { job_ids: [active.data.job_id, failing.data.job_id], until: "any_terminal" };
    const firstFailure = expect.objectContaining({
      job_id: failing.data.job_id, status: "failed", error: expect.objectContaining({
        code: "QUOTA_EXCEEDED", suggested_alternatives: expect.arrayContaining([expect.objectContaining({ harness: "claude" })]),
      }),
    });
    try {
      const wait = call<StatusResponse>("orch_status", args, { timeout: 5_500 });
      const pending = Symbol("pending");
      expect(await Promise.race([wait, client!.ping({ timeout: REQUEST_TIMEOUT }).then(() => pending)])).toBe(pending);
      await writeFile(`${releasePath}.fail`, "");
      expect(await wait).toMatchObject({ isError: false, data: {
        wake_reason: "terminal", pending_count: 1,
        jobs: [firstFailure, expect.objectContaining({ job_id: active.data.job_id, status: "running" })],
      } });
      expect(await readFile(probeStarted, "utf8")).toBe("started");
      expect(isAlive(activePid)).toBe(true);

      await writeFile(configPath, stringify(config));
      expect(await call<StatusResponse>("orch_status", args, { timeout: 1_500 })).toMatchObject({ isError: false, data: {
        wake_reason: "terminal", pending_count: 1,
        jobs: [firstFailure, expect.objectContaining({ job_id: active.data.job_id, status: "running" })],
      } });
    } finally {
      await writeFile(probeRelease, "");
    }
  }, 12_000);

  it("serves an old config with eight legacy preset tables: a notice, no preset map, the same byte budgets", async () => {
    const LEGACY_PRESET_COUNT = 8;
    const defaultModelCount = Object.keys(DEFAULT_CATALOG.models).length;
    const modelCount = Math.max(28, defaultModelCount);
    const models = Object.fromEntries(Array.from({ length: modelCount - defaultModelCount }, (_, index) => [
      `smoke-model-${index}`, { ...DEFAULT_CATALOG.models[MODEL], display_name: `Smoke Model ${index}` },
    ]));
    // What the retired preset system stored: one full role map per preset, plus the two retired defaults.
    const legacyRole = { harness: "codex", model: MODEL, effort: "high" };
    const presets = Object.fromEntries(Array.from({ length: LEGACY_PRESET_COUNT }, (_, index) => [
      `legacy-preset-${index}`,
      { description: `Legacy preset ${index}. `.repeat(20), enabled: true, roles: Object.fromEntries(CATALOG_ROLES.map((role) => [role, legacyRole])) },
    ]));
    const legacyKeys = [...Object.keys(presets).map((id) => `presets.${id}`), "defaults.default_preset", "defaults.auto_presets"];
    const current = parse(await readFile(configPath, "utf8")) as { defaults: Record<string, unknown> };
    await writeFile(configPath, stringify({
      ...current, defaults: { ...current.defaults, default_preset: "auto", auto_presets: { fast: "legacy-preset-0" } }, models, presets,
    }));
    await connect();

    const full = await call<CatalogResponse>("orch_catalog", { detail: "full", limit: modelCount });
    expect(full.isError, full.text.slice(0, 400)).toBe(false);
    expect(Buffer.byteLength(full.text)).toBeLessThanOrEqual(24_000);
    expect(full.data.available_roles.toSorted()).toEqual(CATALOG_ROLES.toSorted());
    expect(full.data.models.length + full.data.omitted_models).toBe(modelCount);
    expect(full.data).not.toHaveProperty("presets");
    // A notice, never a warning: the old file loads and the tool says which keys it ignores.
    expect(full.data.config_warnings).toEqual([]);
    expect(full.data.config_deprecations).toHaveLength(1);
    expect(full.data.config_deprecations![0]).toMatchObject({ code: "LEGACY_PRESETS_IGNORED", keys_total: legacyKeys.length });
    expect(legacyKeys).toEqual(expect.arrayContaining(full.data.config_deprecations![0].keys));
    expect(full.text).not.toContain("Legacy preset 0.");

    const brief = await call<CatalogResponse>("orch_catalog", {});
    expect(brief.isError, brief.text.slice(0, 400)).toBe(false);
    expect(Buffer.byteLength(brief.text)).toBeLessThanOrEqual(8_000);
    expect(brief.data.pool.rows.length).toBeGreaterThan(0);
    expect(brief.data).not.toHaveProperty("presets");
    expect(brief.data.config_deprecations).toEqual([expect.objectContaining({ code: "LEGACY_PRESETS_IGNORED", keys_total: legacyKeys.length })]);

    // The retired `preset` argument and the retired config keys are two separate notices; routing ignores both.
    const plan = await call<PlanPreviewResult & { config_deprecations?: Array<{ code: string }>; deprecations?: Array<{ code: string }> }>("orch_plan_preview", {
      cwd: directory, preset: "legacy-preset-0", subtasks: [{ id: "review", title: "Review", task_type: "review", override: { model: MODEL } }],
    });
    expect(plan.isError, plan.text.slice(0, 400)).toBe(false);
    expect(plan.data.plan_id).toEqual(expect.any(String));
    expect(plan.data.items[0]).toMatchObject({ harness: "codex", model: MODEL });
    expect(plan.data.config_deprecations).toEqual([expect.objectContaining({ code: "LEGACY_PRESETS_IGNORED" })]);
    expect(plan.data.deprecations).toEqual([expect.objectContaining({ code: "LEGACY_PRESET_ARGUMENT_IGNORED" })]);
  });

  describe("execution envelopes over stdio", () => {
    const CLAUDE_MODEL = "claude-sonnet-5-5";
    const DENIED_TARGET = "/var/log/Xorg.0.log.old";
    let spawnMarker: string;

    /** A Claude CLI mock that records every real worker spawn and finishes with a failing verdict after an outside-cwd denial. */
    async function enableMockClaude(): Promise<void> {
      spawnMarker = join(directory, "claude-spawns.log");
      // Stock-named, found through PATH: a binary given by path would be an unverified wrapper.
      const binary = join(binDirectory, "claude");
      const findings = JSON.stringify({ items: [], verdict: "fail", summary: "Could not read the log." });
      await writeFile(binary, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) console.log("2.1.332");
else if (process.argv.includes("auth")) console.log(JSON.stringify({ loggedIn: true }));
else {
  fs.appendFileSync(${JSON.stringify(spawnMarker)}, "spawn\\n");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: ${JSON.stringify(findings)},
    permission_denials: [{ tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: ${JSON.stringify(DENIED_TARGET)} } }] }));
}
`, { mode: 0o700 });
      const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [
        id, id === "codex" || id === "claude" ? {} : { enabled: false },
      ]));
      await writeFile(configPath, stringify({ harnesses }));
    }

    async function spawnCount(): Promise<number> {
      return existsSync(spawnMarker) ? (await readFile(spawnMarker, "utf8")).split("\n").filter(Boolean).length : 0;
    }

    it("routes requires to a host-readable harness and blocks a pinned cwd-only harness without a spawn", async () => {
      await enableMockClaude();
      await connect();
      const instructions = client!.getInstructions() ?? "";
      expect(instructions).toMatch(/CAPABILITY_MISMATCH \(plan-local, zero spawns, not DELEGATION_UNAVAILABLE\)/);
      expect(instructions).toMatch(/subtasks\[\]\.requires \(\{read_scope\?, external_read_paths\?, shell\?\}\)/);

      const routed = await call<PlanPreviewResult>("orch_plan_preview", {
        cwd: directory,
        subtasks: [{ id: "logs", title: "Logs", task_type: "codebase_qa", requires: { external_read_paths: [directory] } }],
      });
      // A path inside cwd needs nothing special, so it is dropped and the default pick stays.
      expect(routed.isError).toBe(false);
      expect(routed.data.items[0].requires).toBeUndefined();

      const outside = await realpath(await mkdtemp(join(tmpdir(), "orch-stdio-outside-")));
      try {
        // Allowed roots cover only the test directory, so an unrelated host path is refused up front.
        const refusedPath = await call<{ error: StructuredError }>("orch_plan_preview", {
          cwd: directory, subtasks: [{ id: "logs", title: "Logs", task_type: "codebase_qa", requires: { external_read_paths: [outside] } }],
        });
        expect(refusedPath).toMatchObject({ isError: true, data: { error: { code: "SANDBOX_POLICY_VIOLATION" } } });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }

      const shellRoute = await call<PlanPreviewResult>("orch_plan_preview", {
        cwd: directory, subtasks: [{ id: "diag", title: "Diagnose", task_type: "codebase_qa", requires: { shell: "readonly" } }],
      });
      expect(shellRoute.isError).toBe(false);
      expect(shellRoute.data).toMatchObject({ launchable: true, items: [{
        harness: "codex", requires: { shell: "readonly" }, execution_envelope: { read_scope: "host_readable", shell: "readonly_sandboxed" },
      }] });

      const pinned = await call<Record<string, unknown> & { error: StructuredError }>("orch_plan_preview", {
        cwd: directory,
        subtasks: [{ id: "diag", title: "Diagnose", task_type: "codebase_qa", override: { harness: "claude" }, requires: { shell: "readonly" } }],
      });
      expect(pinned).toMatchObject({ isError: true, data: {
        plan_id: null, launchable: false, delegation_status: "available", blocked_reason: "CAPABILITY_MISMATCH",
        error: { code: "CAPABILITY_MISMATCH" },
      } });
      expect(pinned.data.error.code).not.toBe("DELEGATION_UNAVAILABLE");
      expect(await spawnCount()).toBe(0);
    });

    it("treats a harness configured by binary path as an unverified wrapper that no requires is routed to", async () => {
      const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [
        id, id === "codex" ? { binary: join(directory, "mock-codex.cjs") } : { enabled: false },
      ]));
      await writeFile(configPath, stringify({ harnesses }));
      await connect();
      const catalog = await call<{ harnesses: Array<{ harness: string; execution_envelopes: Record<string, unknown> }> }>("orch_catalog", { detail: "full" });
      const codex = catalog.data.harnesses.find((entry) => entry.harness === "codex")!;
      expect(codex.execution_envelopes.readonly).toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
      expect(codex.execution_envelopes.write).toEqual({ read_scope: "unknown", shell: "unknown", verified: "unverified" });
      const preview = await call<PlanPreviewResult>("orch_plan_preview", {
        cwd: directory, subtasks: [{ id: "diag", title: "Diagnose", task_type: "codebase_qa", requires: { shell: "readonly" } }],
      });
      expect(preview).toMatchObject({ isError: true, data: { plan_id: null, launchable: false, blocked_reason: "CAPABILITY_MISMATCH", delegation_status: "available" } });
    });

    it("refuses an unsatisfiable run before spawning, with filtered alternatives, and refuses requires on write", async () => {
      await enableMockClaude();
      await connect();
      // The refusal never probes: a cold health cache yields no alternatives, a warm one (any earlier catalog or preview call) does.
      const cold = await call<JobRecord>("orch_run", {
        cwd: directory, model: CLAUDE_MODEL, mode: "readonly", prompt: "read the log", requires: { shell: "readonly" },
      });
      expect(cold).toMatchObject({ isError: true, data: { error: { code: "CAPABILITY_MISMATCH", suggested_alternatives: [] } } });
      expect(await spawnCount()).toBe(0);
      expect((await call("orch_catalog", {})).isError).toBe(false);
      const refused = await call<JobRecord>("orch_run", {
        cwd: directory, model: CLAUDE_MODEL, mode: "readonly", prompt: "read the log", requires: { shell: "readonly" },
      });
      expect(refused).toMatchObject({ isError: true, data: { error: {
        code: "CAPABILITY_MISMATCH", retryable: false, failure_scope: "harness", safe_to_reroute: true,
        suggested_alternatives: expect.arrayContaining([expect.objectContaining({ harness: "codex" })]),
      } } });
      expect(refused.data.error?.suggested_alternatives?.every((alternative) => alternative.harness === "codex")).toBe(true);
      expect(await spawnCount()).toBe(0);

      const write = await call<JobRecord>("orch_run", {
        cwd: directory, model: MODEL, mode: "write", prompt: "edit", requires: { shell: "readonly" },
      });
      expect(write).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });

      // The capable harness accepts the same requires and does run.
      const accepted = await run("go", { requires: { shell: "readonly" } });
      expect(accepted.data).toMatchObject({ status: "completed", requires: { shell: "readonly" } });
    });

    it("reports access_denials, remediation and the verdict warning for an outside-cwd read, without cooling down the harness", async () => {
      await enableMockClaude();
      await connect();
      const reply = await call<JobRecord>("orch_run", {
        cwd: directory, model: CLAUDE_MODEL, mode: "readonly", prompt: "audit the X log", output: "findings",
      });
      expect(reply.isError).toBe(false);
      expect(await spawnCount()).toBe(1);
      expect(reply.data).toMatchObject({ status: "completed", result: {
        structured: { verdict: "fail" },
        access_denials: [{ kind: "outside_cwd", tool: "Read", count: 1 }],
        remediation: expect.stringContaining("host_readable"),
      } });
      expect(reply.text).toContain("verdict_may_reflect_access_block");
      expect(reply.data.error).toBeUndefined();

      const status = await call<{ jobs: JobRecord[] }>("orch_status", { job_ids: [reply.data.job_id] });
      expect(status.data.jobs[0].result).toMatchObject({ access_denials: [{ kind: "outside_cwd" }], remediation: expect.any(String) });

      // The block is not a provider failure: the next preview still routes to claude without a cooldown warning.
      const next = await call<PlanPreviewResult>("orch_plan_preview", {
        cwd: directory, subtasks: [{ id: "a", title: "Design", task_type: "architecture" }],
      });
      expect(next.data.items[0].harness).toBe("claude");
      expect(next.data.warnings.join(" ")).not.toMatch(/cooldown|usage limit/i);
    });
  });

  it("pages every catalog model within the byte limit and keeps unavailable harnesses compact", async () => {
    await connect();
    const modelIds = Object.keys(DEFAULT_CATALOG.models);
    expect(Object.keys(DEFAULT_CATALOG.harnesses)).toHaveLength(18);
    expect(modelIds).toHaveLength(45);
    expect(modelIds).toEqual(expect.arrayContaining(["freehand-gpt-6.2-sol", "freehand-gpt-6.1-terra"]));

    const seen: string[] = [];
    let offset = 0;
    for (let page = 0; page < modelIds.length; page += 1) {
      const reply = await call<CatalogResponse & { next_offset?: number }>("orch_catalog", { detail: "full", limit: 100, offset });
      expect(reply.isError).toBe(false);
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(24_000);
      expect(reply.data.models.length).toBeGreaterThan(0);
      expect(reply.data.harnesses).toHaveLength(18);
      seen.push(...reply.data.models.map((model) => model.id));
      expect(reply.data.omitted_models).toBe(modelIds.length - seen.length);
      if (reply.data.next_offset === undefined) break;
      expect(reply.data.next_offset).toBe(seen.length);
      offset = reply.data.next_offset;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(modelIds);

    const first = await call<CatalogResponse>("orch_catalog", { detail: "full", limit: 100 });
    const disabled = first.data.harnesses.find((entry) => entry.harness === "cursor");
    // A compact stub, but one that still carries the ecosystem tables of the full view (cursor verifies none of them).
    const unverified = { instructions: "unknown", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" };
    expect(disabled).toEqual({
      harness: "cursor", driver: "cursor", enabled: false, installed: false, auth_status: "unknown", contract: "experimental",
      ecosystem_envelopes: { readonly: unverified, write: unverified },
    });
    expect(first.data.harnesses.find((entry) => entry.harness === "codex")).toHaveProperty("security_guarantees");
    expect(first.data.harnesses.find((entry) => entry.harness === "codex")?.execution_envelopes).toEqual({
      readonly: expect.objectContaining({ read_scope: "host_readable", shell: "readonly_sandboxed", verified: "flags" }),
      write: expect.objectContaining({ shell: "workspace_sandboxed" }),
    });
    // All 18 harnesses in the brief view, with their readonly envelope, still fit the brief byte budget.
    const everyBrief = await call<CatalogResponse>("orch_catalog", { include_unavailable: true });
    expect(everyBrief.isError).toBe(false);
    expect(everyBrief.data.harnesses).toHaveLength(18);
    expect(Buffer.byteLength(everyBrief.text)).toBeLessThanOrEqual(8000);
    expect(everyBrief.data.harnesses.find((entry) => entry.harness === "codex")).toHaveProperty("readonly_envelope");
    expect(first.data.harnesses.find((entry) => entry.harness === "codex")?.concurrency)
      .toMatchObject({ effective_cap: 1, global_cap: 1, limit_source: "fallback", fallback_used: true, native_subagents: "unknown" });

    const ready = await call<CatalogResponse>("orch_catalog", { include_unavailable: false, limit: 1 });
    expect(ready.data.harnesses.map((entry) => entry.harness)).toEqual(["codex"]);
    const filtered = await call<CatalogResponse>("orch_catalog", { harness: "codex", limit: 1 });
    expect(filtered.data.harnesses.map((entry) => entry.harness)).toEqual(["codex"]);
    const beyond = await call<CatalogResponse>("orch_catalog", { offset: modelIds.length });
    expect(beyond.data).toMatchObject({ pool: { rows: [] }, omitted_models: 0 });
  });

  it("matches a catalog task alias as its canonical role", async () => {
    await connect();
    const canonical = await call<CatalogResponse>("orch_catalog", { include_unavailable: true, task_type: "architecture" });
    const alias = await call<CatalogResponse>("orch_catalog", { include_unavailable: true, task_type: " Planning " });
    expect(canonical.isError).toBe(false);
    expect(canonical.data.pool.rows).not.toHaveLength(0);
    expect(alias.isError).toBe(false);
    expect(alias.data.pool.rows).toEqual(canonical.data.pool.rows);
  });

  it("wakes long-poll on async completion and leaves the job alive when a wait is cancelled", async () => {
    await connect();
    const reply = await run("hold", { async: true });
    expect(reply.isError).toBe(false);
    expect(reply.data.status).toBe("running");
    const pid = await mockPid();
    const job_ids = [reply.data.job_id];
    const current = await call<StatusResponse>("orch_status", { job_ids });
    expect(current.data).toMatchObject({ active_count: 1, queued_count: 0, jobs: [{ status: "running" }] });
    const waitArgs = { job_ids, since_version: current.data.jobs[0].version, wait_ms: 5_000 };
    const controller = new AbortController();
    const cancelled = call<StatusResponse>("orch_status", waitArgs, { signal: controller.signal });
    const rejection = expect(cancelled).rejects.toThrow();
    await client!.ping({ timeout: REQUEST_TIMEOUT });
    controller.abort();
    await rejection;
    expect(isAlive(pid)).toBe(true);

    const wait = call<StatusResponse>("orch_status", waitArgs);
    const pending = Symbol("pending");
    expect(await Promise.race([wait, client!.ping({ timeout: REQUEST_TIMEOUT }).then(() => pending)])).toBe(pending);
    await writeFile(releasePath, "");
    const completed = await wait;
    expect(completed.data.jobs).toMatchObject([{
      job_id: reply.data.job_id, status: "completed",
      result: { summary: "mock answer: [REDACTED]", usage: { input_tokens: 7, output_tokens: 3 } },
    }]);
  });

  it("keeps the worker running when the host aborts a synchronous orch_run after the job was spawned", async () => {
    await connect();
    const controller = new AbortController();
    const first = run("hold", { client_request_id: "first-call-dropped" }, { signal: controller.signal });
    const rejection = expect(first).rejects.toThrow();
    const pid = await mockPid();
    controller.abort();
    await rejection;
    // A cancelled wait is not a cancelled job: once the server handled the abort, the same process is still running.
    await client!.ping({ timeout: REQUEST_TIMEOUT });
    await delay(300);
    expect(isAlive(pid)).toBe(true);
    const listed = await call<StatusResponse>("orch_status", {});
    expect(listed.data.jobs).toMatchObject([{ status: "running" }]);
    // The retry with the same client_request_id finds the live job instead of starting a second one.
    await writeFile(releasePath, "");
    const retry = await run("hold", { client_request_id: "first-call-dropped" });
    expect(retry).toMatchObject({ isError: false, data: { status: "completed" } });
  });

  it("reroutes a planned job after a verbatim quota failure and completes the replacement", async () => {
    const raw = "Error: You've hit your usage limit · resets 8pm";
    const binary = join(directory, "mock-claude.cjs");
    await writeFile(binary, `#!${process.execPath}
if (process.argv.includes("--version")) console.log("2.1.332");
else if (process.argv.includes("auth")) console.log(JSON.stringify({ loggedIn: true }));
else { console.log(${JSON.stringify(raw)}); process.exitCode = 1; }
`, { mode: 0o700 });
    const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [
      id, id === "codex" ? { binary: join(directory, "mock-codex.cjs") } : id === "claude" ? { binary } : { enabled: false },
    ]));
    await writeFile(configPath, stringify({ harnesses }));
    await connect();
    const preview = (options = {}) => call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, subtasks: [{ id: "a", title: "Design", task_type: "architecture" }], ...options,
    });
    const launch = (plan: PlanPreviewResult) => call<JobRecord>("orch_run", {
      plan_id: plan.plan_id, subtask_id: "a", cwd: directory, prompt: "design", client_request_id: plan.plan_id,
    });
    const first = await preview();
    expect(first.data.items[0].harness).toBe("claude");
    const failed = await launch(first.data);
    const status = await call<{ jobs: JobRecord[] }>("orch_status", { job_ids: [failed.data.job_id] });
    for (const job of [failed.data, status.data.jobs[0]]) {
      expect(job.error).toMatchObject({ code: "QUOTA_EXCEEDED", raw_error: raw, failure_scope: "harness", safe_to_reroute: true });
      expect(job.error?.suggested_alternatives?.[0]).toMatchObject({ harness: "codex", reason: expect.stringContaining("architecture") });
    }
    const catalog = () => call<CatalogResponse>("orch_catalog", { harness: "claude" });
    expect((await catalog()).data.harnesses[0].runtime_warning).toContain(raw);
    // The pool pick simply leaves a harness on cooldown out: there is no preset route to report as replaced, and the reason
    // stays on the harness's catalog row (asserted above).
    const automatic = await preview();
    expect(automatic.isError, automatic.text.slice(0, 400)).toBe(false);
    expect(automatic.data.items[0].harness).toBe("codex");
    expect(automatic.data.items[0].harness_ready).toBe(true);
    const replacement = await preview({ exclude_harnesses: ["claude"] });
    expect(replacement.data.items[0].harness).toBe("codex");
    expect(await launch(replacement.data)).toMatchObject({ data: { status: "completed", result: { summary: expect.stringContaining("mock answer") } } });
    expect((await preview({ refresh_health: true })).data.items[0].harness).toBe("claude");
    expect((await catalog()).data.harnesses[0].runtime_warning).toBeUndefined();

    // Codex was offered for the identical failure above and is still healthy.
    const restricted = await preview({ exclude_harnesses: ["codex"] });
    expect(restricted.data.exclude_harnesses).toEqual(["codex"]);
    const rejected = await launch(restricted.data);
    const exhausted = { state: "exhausted", usable_count: 0, blocked_by_harness: { claude: "cooldown", codex: "excluded" } };
    expect(rejected.data).toMatchObject({
      delegation: exhausted,
      error: { code: "QUOTA_EXCEEDED", delegation_state: "exhausted" },
    });
    const restrictedStatus = await call<{ jobs: JobRecord[] }>("orch_status", { plan_id: restricted.data.plan_id });
    expect(restrictedStatus.data).toMatchObject({
      delegation: exhausted,
      jobs: [{ job_id: rejected.data.job_id, harness: "claude",
        error: { code: "QUOTA_EXCEEDED", delegation_state: "exhausted", suggested_alternatives: [] } }],
    });

    // An unfiltered status is session-wide: an older plan that excluded healthy codex must not report exhaustion.
    const unfiltered = await call<{ jobs: JobRecord[] }>("orch_status", {});
    expect(unfiltered.data.jobs.some((job) => job.job_id === rejected.data.job_id)).toBe(true);
    expect(unfiltered.data).not.toHaveProperty("delegation");

    // The job keeps its plan's exclusions after the plan itself is evicted from both the bounded cache and disk ledger.
    for (let index = 0; index < 205; index++) await preview();
    await rm(join(stateDir, "runs", "plans", `${restricted.data.plan_id}.json`), { force: true });
    expect(await call<JobRecord>("orch_run", {
      plan_id: restricted.data.plan_id, subtask_id: "a", cwd: directory, prompt: "design", client_request_id: "eviction-check",
    })).toMatchObject({ isError: true, data: { error: { code: "PLAN_NOT_FOUND" } } });
    const evicted = await call<{ jobs: JobRecord[] }>("orch_status", { job_ids: [rejected.data.job_id] });
    expect(evicted.data).toMatchObject({
      delegation: exhausted,
      jobs: [{ job_id: rejected.data.job_id, error: { delegation_state: "exhausted", suggested_alternatives: [] } }],
    });
  }, 60_000);

  it("rejects an exhausted preview over stdio without saving a plan", async () => {
    const savedPlanLog = join(directory, "saved-plans");
    const binary = join(binDirectory, "codex");
    await rm(binary);
    // Only Git stays reachable, so a real `codex` on the developer's PATH cannot stand in for the removed stub.
    const gitOnly = join(directory, "git-only");
    await mkdir(gitOnly);
    await symlink(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(gitOnly, "git"));
    await connect({ savedPlanLog, pathAfterStubs: gitOnly });
    const preview = () => call<PlanPreviewResult & { error?: StructuredError }>("orch_plan_preview", {
      cwd: directory, refresh_health: true,
      subtasks: [{ id: "review", title: "Review changes", task_type: "review", override: { model: MODEL } }],
    });

    expect(await preview()).toMatchObject({
      isError: true, data: {
        plan_id: null, launchable: false, delegation_status: "exhausted",
        blocked_by_harness: { codex: "not_installed" },
        error: { code: "DELEGATION_UNAVAILABLE" },
      },
    });
    expect(existsSync(savedPlanLog)).toBe(false);

    await writeFile(binary, MOCK_CODEX, { mode: 0o700 });
    const ready = await preview();
    expect(ready).toMatchObject({ isError: false, data: { launchable: true, plan_id: expect.any(String) } });
    expect(await readFile(savedPlanLog, "utf8")).toBe(`${ready.data.plan_id}\n`);
  });

  it("keeps delegation available after a timeout on an explicitly overridden model that exclude_harnesses lists", async () => {
    await connect();
    const preview = await call<PlanPreviewResult & { ignored_arguments?: string[] }>("orch_plan_preview", {
      cwd: directory, exclude_harnesses: ["codex"],
      // `harness` on the subtask is a declared key (the same explicit route as override.harness); an invented key is still reported.
      subtasks: [{ id: "a", title: "Hold", task_type: "review", override: { model: MODEL }, harness: "codex", vendor_family: "openai" }],
    });
    expect(preview).toMatchObject({ isError: false, data: {
      launchable: true, exclude_harnesses: ["codex"], explicit_models: [MODEL],
      ignored_arguments: ["subtasks[0].vendor_family"],
    } });
    expect(preview.data.items[0]).toMatchObject({ harness: "codex", model: MODEL });
    const timedOut = await call<JobRecord>("orch_run", {
      plan_id: preview.data.plan_id, subtask_id: "a", cwd: directory, prompt: "hold", timeout_sec: 1,
    });
    expect(timedOut).toMatchObject({ isError: true, data: { status: "timed_out", error: { code: "TIMEOUT", delegation_state: "available" } } });
    expect(timedOut.data).not.toHaveProperty("delegation");
  });

  it("marks QUEUE_FULL as not safe to reroute and warns about it in the preview when the queue is disabled", async () => {
    const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [
      id, id === "codex" ? { binary: join(directory, "mock-codex.cjs") } : { enabled: false },
    ]));
    await writeFile(configPath, stringify({ defaults: { max_concurrency: 1, max_queue_size: 0 }, harnesses }));
    await connect();
    const preview = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, subtasks: [{ id: "a", title: "Audit", task_type: "review", shards: 2 }],
    });
    expect(preview.data.warnings.join("\n")).toMatch(/will hit QUEUE_FULL/);
    expect(preview.data.warnings.join("\n")).not.toMatch(/will queue/);
    await run("hold", { async: true });
    await mockPid();
    const rejected = await run("complete", { async: true });
    expect(rejected).toMatchObject({ isError: true, data: { error: { code: "QUEUE_FULL", safe_to_reroute: false } } });
  });

  it("reports same-model retry and no failover alternatives for a timeout over stdio", async () => {
    await connect();
    const result = await run("hold", { timeout_sec: 1 });
    expect(result).toMatchObject({ isError: true, data: { status: "timed_out", job_id: expect.any(String) } });
    const status = await call<{ jobs: JobRecord[] }>("orch_status", { job_ids: [result.data.job_id] });
    expect(status).toMatchObject({ isError: false, data: { jobs: [{ job_id: result.data.job_id, status: "timed_out" }] } });
    for (const job of [result.data, status.data.jobs[0]]) {
      expect(job.error).toMatchObject({
        code: "TIMEOUT", retry_same_model: true, suggested_timeout_sec: 2, timeout_kind: "soft",
        details: { timeout_kind: "soft", soft_timeout_sec: 1, effective_timeout_sec: 1, extensions_used: 0 },
      });
      expect(job.error).not.toHaveProperty("suggested_alternatives");
    }
  });

  it("stops a job at an exact limit over stdio when strict_timeout is set", async () => {
    await connect();
    const result = await run("hold", { timeout_sec: 1, strict_timeout: true });
    expect(result).toMatchObject({ isError: true, data: {
      status: "timed_out", timeout: { strict: true, auto_extend: false, soft_sec: 1 }, error: { timeout_kind: "soft" },
    } });
    const { tools } = await client!.listTools(undefined, { timeout: REQUEST_TIMEOUT });
    const properties = tools.find((tool) => tool.name === "orch_run")?.inputSchema.properties ?? {};
    expect(properties).toHaveProperty("strict_timeout");
    expect(JSON.stringify(properties.timeout_sec)).toMatch(/Omit it/);
  });

  it("shows the per-session concurrency picture and timeout policy in plan previews, run results and orch_status", async () => {
    await connect();
    const subtasks = [{ id: "a", title: "Audit", task_type: "review" }];
    const before = await call<PlanPreviewResult>("orch_plan_preview", { cwd: directory, subtasks });
    expect(before.data.concurrency).toMatchObject({
      global_max_concurrency: 1, session_max_concurrency: 1, host_max_concurrency: 24, concurrency_scope: "repo",
      session_id: expect.stringMatching(/^[0-9a-f]{12}$/), session_active: 0, host_active: 0,
    });
    expect(before.data.timeouts).toEqual({
      default_timeout_sec: 900, high_effort_timeout_sec: 1800, max_timeout_sec: 3600, auto_extend_timeout: true,
      idle_timeout_sec: 900, timeout_extension_sec: 600, activity_window_sec: 180,
    });
    const withoutCwd = await call<PlanPreviewResult>("orch_plan_preview", { subtasks });
    expect(withoutCwd.data.concurrency).not.toHaveProperty("session_id");

    const held = await run("hold", { async: true });
    await mockPid();
    const queued = await run("complete", { async: true });
    expect(queued.data.status).toBe("queued");
    const after = await call<PlanPreviewResult>("orch_plan_preview", { cwd: directory, subtasks });
    expect(after.data.concurrency).toMatchObject({
      session_id: before.data.concurrency.session_id, session_active: 1, host_active: 1,
      per_harness: { codex: { session_active: 1 } },
    });

    const status = await call<{ jobs: Array<Record<string, unknown>> }>("orch_status", { job_ids: [held.data.job_id, queued.data.job_id] });
    expect(status.data.jobs).toMatchObject([
      { job_id: held.data.job_id, status: "running", session_id: before.data.concurrency.session_id,
        timeout: { soft_sec: expect.any(Number), hard_sec: 3600, output_mode: expect.stringMatching(/^(streaming|buffered)$/) } },
      { job_id: queued.data.job_id, status: "queued", session_id: before.data.concurrency.session_id,
        queue: { position: 1, blocked_by: "session_cap" } },
    ]);
    // The raw session key holds local paths; only the short session_id may reach the model.
    expect(JSON.stringify(status.data)).not.toContain("session_key");
    for (const job of [held, queued]) {
      expect(JSON.stringify(job.data)).not.toContain("session_key");
      const cancelled = await call("orch_cancel", { job_id: job.data.job_id });
      expect(JSON.stringify(cancelled.data)).not.toContain("session_key");
    }
  });

  it("returns structured planning and admission errors and retains failed job IDs", async () => {
    await connect();
    // The retired `preset` argument is accepted and ignored, even when it names a preset that never existed.
    const plan = await call<PlanPreviewResult & { deprecations?: Array<{ code: string; keys: string[] }> }>("orch_plan_preview", {
      preset: "missing", subtasks: [{ id: "a", title: "A", task_type: "review" }],
    });
    expect(plan).toMatchObject({ isError: false, data: {
      plan_id: expect.any(String), deprecations: [{ code: "LEGACY_PRESET_ARGUMENT_IGNORED", keys: ["preset"] }],
    } });
    expect(plan.data).not.toHaveProperty("config_deprecations");
    const empty = await call<{ error: StructuredError }>("orch_plan_preview", { subtasks: [] });
    expect(empty).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT", details: {
      missing: ["subtasks"], example: { subtasks: [expect.objectContaining({ id: expect.any(String), task_type: expect.any(String) })] },
    } } } });

    const unsupported = await call<{ error: StructuredError }>("orch_run", {
      cwd: directory, model: "missing", mode: "readonly", prompt: "unused", harness: "codex",
    });
    expect(unsupported).toMatchObject({ isError: true, data: { error: { code: "MODEL_UNSUPPORTED" } } });
    expect(unsupported.data.error.suggested_alternatives).toHaveLength(3);
    expect(unsupported.data.error.suggested_alternatives).toEqual(
      expect.arrayContaining([expect.objectContaining({ harness: "codex" })]),
    );

    const failed = await run("fail");
    expect(failed).toMatchObject({
      isError: true, data: {
        status: "failed", job_id: expect.any(String), log_path: expect.any(String), error: { code: "NON_ZERO_EXIT" },
      },
    });
    const queued = await run("hold", { async: true });
    const pid = await mockPid();
    const cancelled = await call<JobRecord>("orch_cancel", { job_id: queued.data.job_id });
    expect(cancelled).toMatchObject({ isError: false, data: { status: "cancelled", error: { code: "CANCELLED" } } });
    expect(isAlive(pid)).toBe(false);
    const missing = await call<{ error: StructuredError }>("orch_cancel", { job_id: "missing" });
    expect(missing).toMatchObject({ isError: true, data: { error: { message: "Job not found." } } });
  });

  it("accepts null, blank, aliased and string-boolean arguments on the original six tools without a protocol error", async () => {
    await connect();
    const catalog = await call<CatalogResponse>("orch_catalog", {
      detail: null, search: "", task_type: null, preset: " ", include_preset_roles: "false", harness: "", tier: null,
      include_unavailable: "false", refresh_health: "false", limit: "2", offset: null,
    });
    expect(catalog).toMatchObject({ isError: false, data: { pool: { rows: [expect.anything(), expect.anything()] } } });
    expect(catalog.data.harnesses.map((entry) => entry.harness)).toEqual(["codex"]);

    const plan = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, locale: " EN ", intent: null, preset: "", host_vendor: null, exclude_harnesses: null, exclude_models: "",
      refresh_health: "false", context_id: null,
      subtasks: JSON.stringify([{ id: "review", task_type: "review", mode: "read-only", shards: "1", override: { model: MODEL, effort: null } }]),
    });
    expect(plan).toMatchObject({ isError: false, data: { plan_id: expect.any(String), locale: "en",
      items: [expect.objectContaining({ id: "review", title: "review", mode: "readonly", model: MODEL })] } });
    const single = await call<PlanPreviewResult>("orch_plan_preview", {
      cwd: directory, subtasks: { id: "solo", title: "Solo", task_type: "review", override: { model: MODEL } },
    });
    expect(single).toMatchObject({ isError: false, data: { items: [expect.objectContaining({ id: "solo" })] } });

    const job = await call<JobRecord>("orch_run", {
      plan_id: plan.data.plan_id, subtask_id: "review", prompt: "complete", cwd: directory, mode: null, isolation: "", async: "false",
      inherit_mcp: null, fresh: null, wait_ms: null, timeout_sec: "60", client_request_id: null, label: null, system_context: "", labell: "typo",
    });
    expect(job).toMatchObject({ isError: false, data: { status: "completed", ignored_arguments: ['labell (did you mean "label"?)'] } });
    expect(job.text).not.toContain("typo");

    const status = await call<StatusResponse>("orch_status", {
      job_id: job.data.job_id, job_ids: null, plan_id: "", since_version: "0", wait_ms: "0", until: "ALL", cursor: null,
    });
    expect(status).toMatchObject({ isError: false, data: { jobs: [{ job_id: job.data.job_id, status: "completed" }] } });
    const logs = await call<LogChunk>("orch_logs", { job_id: job.data.job_id, part: "Result", offset_bytes: "0", limit_bytes: null });
    expect(logs).toMatchObject({ isError: false, data: { text: "mock answer: [REDACTED]", offset_bytes: 0 } });
    const cancelled = await call<JobRecord>("orch_cancel", { job_id: job.data.job_id, cleanup_worktree: null, force_cleanup: "false" });
    expect(cancelled).toMatchObject({ isError: false, data: { job_id: job.data.job_id, status: "completed" } });
  });

  it("returns INVALID_INPUT details and ignored-argument hints for malformed calls over stdio", async () => {
    await connect();
    const example = { job_id: expect.any(String) };
    for (const name of ["orch_logs", "orch_cancel"]) {
      const reply = await call<{ error: StructuredError; ignored_arguments?: string[] }>(name, { jobid: "x" });
      expect(reply).toMatchObject({ isError: true, data: {
        ignored_arguments: ['jobid (did you mean "job_id"?)'],
        error: { code: "INVALID_INPUT", retryable: false, details: { missing: ["job_id"], example } },
      } });
    }
    const blankContext = await call<{ error: StructuredError }>("orch_plan_preview", {
      context_id: " ", subtasks: [{ id: "a", task_type: "review" }],
    });
    expect(blankContext).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT", details: { missing: ["context_id"] } } } });
    const conflicting = await call<{ error: StructuredError }>("orch_status", { job_id: "a", job_ids: ["b"] });
    expect(conflicting).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });
    const noPrompt = await call<{ error: StructuredError }>("orch_run", { cwd: directory, model: MODEL, mode: "readonly", prompt: "   " });
    expect(noPrompt).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });
  });

  it("rejects orch_status for job_ids that exist nowhere and flags unknown ones next to real jobs", async () => {
    await connect();
    const ghost = await call<{ error: StructuredError; jobs?: unknown }>("orch_status", { job_ids: ["ghost-job"], until: "all_terminal" });
    expect(ghost).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT", details: { unknown_job_ids: ["ghost-job"] } } } });
    expect(ghost.data).not.toHaveProperty("jobs");
    const done = await run("complete");
    const mixed = await call<StatusResponse & { unknown_job_ids?: string[] }>("orch_status", {
      job_ids: [done.data.job_id, "ghost-job"], until: "any_change",
    });
    expect(mixed).toMatchObject({ isError: false, data: { unknown_job_ids: ["ghost-job"], jobs: [{ job_id: done.data.job_id }] } });
    const exact = await call<StatusResponse>("orch_status", { job_ids: [done.data.job_id], until: "any_change" });
    expect(exact.data).not.toHaveProperty("unknown_job_ids");
  });

  it("degrades a large launchable orch_plan_preview stepwise and saves the plan whenever a step fits", async () => {
    // Parallel shared writes make every item carry a warning, and with it its alternatives.
    const subtasks = Array.from({ length: 6 }, (_unused, index) => ({
      id: `t${index}`, title: `Task ${index}`, task_type: "implementation", mode: "write", isolation: "shared",
    }));
    const harnesses = Object.fromEntries(Object.keys(DEFAULT_CATALOG.harnesses).map((id) => [
      id, id === "codex" ? { binary: join(directory, "mock-codex.cjs") } : { enabled: false },
    ]));
    const preview = async (maxBytes: number | undefined) => {
      await client?.close();
      await writeFile(configPath, stringify({ defaults: { max_concurrency: 1, ...(maxBytes === undefined ? {} : { max_mcp_output_bytes: maxBytes }) }, harnesses }));
      const savedPlanLog = join(directory, `saved-${++previews}.log`);
      await connect({ savedPlanLog });
      const reply = await call<PlanPreviewResult & { error?: StructuredError }>("orch_plan_preview", { cwd: directory, subtasks });
      const saved = existsSync(savedPlanLog) ? (await readFile(savedPlanLog, "utf8")).split("\n").filter(Boolean) : [];
      return { ...reply, saved };
    };
    let previews = 0;
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const full = (await preview(undefined)).data as unknown as Record<string, any>;
    expect(full.launchable).toBe(true);
    expect(full.markdown_table).toEqual(expect.any(String));
    expect(full.items.some((item: { alternatives?: unknown }) => item.alternatives !== undefined)).toBe(true);

    const { markdown_table: _table, ...noTable } = full;
    const { warnings: _warnings, ...noWarnings } = noTable;
    const bareItems = full.items.map(({ alternatives: _alternatives, ...item }: Record<string, unknown>) => item);
    const { wave_floor_p50: _waveFloors, ...noLatency } = noWarnings;
    expect(full.wave_floor_p50).toBeDefined();
    const steps = [
      { name: "full", payload: full },
      { name: "no markdown_table", payload: noTable },
      { name: "no warnings", payload: noWarnings },
      { name: "no alternatives", payload: { ...noWarnings, items: bareItems } },
      { name: "no wave_floor_p50", payload: { ...noLatency, items: bareItems } },
    ];
    expect(steps.map((step) => bytes(step.payload))).toEqual([...steps.map((step) => bytes(step.payload))].sort((a, b) => b - a));
    expect(new Set(steps.map((step) => bytes(step.payload))).size).toBe(steps.length);

    const savedPlans = new Set<string>();
    for (const [index, step] of steps.entries()) {
      const reply = await preview(bytes(step.payload));
      expect(reply.isError, step.name).toBe(false);
      const data = reply.data as unknown as Record<string, any>;
      expect(data.launchable, step.name).toBe(true);
      expect(data.plan_id, step.name).toMatch(/^plan_/);
      expect(Object.hasOwn(data, "markdown_table"), step.name).toBe(index === 0);
      expect(Object.hasOwn(data, "warnings"), step.name).toBe(index <= 1);
      expect(data.items.some((item: Record<string, unknown>) => Object.hasOwn(item, "alternatives")), step.name).toBe(index <= 2);
      expect(Object.hasOwn(data, "wave_floor_p50"), step.name).toBe(index < steps.length - 1);
      expect(data.items, step.name).toHaveLength(subtasks.length);
      // A degraded plan is still saved, so its plan_id can be launched.
      const launched = await call<JobRecord>("orch_run", { plan_id: data.plan_id, subtask_id: "t0", cwd: directory, prompt: "complete" });
      expect(launched, step.name).toMatchObject({ isError: false, data: { status: "completed" } });
      // The plan is saved in the server's cache exactly once, under the ID that was returned.
      expect(reply.saved, step.name).toEqual([data.plan_id]);
      savedPlans.add(data.plan_id);
    }
    expect(savedPlans.size).toBe(steps.length);

    // Below the smallest step the generic error is returned and the plan is not saved.
    const tooSmall = await preview(bytes(steps.at(-1)!.payload) - 1);
    expect(tooSmall).toMatchObject({ isError: true, data: { error: { code: "INTERNAL_ERROR", message: expect.stringContaining("max_mcp_output_bytes") } } });
    // An oversized reply must not leave behind a plan_id the host never received.
    expect(tooSmall.saved).toEqual([]);
  }, 60_000);

  it("marks an idempotency conflict unsafe to reroute and preserves the original job", async () => {
    await connect();
    const client_request_id = "same-request";
    const original = await run("complete", { client_request_id });
    expect(original.data.status).toBe("completed");
    const conflict = await run("changed", { client_request_id });
    expect(conflict).toMatchObject({ isError: true, data: { error: { code: "IDEMPOTENCY_CONFLICT", safe_to_reroute: false } } });
    const status = await call<StatusResponse>("orch_status");
    expect(status.data.jobs).toMatchObject([{ job_id: original.data.job_id, status: "completed" }]);
  });

  it("limits the serialized bytes of job and log replies while preserving UTF-8 and offsets", async () => {
    await connect();
    const output = await run("large");
    expect(output).toMatchObject({
      isError: false, data: { status: "completed", result: { truncated: true } },
    });
    expect(Buffer.byteLength(output.text)).toBeLessThanOrEqual(24_000);
    const first = await call<LogChunk>("orch_logs", { job_id: output.data.job_id });
    expect(first).toMatchObject({ isError: false, data: { eof: false, offset_bytes: 0 } });
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(24_000);
    const log = Buffer.from(LOG_PAYLOAD);
    expect(first.data.text).toBe(log.subarray(0, first.data.next_offset_bytes).toString("utf8"));
    const next = await call<LogChunk>("orch_logs", {
      job_id: output.data.job_id, offset_bytes: first.data.next_offset_bytes, limit_bytes: 8,
    });
    expect(next.data.text).toBe(log.subarray(next.data.offset_bytes, next.data.next_offset_bytes).toString("utf8"));
  });

  it("blocks recursion at ORCH_DEPTH=1 before creating a job", async () => {
    await connect({ depth: "1" });
    const reply = await call<{ error: StructuredError }>("orch_run", {
      cwd: directory, model: MODEL, mode: "readonly", prompt: "unused",
    });
    expect(reply).toMatchObject({ isError: true, data: { error: { code: "RECURSION_BLOCKED" } } });
    expect((await call<StatusResponse>("orch_status")).data).toEqual({ active_count: 0, queued_count: 0, jobs: [] });
    expect(existsSync(stateDir)).toBe(false);
  });

  it("cancels and reaps active jobs and stops queued jobs on stdin EOF", async () => {
    const transport = await connect({ observeExit: true });
    const serverPid = transport.pid!;
    const active = await run("hold", { async: true });
    const childPid = await mockPid();
    const queued = await run("complete", { async: true });
    expect(queued.data.status).toBe("queued");
    expect(isAlive(serverPid)).toBe(true);

    try {
      await client!.close();
      expect(await readFile(join(directory, "server.exit"), "utf8")).toBe("0");
      expect(existsSync(join(directory, "server.sigterm"))).toBe(false);
      expect(isAlive(serverPid)).toBe(false);
      expect(isAlive(childPid)).toBe(false);
      for (const { data: job } of [active, queued]) {
        const meta = JSON.parse(await readFile(join(job.log_path, "meta.json"), "utf8"));
        expect(meta).toMatchObject({ status: "cancelled", error: { code: "CANCELLED" } });
      }
    } finally {
      // Reap any orphan from a failing EOF test without disturbing other processes.
      if (isAlive(childPid)) process.kill(childPid, "SIGKILL");
    }
  }, 10_000);
});

describe("orch_status hold calibration over in-memory MCP", () => {
  const initialCap = 40_000;
  const hostLimit = 35_000;
  const learnedCap = 20_000;
  const progressInterval = 250;
  const waitArgs = { job_ids: ["live"], until: "any_terminal", wait_ms: 600_000 };
  let client: Client;
  let server: ReturnType<typeof createOrchestratorMcpServer>;
  let protocolErrors: string[];
  let progressFrames: unknown[];
  let configManager: ConfigManager;
  let adapterRegistry: AdapterRegistry;
  let runner: OrchestratorRunner<PlanPreviewResult>;
  let stateDir: string;
  let liveJob: JobRecord;
  let waitDetailed: ReturnType<typeof vi.fn<(options: WaitForStatusOptions) => Promise<WaitForStatusResult>>>;

  beforeEach(async () => {
    vi.stubEnv("ORCH_MCP_MAX_WAIT_MS", undefined);
    configManager = new ConfigManager({
      defaultPath: join(ROOT, "defaults", "catalog.toml"), userPath: join(ROOT, "defaults", "test-overrides.toml"),
    });
    const config = configManager.load();
    adapterRegistry = new AdapterRegistry();
    // Job state lives under a temporary directory, never the host's ~/.local/state/orchestrator-mcp.
    stateDir = await mkdtemp(join(tmpdir(), "orch-mcp-calibration-"));
    runner = new OrchestratorRunner<PlanPreviewResult>({
      configManager, adapterRegistry,
      runsDir: join(stateDir, "runs"), worktreesDir: join(stateDir, "worktrees"), locksDir: join(stateDir, "locks"),
    });
    liveJob = {
      job_id: "live", version: 2, status: "running", harness: "codex", driver: "codex",
      model: MODEL, cli_model: MODEL, effort: "medium", mode: "readonly", isolation: "shared",
      security_guarantee: "os_sandbox", cwd: ROOT, effective_cwd: ROOT, log_path: ROOT, warnings: [],
      created_at: new Date().toISOString(),
    };
    vi.spyOn(configManager, "reloadIfChanged").mockReturnValue({
      ...config, defaults: { ...config.defaults, mcp_max_wait_sec: 0 }, harnesses: {},
    });
    vi.spyOn(runner, "listJobs").mockReturnValue([liveJob]);
    // orch_status rejects a call whose job_ids are all unknown, so the fixture IDs it waits on must exist.
    vi.spyOn(runner, "getJob").mockImplementation((jobId) => runner.listJobs().find((entry) => entry.job_id === jobId) ??
      (["other", "failed"].includes(jobId) ? { ...liveJob, job_id: jobId } : undefined));
    waitDetailed = vi.fn(({ waitMs = 0, signal }) => new Promise<WaitForStatusResult>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve({
          jobs: [liveJob], cursor: "opaque-fixture-cursor", wakeReason: "deadline",
          heldMs: waitMs, changedJobIds: [], activity: {},
        });
      }, waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    }));
    vi.spyOn(runner, "waitForStatusDetailed").mockImplementation(waitDetailed);

    client = new Client({ name: "orch-calibration-smoke", version: "1.0.0" });
    protocolErrors = [];
    progressFrames = [];
    client.onerror = (error) => { protocolErrors.push(error.message); };
    server = createOrchestratorMcpServer({
      configManager, adapterRegistry, runner,
      initialHoldCapMs: initialCap, maxHoldCapMs: 180_000, progressIntervalMs: progressInterval, settleMs: 100,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const send = serverTransport.send.bind(serverTransport);
    vi.spyOn(serverTransport, "send").mockImplementation((message, options) => {
      if ("method" in message && message.method === "notifications/progress") progressFrames.push(message);
      return send(message, options);
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  });

  afterEach(async () => {
    try {
      await client?.close();
      await server?.close();
      expect(protocolErrors).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      try {
        await runner?.shutdown();
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    }
  });

  async function hold(args: Record<string, unknown> = waitArgs, options: RequestOptions = {}) {
    const reply = await client.callTool({ name: "orch_status", arguments: args }, undefined, { timeout: 600_000, ...options });
    expect(reply.isError).toBeFalsy();
    const content = (reply.content as Array<{ text: string }>)[0];
    return JSON.parse(content.text) as {
      wake_reason: string;
      held_ms: number;
      cursor?: string;
      jobs: Array<{ job_id: string; status: string }>;
      omitted_jobs?: number;
      next?: { args: Record<string, unknown> };
    };
  }

  it("clamps a hold without a progress token and sends no progress frames", async () => {
    const reply = hold();
    await vi.advanceTimersByTimeAsync(initialCap);
    expect(await reply).toMatchObject({ wake_reason: "deadline", held_ms: initialCap });
    expect(waitDetailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ waitMs: initialCap }));
    expect(progressFrames).toEqual([]);
  });

  it.each(["abort", "timeout"] as const)("learns a shorter cap from an SDK %s", async (reason) => {
    const controller = new AbortController();
    const pending = hold(waitArgs, reason === "abort" ? { signal: controller.signal } : { timeout: hostLimit });
    const rejected = expect(pending).rejects.toThrow(reason === "abort" ? "host stopped waiting" : "Request timed out");
    await vi.advanceTimersByTimeAsync(hostLimit);
    if (reason === "abort") controller.abort(new Error("host stopped waiting"));
    await rejected;
    expect(waitDetailed.mock.calls[0][0].signal?.aborted).toBe(true);

    const next = hold();
    await vi.advanceTimersByTimeAsync(learnedCap);
    expect(await next).toMatchObject({ wake_reason: "deadline", held_ms: learnedCap });
    expect(waitDetailed.mock.calls[1][0].waitMs).toBe(learnedCap);
  });

  async function orchRun(args: Record<string, unknown>, options: RequestOptions = {}) {
    return client.callTool({ name: "orch_run", arguments: { prompt: "p", cwd: ROOT, model: MODEL, ...args } }, undefined, { timeout: 600_000, ...options });
  }

  it("never gives orch_run the status cap a progress token ramped, because orch_run sends no progress heartbeat", async () => {
    // Two orch_status holds with progress ramp the status cap to its third step.
    let args: Record<string, unknown> = waitArgs;
    for (const cap of [initialCap, 90_000]) {
      const pending = hold(args, { onprogress() {} });
      await vi.advanceTimersByTimeAsync(cap);
      args = (await pending).next!.args;
    }
    const run = vi.spyOn(runner, "run").mockResolvedValue(liveJob);
    for (const options of [{ onprogress() {} }, {}]) {
      run.mockClear();
      expect((await orchRun({}, options)).isError).toBeFalsy();
      expect(run.mock.calls[0][0].wait_ms, JSON.stringify(Object.keys(options))).toBe(initialCap);
    }
    // An explicit wait_ms below the cap still wins; one above it is lowered to the same cap.
    run.mockClear();
    await orchRun({ wait_ms: 600_000 }, { onprogress() {} });
    expect(run.mock.calls[0][0].wait_ms).toBe(initialCap);
  });

  it("holds a replayed orch_run under the same cap and learns a shorter one when the host drops that wait", async () => {
    const run = vi.spyOn(runner, "run").mockResolvedValue(liveJob);
    const replayArgs = { client_request_id: "replay-1", wait_ms: 600_000 };
    expect((await orchRun(replayArgs)).isError).toBeFalsy();
    expect(run).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const replay = orchRun(replayArgs, { signal: controller.signal });
    const rejected = expect(replay).rejects.toThrow("host stopped waiting");
    await vi.advanceTimersByTimeAsync(hostLimit);
    controller.abort(new Error("host stopped waiting"));
    await rejected;
    // The replay answered from the ledger (no second run), waited under the one deadline, and its drop lowered the cap.
    expect(run).toHaveBeenCalledTimes(1);
    expect(waitDetailed.mock.calls[0][0]).toMatchObject({ waitMs: initialCap });
    const next = hold();
    await vi.advanceTimersByTimeAsync(learnedCap);
    expect(await next).toMatchObject({ wake_reason: "deadline", held_ms: learnedCap });
    expect(waitDetailed.mock.calls[1][0].waitMs).toBe(learnedCap);

    // The learned cap bounds the next orch_run too.
    run.mockClear();
    await orchRun({ client_request_id: "after-learning" });
    expect(run.mock.calls[0][0].wait_ms).toBe(learnedCap);
  });

  it("learns a shorter cap when the host drops a first orch_run wait, and tells the runner to keep the live job", async () => {
    const run = vi.spyOn(runner, "run").mockImplementation(({ signal }) => new Promise<JobRecord>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const controller = new AbortController();
    const pending = orchRun({}, { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow("host stopped waiting");
    await vi.advanceTimersByTimeAsync(hostLimit);
    controller.abort(new Error("host stopped waiting"));
    await rejected;
    expect(run.mock.calls[0][0]).toMatchObject({ detachOnAbort: true, wait_ms: initialCap });

    const next = hold();
    await vi.advanceTimersByTimeAsync(learnedCap);
    expect(await next).toMatchObject({ held_ms: learnedCap });
  });

  it("ramps every continuation with progress and retains the conservative tokenless ceiling", async () => {
    let args: Record<string, unknown> = waitArgs;
    for (const cap of [initialCap, 90_000, 180_000]) {
      const pending = hold(args, { onprogress() {} });
      await vi.advanceTimersByTimeAsync(cap);
      const reply = await pending;
      expect(reply).toMatchObject({ wake_reason: "deadline", held_ms: cap, next: { args: { cursor: expect.any(String) } } });
      args = reply.next!.args;
    }
    expect(progressFrames.length).toBeGreaterThan(0);
    progressFrames.length = 0;
    const tokenless = hold();
    await vi.advanceTimersByTimeAsync(initialCap);
    expect(await tokenless).toMatchObject({ wake_reason: "deadline", held_ms: initialCap });
    expect(progressFrames).toEqual([]);
  });

  it("applies a learned cap immediately when a same-scope hold replaces an abandoned one", async () => {
    const abandoned = hold();
    await vi.advanceTimersByTimeAsync(hostLimit);
    const replacement = hold();
    await vi.advanceTimersByTimeAsync(initialCap);
    expect(await abandoned).toMatchObject({ wake_reason: "cancelled" });
    expect(await replacement).toMatchObject({ wake_reason: "deadline", held_ms: learnedCap });
    expect(waitDetailed.mock.calls[1][0].waitMs).toBe(learnedCap);
  });

  it("continues filtered waits within the same plan independently", async () => {
    const first = { ...waitArgs, plan_id: "plan", job_ids: ["live"], wait_ms: 100 };
    const second = { ...first, job_ids: ["other"] };
    const results = Promise.all([hold(first), hold(second)]);
    const [replies] = await Promise.all([results, vi.advanceTimersByTimeAsync(100)]);
    expect(replies).toMatchObject([first, second].map((args) => ({
      wake_reason: "deadline", next: { args },
    })));
  });

  it("advances the ramp one step when concurrent holds finish on the same step", async () => {
    const withProgress = { onprogress() {} };
    const holds = Promise.all([
      hold({ ...waitArgs, job_ids: ["live"] }, withProgress), hold({ ...waitArgs, job_ids: ["other"] }, withProgress),
    ]);
    await Promise.all([holds, vi.advanceTimersByTimeAsync(initialCap)]);
    const third = hold(waitArgs, withProgress);
    await vi.advanceTimersByTimeAsync(90_000);
    await third;
    expect(waitDetailed.mock.calls.map(([options]) => options.waitMs)).toEqual([initialCap, initialCap, 90_000]);
  });

  it("keeps holds with a different until mode independent and does not shrink the cap", async () => {
    const first = hold({ ...waitArgs, until: "any_terminal" });
    await vi.advanceTimersByTimeAsync(20_000);
    const second = hold({ ...waitArgs, until: "all_terminal" });
    await vi.advanceTimersByTimeAsync(initialCap);
    expect(await first).toMatchObject({ wake_reason: "deadline", held_ms: initialCap });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await second).toMatchObject({ wake_reason: "deadline", held_ms: initialCap });
    expect(waitDetailed.mock.calls.map(([options]) => options.waitMs)).toEqual([initialCap, initialCap]);
  });

  it("raises a learned cap after two clean holds at that cap", async () => {
    const controller = new AbortController();
    const pending = hold(waitArgs, { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow("host stopped waiting");
    await vi.advanceTimersByTimeAsync(hostLimit);
    controller.abort(new Error("host stopped waiting"));
    await rejected;

    for (let clean = 0; clean < 2; clean++) {
      const next = hold();
      await vi.advanceTimersByTimeAsync(learnedCap);
      await next;
    }
    const recovered = hold();
    await vi.advanceTimersByTimeAsync(30_000);
    await recovered;
    expect(waitDetailed.mock.calls.map(([options]) => options.waitMs)).toEqual([initialCap, learnedCap, learnedCap, 30_000]);
  });

  it("does not move the cursor past terminal jobs omitted by the byte budget", async () => {
    const jobs = Array.from({ length: 40 }, (_, index): JobRecord => ({
      ...liveJob, job_id: `done-${index}`, status: "completed", version: 3,
    }));
    const firstSeq = 10;
    vi.mocked(configManager.reloadIfChanged).mockReturnValue({
      ...configManager.getSnapshot(), defaults: { ...configManager.getSnapshot().defaults, mcp_max_wait_sec: 0, max_mcp_output_bytes: 2_000 },
      harnesses: {},
    });
    waitDetailed.mockResolvedValue({
      jobs, cursor: "boot:500", wakeReason: "terminal", heldMs: 0, activity: {},
      changedJobIds: jobs.map((job) => job.job_id),
      jobSeqs: Object.fromEntries(jobs.map((job, index) => [job.job_id, { changeSeq: firstSeq + index, terminalSeq: firstSeq + index }])),
    });
    const reply = await hold({ until: "any_terminal", wait_ms: 100, plan_id: "plan" });
    expect(reply.omitted_jobs).toBeGreaterThan(0);
    expect(reply.jobs.length + reply.omitted_jobs!).toBe(jobs.length);
    // The first omitted job has terminalSeq firstSeq + shown, so the cursor stops just before it.
    expect(reply.cursor).toBe(`boot:${firstSeq + reply.jobs.length - 1}`);
  });

  it("pages through every terminal job the byte budget omitted by following next, without skipping a result", async () => {
    const jobs = Array.from({ length: 30 }, (_, index): JobRecord => ({
      ...liveJob, job_id: `page-${index}`, status: "completed", version: 3,
      result: { summary: `answer ${index}`, duration_ms: 1, truncated: false } as JobRecord["result"],
    }));
    const firstSeq = 10;
    vi.mocked(configManager.reloadIfChanged).mockReturnValue({
      ...configManager.getSnapshot(), defaults: { ...configManager.getSnapshot().defaults, mcp_max_wait_sec: 0, max_mcp_output_bytes: 2_500 },
      harnesses: {},
    });
    vi.spyOn(runner, "getJob").mockImplementation((jobId) => jobs.find((entry) => entry.job_id === jobId));
    // Serves only the jobs whose terminal sequence is above the caller's cursor, like the real runner.
    waitDetailed.mockImplementation(async ({ cursor }) => {
      const seen = cursor?.startsWith("boot:") ? Number(cursor.slice("boot:".length)) : -1;
      const unseen = jobs.filter((_job, index) => firstSeq + index > seen);
      return {
        jobs: unseen, cursor: `boot:${firstSeq + jobs.length - 1}`, wakeReason: "terminal", heldMs: 0, activity: {},
        changedJobIds: unseen.map((job) => job.job_id),
        jobSeqs: Object.fromEntries(jobs.map((job, index) => [job.job_id, { changeSeq: firstSeq + index, terminalSeq: firstSeq + index }])),
      };
    });
    const collected: string[] = [];
    let args: Record<string, unknown> = { until: "any_terminal", wait_ms: 100, plan_id: "plan" };
    let rounds = 0;
    for (; rounds < jobs.length + 1; rounds++) {
      const reply = await hold(args) as Awaited<ReturnType<typeof hold>> & { pending_count: number; unseen_count?: number };
      collected.push(...reply.jobs.map((job) => job.job_id));
      expect(reply.pending_count).toBe(0);
      if (reply.omitted_jobs === undefined) {
        expect(reply).not.toHaveProperty("unseen_count");
        expect(reply).not.toHaveProperty("next");
        break;
      }
      expect(reply.unseen_count).toBe(reply.omitted_jobs);
      expect(reply.next).toMatchObject({ args: { plan_id: "plan", until: "any_terminal", wait_ms: 100, cursor: reply.cursor } });
      args = reply.next!.args;
    }
    expect(rounds).toBeGreaterThan(0);
    expect(collected).toEqual(jobs.map((job) => job.job_id));
  });

  it("waits for any_change without plan_id or job_ids when wait_ms is positive and returns a cursor", async () => {
    const waiting = hold({ until: "any_change", wait_ms: 100, cursor: "boot:5" });
    await vi.advanceTimersByTimeAsync(100);
    expect(await waiting).toMatchObject({ wake_reason: "deadline", cursor: "opaque-fixture-cursor" });
    expect(waitDetailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      until: "any_change", waitMs: 100, cursor: "boot:5", jobIds: undefined, planId: undefined,
    }));

    waitDetailed.mockClear();
    const [instant] = await Promise.all([hold({ until: "any_change", cursor: "boot:5" }), vi.advanceTimersByTimeAsync(1)]);
    expect(instant).toMatchObject({ cursor: "opaque-fixture-cursor" });
    expect(waitDetailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ waitMs: 0 }));
  });

  it("survives a synchronous probeHarness throw without leaking the health ceiling timer", async () => {
    const config = configManager.getSnapshot();
    vi.mocked(configManager.reloadIfChanged).mockReturnValue({ ...config, harnesses: { codex: config.harnesses.codex } });
    vi.spyOn(adapterRegistry, "probeHarness").mockImplementation(() => { throw new Error("synchronous adapter failure"); });
    const failed: JobRecord = {
      ...liveJob, job_id: "failed", status: "failed", role: "research",
      error: { code: "QUOTA_EXCEEDED", message: "Synthetic quota failure", retryable: false },
    };
    waitDetailed.mockResolvedValue({
      jobs: [failed], cursor: "opaque-fixture-cursor", wakeReason: "terminal", heldMs: 0, changedJobIds: ["failed"], activity: {},
    });
    const baseline = vi.getTimerCount();
    const reply = await hold({ ...waitArgs, job_ids: ["failed"] });
    expect(reply.jobs).toMatchObject([{ job_id: "failed", status: "failed" }]);
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it("keeps progress alive through the health ceiling and probes only uncached harnesses", async () => {
    const config = configManager.getSnapshot();
    const { codex, claude } = config.harnesses;
    const health = (id: "codex" | "claude"): HarnessHealth => ({
      harness: id, driver: id, enabled: true, installed: true, auth_status: "ready",
      security_guarantees: adapterRegistry.get(id).securityGuarantees, checked_at: new Date().toISOString(),
    });
    vi.spyOn(adapterRegistry.get("claude"), "probe").mockResolvedValue(health("claude"));
    await adapterRegistry.probeHarness("claude", claude);
    vi.spyOn(adapterRegistry.get("codex"), "probe").mockImplementation(() =>
      new Promise((resolve) => setTimeout(() => resolve(health("codex")), 10_000)));
    const probeHarness = vi.spyOn(adapterRegistry, "probeHarness");
    vi.mocked(configManager.reloadIfChanged).mockReturnValue({ ...config, harnesses: { codex, claude } });
    const failed: JobRecord = {
      ...liveJob, job_id: "failed", status: "failed", role: "research",
      error: { code: "QUOTA_EXCEEDED", message: "Synthetic quota failure", retryable: false },
    };
    waitDetailed.mockResolvedValue({
      jobs: [liveJob, failed], cursor: "opaque-fixture-cursor", wakeReason: "terminal",
      heldMs: 0, changedJobIds: [failed.job_id], activity: {},
    });
    const args = { ...waitArgs, job_ids: [liveJob.job_id, failed.job_id] };
    const expected = {
      wake_reason: "terminal",
      jobs: [{ job_id: "failed", status: "failed", error: {
        suggested_alternatives: expect.arrayContaining([expect.objectContaining({ harness: "claude" })]),
      } }, { job_id: "live", status: "running" }],
    };
    const pending = hold(args, { timeout: 1_500, resetTimeoutOnProgress: true, onprogress() {} });
    const [reply] = await Promise.all([pending, vi.advanceTimersByTimeAsync(2_000)]);
    expect(reply).toMatchObject(expected);
    expect(progressFrames.length).toBeGreaterThan(1);
    expect(probeHarness.mock.calls.map(([id]) => id)).toEqual(["codex"]);

    const framesAtResult = progressFrames.length;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(progressFrames).toHaveLength(framesAtResult);
    // With both entries cached, no timer needs to run to produce the next response.
    await expect(hold(args)).resolves.toMatchObject(expected);
    expect(probeHarness).toHaveBeenCalledTimes(1);
  });

  it("does not let an older plan's exclusions mark an unfiltered status exhausted while another harness is healthy", async () => {
    const config = configManager.getSnapshot();
    const { codex, claude } = config.harnesses;
    vi.spyOn(adapterRegistry, "probeHarness").mockImplementation(async (harnessId) => ({
      harness: harnessId, driver: harnessId as "codex" | "claude", enabled: true, installed: true, auth_status: "ready",
      security_guarantees: adapterRegistry.get(harnessId as "codex" | "claude").securityGuarantees, checked_at: new Date().toISOString(),
    }));
    vi.mocked(configManager.reloadIfChanged).mockReturnValue({ ...config, harnesses: { codex, claude } });
    // Claude is cooling down after the failure and the old plan excluded codex, which is still healthy.
    vi.spyOn(runner, "getRuntimeDegradations").mockReturnValue([{
      harness: "claude", code: "QUOTA_EXCEEDED", raw_error: "usage limit", scope: "harness",
      failed_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(),
    }]);
    vi.spyOn(runner, "getPlan").mockImplementation((id) => (id === "old-plan"
      ? { plan_id: "old-plan", items: [], exclude_harnesses: ["codex"] } as unknown as PlanPreviewResult : undefined));
    const failed: JobRecord = {
      ...liveJob, job_id: "failed", status: "failed", harness: "claude", driver: "claude", model: "claude-opus-5-5",
      plan_id: "old-plan", exclude_harnesses: ["codex"],
      error: { code: "QUOTA_EXCEEDED", message: "Synthetic quota failure", retryable: false },
    };
    vi.mocked(runner.listJobs).mockReturnValue([failed]);
    const status = async (args: Record<string, unknown>) => {
      const reply = await client.callTool({ name: "orch_status", arguments: args }, undefined, { timeout: 600_000 });
      return JSON.parse((reply.content as Array<{ text: string }>)[0].text) as { delegation?: { state: string }; jobs: JobRecord[] };
    };

    const unfiltered = await status({});
    expect(unfiltered.delegation).toBeUndefined();
    // The job's own error stays scoped to its plan, and an explicit plan_id evaluates that plan's exclusions.
    expect(unfiltered.jobs[0].error?.delegation_state).toBe("exhausted");
    expect((await status({ plan_id: "old-plan" })).delegation).toMatchObject({ state: "exhausted", usable_count: 0 });
  });

  describe("progress heartbeat during slow reply enrichment", () => {
    const planArgs = { plan_id: "slow-plan", until: "any_terminal", wait_ms: 600_000 };
    const ENRICHMENT_MS = 1_100;

    beforeEach(() => {
      vi.spyOn(runner, "getPlan").mockImplementation((id) => (id === "slow-plan"
        ? { plan_id: "slow-plan", items: [] } as unknown as PlanPreviewResult : undefined));
      vi.spyOn(runner, "getPlanProgress").mockImplementation(() => new Promise<PlanProgressSummary | undefined>((resolve) => {
        setTimeout(() => resolve(undefined), ENRICHMENT_MS);
      }));
    });

    const planJob = (patch: Partial<JobRecord>): JobRecord => ({ ...liveJob, plan_id: "slow-plan", ...patch });
    const doneJob = () => planJob({
      job_id: "done", status: "completed", result: { summary: "ok", duration_ms: 5, truncated: false } as JobRecord["result"],
    });

    async function holdThroughEnrichment() {
      const pending = hold(planArgs, { timeout: 5_000, resetTimeoutOnProgress: true, onprogress() {} });
      const [reply] = await Promise.all([pending, vi.advanceTimersByTimeAsync(ENRICHMENT_MS + 500)]);
      return reply;
    }

    it("emits no progress frame when the wait returned at once with every job terminal", async () => {
      const done = doneJob();
      vi.mocked(runner.listJobs).mockReturnValue([done]);
      waitDetailed.mockResolvedValue({
        jobs: [done], cursor: "opaque-fixture-cursor", wakeReason: "all_terminal", heldMs: 0, changedJobIds: [done.job_id], activity: {},
      });
      expect(await holdThroughEnrichment()).toMatchObject({ jobs: [{ job_id: "done", status: "completed" }] });
      expect(runner.getPlanProgress).toHaveBeenCalled();
      expect(progressFrames).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(progressFrames).toEqual([]);
    });

    it.each([
      ["a job is still active", 0, () => [planJob({ job_id: "live" })]],
      ["the wait really held", 50, () => [doneJob()]],
    ] as const)("keeps keepalive frames flowing through slow enrichment when %s", async (_label, heldMs, makeJobs) => {
      const jobs = makeJobs();
      vi.mocked(runner.listJobs).mockReturnValue(jobs);
      waitDetailed.mockResolvedValue({
        jobs, cursor: "opaque-fixture-cursor", wakeReason: "terminal", heldMs, changedJobIds: jobs.map((entry) => entry.job_id), activity: {},
      });
      await holdThroughEnrichment();
      expect(progressFrames.length).toBeGreaterThanOrEqual(1);
      const framesAtReply = progressFrames.length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(progressFrames).toHaveLength(framesAtReply);
    });
  });
});
