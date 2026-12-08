import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { clearRegisteredSecretValues, registerSecretValues } from "../../src/logging.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import type { ToolDependencies } from "../../src/mcp/tools.js";
import type { PlanPreviewResult } from "../../src/planner/preview.js";
import { JobStore } from "../../src/runtime/job-store.js";
import type { PlanProgressSummary } from "../../src/runtime/plan-ledger.js";
import type { JobRecord, ReviewExhaustedDetails } from "../../src/types.js";

type Runner = ToolDependencies["runner"];
type PreviewItem = PlanPreviewResult["items"][number] & { role: string };
type PreviewReply = Omit<PlanPreviewResult, "items"> & { items: PreviewItem[]; ignored_arguments?: string[] };

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const PLAN_ID = "plan_evolution";
const CREATED_AT = "2026-11-28T00:00:00.000Z";
const VERDICT = { decision: "approve", reasons: ["Matches the specification."], must_fix: [] };
const REVIEW = { id: "reviewer", task_type: "review" };
const execFileAsync = promisify(execFile);

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    job_id: "job_1", plan_id: PLAN_ID, subtask_id: "reviewer", version: 3, status: "completed",
    harness: "codex", driver: "codex", model: "gpt-6.2-sol", cli_model: "test", effort: "medium",
    mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: "/tmp", effective_cwd: "/tmp",
    log_path: "/tmp/runs/job_1", created_at: CREATED_AT, warnings: [], ...overrides,
  };
}

function result(summary: string, extra: Partial<NonNullable<JobRecord["result"]>> = {}): JobRecord["result"] {
  return { summary, truncated: false, total_output_bytes: Buffer.byteLength(summary), exit_code: 0, duration_ms: 20, ...extra };
}

function progress(overrides: Partial<PlanProgressSummary> = {}): PlanProgressSummary {
  return {
    plan_id: PLAN_ID, total_nodes: 2, completed_nodes: 1, running_nodes: 0, queued_nodes: 0, failed_nodes: 0,
    pending_nodes: 1, waves: [["completed"], ["pending"]], ready: ["pending"], blocked: {}, failed_blocking: [],
    unintegrated: [], unverified: [], stalled_jobs: [],
    next_actions: [{ tool: "orch_run", args: { plan_id: PLAN_ID, launch: "ready" }, reason: "Start the pending node." }],
    ...overrides,
  };
}

describe("Wave 3B MCP tools", () => {
  let root: string;
  let client: Client;
  let server: ReturnType<typeof createOrchestratorMcpServer>;
  let configManager: ConfigManager;
  let runner: ReturnType<typeof mockRunner>;

  function mockRunner() {
    return {
      savePlan: vi.fn<Runner["savePlan"]>(), getPlan: vi.fn<Runner["getPlan"]>(),
      getRuntimeDegradations: vi.fn<Runner["getRuntimeDegradations"]>(() => []),
      clearRuntimeDegradations: vi.fn<Runner["clearRuntimeDegradations"]>(),
      run: vi.fn<Runner["run"]>(), getJob: vi.fn<Runner["getJob"]>(), listJobs: vi.fn<Runner["listJobs"]>(() => []),
      waitForStatus: vi.fn<Runner["waitForStatus"]>(async () => []),
      waitForStatusDetailed: vi.fn<NonNullable<Runner["waitForStatusDetailed"]>>(),
      readLogs: vi.fn<Runner["readLogs"]>(), cancelJob: vi.fn<Runner["cancelJob"]>(),
      shutdown: vi.fn<Runner["shutdown"]>(),
      getPersistedPlan: vi.fn<NonNullable<Runner["getPersistedPlan"]>>(),
      getPlanProgress: vi.fn<NonNullable<Runner["getPlanProgress"]>>(),
      getJudgeLabelMap: vi.fn<NonNullable<Runner["getJudgeLabelMap"]>>(),
      launchReady: vi.fn<NonNullable<Runner["launchReady"]>>(),
      cancelPlan: vi.fn<NonNullable<Runner["cancelPlan"]>>(),
      integrate: vi.fn<NonNullable<Runner["integrate"]>>(),
      // The runner's own environment decides the depth gate, so these tests never depend on the host's ORCH_DEPTH.
      recursionLimitError: vi.fn<NonNullable<Runner["recursionLimitError"]>>(() => null),
    } satisfies Runner;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-wave3b-")));
    configManager = new ConfigManager({ defaultPath: CATALOG_PATH, userPath: join(root, "config.toml") });
    const adapterRegistry = new AdapterRegistry();
    vi.spyOn(adapterRegistry, "probeHarness").mockImplementation(async (id, harness) => ({
      harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
      security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: CREATED_AT,
    }));
    vi.spyOn(adapterRegistry, "getCachedHealth").mockImplementation((id, harness) => ({
      harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
      security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: CREATED_AT,
    }));
    runner = mockRunner();
    server = createOrchestratorMcpServer({ configManager, adapterRegistry, runner, settleMs: 0 });
    client = new Client({ name: "wave3b", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    try {
      await client.close();
      await server.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { data: JSON.parse(text) as T, text, isError: reply.isError === true };
  }

  function limitOutput(bytes: number) {
    const config = configManager.reloadIfChanged();
    vi.spyOn(configManager, "reloadIfChanged").mockReturnValue({
      ...config, defaults: { ...config.defaults, max_mcp_output_bytes: bytes },
    });
  }

  it("publishes exactly seven flat tool schemas", async () => {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      "orch_cancel", "orch_catalog", "orch_integrate", "orch_logs", "orch_plan_preview", "orch_run", "orch_status",
    ]);
    for (const { name, inputSchema } of tools) {
      expect(JSON.stringify(inputSchema), name).not.toMatch(/"anyOf"|"oneOf"|"null"|"type":\s*\[/);
    }
  });

  it("advertises verification and captured diffs in the MCP instructions and setup guide", async () => {
    const instructions = client.getInstructions();
    expect(instructions).toContain("check -> stage -> verify -> apply or discard");
    expect(instructions).toContain("result_commit");
    expect(instructions).not.toContain("by name only");
    const guide = await readFile(join(import.meta.dirname, "../../docs/AI_AGENT_GUIDE.md"), "utf8");
    expect(guide).toMatch(/must list 7 tools[^\n]*`orch_integrate`/);
    expect(guide).not.toMatch(/\b6 tools\b|\b23 (?:canonical )?roles\b|untracked files by name only/);
  });

  it("awaits durable plan storage and skips the legacy writer when persistence returns void", async () => {
    const started = Promise.withResolvers<PlanPreviewResult>();
    const persisted = Promise.withResolvers<void>();
    const savePlanDurable = vi.fn((plan: PlanPreviewResult) => {
      started.resolve(plan);
      return persisted.promise;
    });
    Object.assign(runner, { savePlanDurable });
    let replied = false;
    const response = call<PreviewReply>("orch_plan_preview", { subtasks: [REVIEW] }).then((reply) => {
      replied = true;
      return reply;
    });
    try {
      const plan = await Promise.race([started.promise, response.then(() => undefined)]);
      expect(plan?.plan_id).toEqual(expect.any(String));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(replied).toBe(false);
      persisted.resolve();
      expect(await response).toMatchObject({ isError: false, data: { plan_id: plan!.plan_id } });
      expect(savePlanDurable).toHaveBeenCalledOnce();
      expect(runner.savePlan).not.toHaveBeenCalled();
    } finally {
      persisted.resolve();
      await response;
    }
  });

  it("returns a persistence error without advertising an ID or trying the legacy writer", async () => {
    const savePlanDurable = vi.fn(async () => { throw new Error("Could not write the plan ledger."); });
    Object.assign(runner, { savePlanDurable });
    const reply = await call("orch_plan_preview", { subtasks: [REVIEW] });
    expect(reply).toMatchObject({ isError: true, data: { error: {
      code: "INTERNAL_ERROR", message: "Could not write the plan ledger.",
    } } });
    expect(reply.data.plan_id).toBeUndefined();
    expect(savePlanDurable).toHaveBeenCalledOnce();
    expect(runner.savePlan).not.toHaveBeenCalled();
  });

  it("uses the legacy writer once when the runner has no durable method", async () => {
    const reply = await call<PreviewReply>("orch_plan_preview", { subtasks: [REVIEW] });
    expect(reply.isError).toBe(false);
    expect(runner.savePlan).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ plan_id: reply.data.plan_id }));
  });

  it("preserves DAG, artifacts and contracts in the reply and saved plan, reporting only unknown fields", async () => {
    const reply = await call<PreviewReply>("orch_plan_preview", {
      cwd: root, auto_advance: "yes", unknown_top: "ignored",
      subtasks: [
        { id: "author", task_type: "implementation", isolation: "worktree", scope: "src/**",
          acceptance: "Add a regression test", output: "patch_report", prompt: "Implement the feature." },
        { ...REVIEW, depends_on: "author", cwd_from: "author", output: "verdict", unexpected: true,
          inputs: { from: "author", part: "diff", unexpected_edge: "ignored" } },
      ],
    });
    const author = { id: "author", wave: 1, scope: ["src/**"], acceptance: ["Add a regression test"],
      output: "patch_report", prompt: "Implement the feature." };
    const review = { id: "reviewer", wave: 2, depends_on: ["author"], cwd_from: "author", output: "verdict",
      inputs: [{ from: "author", part: "diff" }] };
    expect(reply).toMatchObject({ isError: false, data: {
      waves: [["author"], ["reviewer"]], auto_advance: true, items: [author, review],
      ignored_arguments: ["unknown_top", "subtasks[1].unexpected", "subtasks[1].inputs[0].unexpected_edge"],
    } });
    expect(runner.savePlan).toHaveBeenCalledWith(expect.objectContaining({
      plan_id: reply.data.plan_id, waves: reply.data.waves, auto_advance: true, items: [expect.objectContaining(author), expect.objectContaining(review)],
    }));
    expect(reply.data.items[1].inputs).toEqual(review.inputs);
  });

  it.each([
    { kind: "ultraplan", explorers: "3", entry: "explore_1", task_type: "research",
      waves: [["explore_1", "explore_2", "explore_3"], ["critic_synthesis"]] },
    { kind: "two_stage_review", author_task_type: "debugging", entry: "author", task_type: "debugging",
      waves: [["author"], ["spec_review"], ["code_review"]] },
    { kind: "tournament", candidates: "2", diversity: "same", judge_permutations: "2", entry: "solve@1", task_type: "implementation",
      waves: [["solve@1", "solve@2"], ["solve.judge", "solve.judge#2"]] },
  ])("expands the $kind workflow and persists its metadata", async ({ entry, waves, task_type, ...workflow }) => {
    const reply = await call<PreviewReply>("orch_plan_preview", {
      cwd: root, auto_advance: false, workflow: {
        ...workflow, subject: "Improve retries", author_prompt: "Inspect retry behavior.",
        scope: ["src"], acceptance: "Use a bounded retry count", unexpected: true,
      },
    });
    expect(reply).toMatchObject({ isError: false, data: {
      workflow_kind: workflow.kind, waves, auto_advance: false, ignored_arguments: ["workflow.unexpected"],
    } });
    expect(reply.data.items.find(({ id }) => id === entry)).toMatchObject({
      title: expect.stringContaining("Improve retries"), role: task_type, scope: ["src"],
      acceptance: ["Use a bounded retry count"], prompt: "Inspect retry behavior.",
    });
    expect(runner.savePlan).toHaveBeenCalledWith(expect.objectContaining({ workflow_kind: workflow.kind, waves, auto_advance: false }));
    if (workflow.kind === "tournament") {
      const group = {
        candidates: ["solve@1", "solve@2"], judge_ids: ["solve.judge", "solve.judge#2"], cost_multiplier: 2, diversity: "same",
      };
      expect(reply.data.tournament_groups).toEqual({ solve: group });
      expect(reply.data.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "solve@2", tournament_group: "solve", candidate_index: 2 }),
        expect.objectContaining({ id: "solve.judge#2", is_judge: true, judge_permutation: 2,
          judge_candidates: group.candidates, output: "judge" }),
      ]));
      expect(runner.savePlan).toHaveBeenCalledWith(expect.objectContaining({ tournament_groups: { solve: group } }));
    }
  });

  it.each([
    [{}, "subtask"],
    [{ workflow: {} }, "workflow.kind"],
    [{ subtasks: [{ ...REVIEW, candidates: "5" }] }, "candidates"],
    [{ subtasks: [{ ...REVIEW, judge_permutations: 3 }] }, "judge_permutations"],
    [{ workflow: { kind: "tournament", candidates: 1 } }, "candidates"],
    [{ subtasks: [{ ...REVIEW, inputs: { from: " " } }] }, "inputs"],
  ])("rejects invalid preview input without saving a plan (%j)", async (args, field) => {
    expect(await call("orch_plan_preview", args)).toMatchObject({
      isError: true, data: { error: { code: "INVALID_INPUT", message: expect.stringContaining(field) } },
    });
    expect(runner.savePlan).not.toHaveBeenCalled();
  });

  it.each(["ready", "batch", "wave", "all_ready"])("normalizes launch %s and returns ready jobs and skips", async (launch) => {
    const skipped = [{ subtask_id: "manual", reason: "No stored prompt." }];
    runner.launchReady.mockResolvedValue({ plan_id: PLAN_ID, launched: [job({ status: "queued" })], skipped });
    expect(await call("orch_run", { plan_id: PLAN_ID, launch, cwd: root, client_request_id: "batch-id" })).toMatchObject({
      isError: false, data: { plan_id: PLAN_ID, launch: "ready", launched: [{ job_id: "job_1", status: "queued" }], skipped },
    });
    expect(runner.launchReady).toHaveBeenCalledWith(PLAN_ID, { cwd: root, client_request_id_prefix: "batch-id" });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("forwards inherit_mcp and mcp_allowlist of a batch launch to the runner", async () => {
    runner.launchReady.mockResolvedValue({ plan_id: PLAN_ID, launched: [], skipped: [] });
    await call("orch_run", { plan_id: PLAN_ID, launch: "ready", mcp_allowlist: ["docs"] });
    expect(runner.launchReady).toHaveBeenLastCalledWith(PLAN_ID, expect.objectContaining({ mcp_allowlist: ["docs"] }));
    await call("orch_run", { plan_id: PLAN_ID, launch: "ready", inherit_mcp: false });
    expect(runner.launchReady).toHaveBeenLastCalledWith(PLAN_ID, expect.objectContaining({ inherit_mcp: false }));
  });

  it("requires a plan ID before batch launch", async () => {
    expect(await call("orch_run", { launch: "ready" })).toMatchObject({
      isError: true, data: { error: { code: "INVALID_INPUT", details: { missing: ["plan_id"] } } },
    });
    expect(runner.launchReady).not.toHaveBeenCalled();
  });

  it.each([
    { name: "stored prompt", subtask_id: "author", prompt: undefined, item: { prompt: "Stored command." } },
    { name: "blind judge", subtask_id: "solve.judge", prompt: "", item: { is_judge: true, judge_candidates: ["solve@1", "solve@2"] } },
  ])("admits a $name after loading the persisted plan", async ({ subtask_id, prompt, item }) => {
    runner.getPersistedPlan.mockImplementation(async () => {
      runner.getPlan.mockReturnValue({ plan_id: PLAN_ID, items: [{ id: subtask_id, ...item }] } as PlanPreviewResult);
      return undefined;
    });
    runner.run.mockImplementation(async (request) => {
      expect(runner.getPlan(PLAN_ID)?.items[0]).toMatchObject(item);
      expect(request.prompt).toBe(prompt);
      return job({ subtask_id });
    });
    expect(await call("orch_run", { plan_id: PLAN_ID, subtask_id, prompt })).toMatchObject({ isError: false });
    expect(runner.getPersistedPlan).toHaveBeenCalledWith(PLAN_ID);
    expect(runner.run).toHaveBeenCalledOnce();
  });

  it("forwards single-run contract metadata and omits the MCP-only launch selector", async () => {
    runner.getPlan.mockReturnValue({ plan_id: PLAN_ID, items: [{ id: "reviewer", cwd_from: "author" }] } as PlanPreviewResult);
    runner.run.mockResolvedValue(job());
    expect(await call("orch_run", {
      plan_id: PLAN_ID, subtask_id: "reviewer", launch: "single", output: "verdict",
      scope: "src", acceptance: "Pass tests", cwd_from: "author", prompt: "Review.",
    })).toMatchObject({ isError: false });
    const [request] = runner.run.mock.calls[0];
    expect(request).toMatchObject({ output: "verdict", scope: ["src"], acceptance: ["Pass tests"], cwd_from: "author" });
    expect(request).not.toHaveProperty("launch");
  });

  it("rejects cwd_from when the saved subtask does not select that worktree", async () => {
    runner.getPlan.mockReturnValue({ plan_id: PLAN_ID, items: [{ id: "reviewer", cwd_from: "author" }] } as PlanPreviewResult);
    for (const args of [{}, { plan_id: PLAN_ID, subtask_id: "reviewer" }]) {
      expect(await call("orch_run", { ...args, cwd_from: "other", prompt: "Review." })).toMatchObject({
        isError: true, data: { error: { code: "INVALID_INPUT", message: expect.stringContaining("cwd_from") } },
      });
    }
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("saves a large stored prompt when the response can fit only its metadata", async () => {
    const prompt = "Read the repository and review its retry mechanism. ".repeat(600);
    const reply = await call<PreviewReply>("orch_plan_preview", { subtasks: [{ ...REVIEW, prompt }] });
    expect(reply).toMatchObject({ isError: false, data: { items: [{ id: REVIEW.id, prompt_stored: true }] } });
    expect(reply.data.items[0]).not.toHaveProperty("prompt");
    expect(runner.savePlan).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ id: REVIEW.id, prompt })],
    }));
  });

  it("returns plan progress, structured verdict, judge labels and captured worktree evidence alongside truncated prose", async () => {
    const worktree = { path: "/tmp/worktree", branch: "worker", base_commit: "base", result_commit: "result",
      artifact_digest: "digest", artifact_status: "complete" as const, has_binary_files: true,
      untracked_files: ["fixture.bin"], integrated: false };
    const record = job({ contract_kind: "verdict", semantic_visibility: "streaming", worktree,
      result: result("Я".repeat(2_000), { contract: "valid", structured: VERDICT, scope_violations: ["extra.txt"] }) });
    const judge = job({ job_id: "judge_1", subtask_id: "solve.judge", contract_kind: "judge",
      result: result("", { contract: "valid", structured: { winner: "B" } }) });
    const judge_label_map = { A: "candidate_1", B: "candidate_2" };
    runner.listJobs.mockReturnValue([record, judge]);
    runner.getPlanProgress.mockResolvedValue(progress());
    runner.getJudgeLabelMap.mockImplementation(async (id) => id === judge.job_id ? judge_label_map : undefined);
    const reply = await call<{ jobs: JobRecord[] }>("orch_status", { plan_id: PLAN_ID });
    expect(reply).toMatchObject({ isError: false, data: { plan_progress: progress(), jobs: [
      { contract_kind: "verdict", semantic_visibility: "streaming", worktree,
        result: { contract: "valid", structured: VERDICT, truncated: true, scope_violations: ["extra.txt"] } },
      { job_id: judge.job_id, judge_label_map, result: { structured: { winner: "B" } } },
    ] } });
    expect(Buffer.byteLength(reply.data.jobs[0].result!.summary)).toBeLessThanOrEqual(1_024);
    expect(reply.data.jobs[0].result!.summary).not.toContain("�");
  });

  it("fits structured results before prose and compacts large plan progress without losing the cursor", async () => {
    const outputBytes = 1_350;
    limitOutput(outputBytes);
    const record = job({ result: result("\\\"".repeat(1_500), { contract: "valid", structured: VERDICT }) });
    runner.getPlanProgress.mockResolvedValue(progress({
      waves: [["x".repeat(4_500)]],
      stale_reviews: ["spec-review"],
      next_actions: [...progress().next_actions, { tool: "orch_run", args: {}, reason: "x".repeat(4_500) }],
    }));
    runner.waitForStatusDetailed.mockResolvedValue({
      jobs: [record], cursor: "boot:4", changedJobIds: [record.job_id], wakeReason: "terminal", heldMs: 0, activity: {},
    });
    const reply = await call("orch_status", { plan_id: PLAN_ID, until: "any_terminal", wait_ms: 0 });
    expect(reply).toMatchObject({ isError: false, data: { cursor: "boot:4", pending_count: 0, jobs: [
      { job_id: record.job_id, result: { contract: "valid", structured: VERDICT, truncated: true } },
    ], plan_progress: { truncated: true, stale_reviews: ["spec-review"], next_actions: progress().next_actions } } });
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(outputBytes);
  });

  it("bounds a huge structured result while preserving its decision", async () => {
    runner.listJobs.mockReturnValue([job({
      result: result("", { contract: "valid", structured: { ...VERDICT, reasons: ["x".repeat(5_000)] } }),
    })]);
    expect(await call("orch_status", { plan_id: PLAN_ID })).toMatchObject({ isError: false, data: { jobs: [
      { result: { contract: "valid", structured: { decision: "approve" }, structured_truncated: true } },
    ] } });
  });

  it("retains the stale review count when the review IDs exceed the response limit", async () => {
    limitOutput(1_350);
    const stale_reviews = Array.from({ length: 12 }, (_, id) => `review-${id}-${"x".repeat(120)}`);
    runner.listJobs.mockReturnValue([job()]);
    runner.getPlanProgress.mockResolvedValue(progress({ stale_reviews }));
    const reply = await call<{ plan_progress: object }>("orch_status", { plan_id: PLAN_ID });
    expect(reply).toMatchObject({ isError: false, data: { plan_progress: {
      truncated: true, stale_review_count: stale_reviews.length,
    } } });
    expect(reply.data.plan_progress).not.toHaveProperty("stale_reviews");
  });

  it("keeps the judge label map when compaction makes the judge visible on the same cursor page", async () => {
    limitOutput(2_000);
    const first = job({ result: result("x".repeat(5_000), { contract: "invalid", contract_errors: ["x".repeat(700)] }) });
    const judge = job({ job_id: "judge_1", contract_kind: "judge", result: result("x".repeat(1_100), {
      contract: "valid", structured: { winner: "A" },
    }) });
    const judge_label_map = { A: "candidate_1", B: "candidate_2" };
    runner.getJudgeLabelMap.mockImplementation(async (id) => id === judge.job_id ? judge_label_map : undefined);
    runner.waitForStatusDetailed.mockResolvedValue({
      jobs: [first, judge], cursor: "boot:4", changedJobIds: [first.job_id, judge.job_id], wakeReason: "terminal", heldMs: 0, activity: {},
      jobSeqs: { [first.job_id]: { changeSeq: 3, terminalSeq: 3 }, [judge.job_id]: { changeSeq: 4, terminalSeq: 4 } },
    });
    expect(await call("orch_status", { plan_id: PLAN_ID, until: "any_terminal", wait_ms: 0 })).toMatchObject({
      isError: false, data: { cursor: "boot:4", jobs: [
        { job_id: first.job_id },
        { job_id: judge.job_id, judge_label_map, result: { structured: { winner: "A" } } },
      ] },
    });
  });

  it("looks up label maps only for completed judges identified by contract or role", async () => {
    const byContract = job({ job_id: "judge-contract", contract_kind: "judge" });
    const byRole = job({ job_id: "judge-role", role: "judge" });
    const unconfirmed = job({ job_id: "unconfirmed-judge", role: "blind_judge" });
    const runningJudge = job({ job_id: "judge-active", role: "judge", status: "running" });
    const ordinary = job({ job_id: "reviewer", role: "review", contract_kind: "verdict" });
    const labels = { A: "candidate_1", B: "candidate_2" };
    runner.listJobs.mockReturnValue([ordinary, byContract, runningJudge, byRole, unconfirmed]);
    runner.getJudgeLabelMap.mockResolvedValue(labels);
    expect(await call("orch_status", { plan_id: PLAN_ID })).toMatchObject({ isError: false, data: { jobs: [
      { job_id: ordinary.job_id },
      { job_id: byContract.job_id, judge_label_map: labels },
      { job_id: runningJudge.job_id },
      { job_id: byRole.job_id, judge_label_map: labels },
      { job_id: unconfirmed.job_id },
    ] } });
    expect(runner.getJudgeLabelMap.mock.calls).toEqual([[byContract.job_id], [byRole.job_id]]);
  });

  it.each([
    ["verdict", { decision: "approve" }],
    ["findings", { verdict: "pass" }],
    ["judge", { winner: "B" }],
  ] as const)("preserves %s evidence before the log path, prose or plan progress", async (contract, structured) => {
    const outputBytes = 400;
    limitOutput(outputBytes);
    const labels = { A: "candidate_1", B: "candidate_2" };
    const record = job({ contract_kind: contract, log_path: `/tmp/${"log".repeat(500)}`,
      result: result("x".repeat(5_000), { contract: "valid", structured: { ...structured, additional: "x".repeat(5_000) } }) });
    runner.listJobs.mockReturnValue([record]);
    runner.getJudgeLabelMap.mockResolvedValue(labels);
    runner.getPlanProgress.mockResolvedValue(progress({ waves: [["x".repeat(5_000)]] }));
    const reply = await call<{ jobs: Array<Record<string, unknown>> }>("orch_status", { plan_id: PLAN_ID });
    expect(reply).toMatchObject({ isError: false, data: { jobs: [{ job_id: record.job_id, status: "completed", contract_kind: contract,
      result: { contract: "valid", structured, structured_truncated: true }, ...(contract === "judge" ? { judge_label_map: labels } : {}),
    }] } });
    expect(reply.data.jobs[0]).not.toHaveProperty("log_path");
    expect(reply.data.jobs[0].result).not.toHaveProperty("summary");
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(outputBytes);
  });

  it("keeps a judge's unseen cursor event until the winner and complete label map fit together", async () => {
    const outputBytes = 525;
    limitOutput(outputBytes);
    const first = job({ job_id: "normal" });
    const judge = job({ job_id: "judge_1", role: "judge", contract_kind: "judge", log_path: `/tmp/${"log".repeat(500)}`,
      result: result("x".repeat(5_000), { contract: "valid", structured: { winner: "B" } }) });
    const labels = { A: `candidate_${"a".repeat(110)}`, B: `candidate_${"b".repeat(110)}` };
    const jobSeqs = { [first.job_id]: { changeSeq: 3, terminalSeq: 3 }, [judge.job_id]: { changeSeq: 4, terminalSeq: 4 } };
    const page = { cursor: "boot:4", wakeReason: "terminal" as const, heldMs: 0, activity: {}, jobSeqs };
    runner.getJudgeLabelMap.mockResolvedValue(labels);
    runner.waitForStatusDetailed
      .mockResolvedValueOnce({ ...page, jobs: [first, judge], changedJobIds: [first.job_id, judge.job_id] })
      .mockResolvedValueOnce({ ...page, jobs: [first, judge], changedJobIds: [judge.job_id] });
    const initial = await call<{ next: { args: Record<string, unknown> } }>("orch_status", { plan_id: PLAN_ID, until: "any_terminal", wait_ms: 0 });
    expect(initial).toMatchObject({ isError: false, data: { cursor: "boot:3", pending_count: 0, unseen_count: 1,
      jobs: [{ job_id: first.job_id }], next: { args: { cursor: "boot:3" } },
    } });
    const continuation = await call("orch_status", { ...initial.data.next.args, wait_ms: 0 });
    expect(continuation).toMatchObject({ isError: false, data: { cursor: "boot:4", jobs: expect.arrayContaining([
      expect.objectContaining({ job_id: judge.job_id, result: { contract: "valid", structured: { winner: "B" } }, judge_label_map: labels }),
    ]) } });
    expect(continuation.data).not.toHaveProperty("next");
    expect(Buffer.byteLength(continuation.text)).toBeLessThanOrEqual(outputBytes);
  });

  it("reports an oversized status result when the minimal judge row cannot fit", async () => {
    limitOutput(450);
    const judge = job({ job_id: "judge_1", contract_kind: "judge",
      result: result("", { contract: "valid", structured: { winner: "B" } }) });
    runner.getJudgeLabelMap.mockResolvedValue({ A: "candidate_1", B: "b".repeat(600) });
    runner.waitForStatusDetailed.mockResolvedValue({ jobs: [judge], cursor: "boot:4", changedJobIds: [judge.job_id],
      wakeReason: "terminal", heldMs: 0, activity: {}, jobSeqs: { [judge.job_id]: { changeSeq: 4, terminalSeq: 4 } } });
    const reply = await call("orch_status", { plan_id: PLAN_ID, until: "any_terminal", wait_ms: 0 });
    expect(reply).toMatchObject({ isError: true,
      data: { error: { code: "INTERNAL_ERROR", message: expect.stringContaining("exceeds max_mcp_output_bytes") } },
    });
    expect(reply.data).not.toHaveProperty("cursor");
    expect(reply.data).not.toHaveProperty("jobs");
  });

  it("surfaces watchdog, contract repair, and a retryable provider checkpoint in status", async () => {
    const stall_signal = { pattern: "repeated_action_outcome", action: "warn", count: 4,
      summary: "Same call repeatedly.", detected_at: CREATED_AT } satisfies JobRecord["stall_signal"];
    const verification = { status: "passed", source: "delegated_sandbox", recorded_at: CREATED_AT } satisfies JobRecord["verification"];
    const contract_repair = { tool: "orch_run" as const, args: { continue_from_job_id: "repair" } };
    runner.listJobs.mockReturnValue([
      job({ job_id: "stalled", status: "running", stall_signal, semantic_visibility: "streaming" }),
      job({ job_id: "repair", verification, result: result("Incomplete.", { contract: "invalid", contract_errors: ["Missing field."], contract_repair }) }),
      job({ job_id: "partial", status: "failed", error: { code: "PROVIDER_OVERLOADED", message: "Provider overloaded.",
        retryable: true, has_partial_progress: true, details: { partial_checkpoint_job_id: "partial" } } }),
    ]);
    expect(await call("orch_status", { plan_id: PLAN_ID })).toMatchObject({ isError: false, data: { jobs: [
      { job_id: "stalled", stall_signal, semantic_visibility: "streaming" },
      { job_id: "repair", verification, result: { contract: "invalid", contract_errors: ["Missing field."], contract_repair } },
      { job_id: "partial", error: { code: "PROVIDER_OVERLOADED", retryable: true, has_partial_progress: true,
        details: { partial_checkpoint_job_id: "partial" } } },
    ] } });
    expect(runner.getJudgeLabelMap).not.toHaveBeenCalledWith("stalled");
  });

  it("returns plan cancellation and preserves job-id precedence", async () => {
    const summary = { plan_id: PLAN_ID, cancelled_job_ids: ["job_1", "job_2"], paused_auto_advance: true };
    runner.cancelPlan.mockResolvedValue(summary);
    runner.cancelJob.mockResolvedValue(job({ status: "cancelled" }));
    expect(await call("orch_cancel", { plan_id: PLAN_ID, cleanup_worktree: true })).toMatchObject({ isError: false, data: summary });
    expect(runner.cancelPlan).toHaveBeenCalledWith(PLAN_ID, { cleanup_worktree: true, force_cleanup: false });
    expect(await call("orch_cancel", { plan_id: PLAN_ID, job_id: "job_1", force_cleanup: true })).toMatchObject({
      isError: false, data: { job_id: "job_1", status: "cancelled" },
    });
    expect(runner.cancelJob).toHaveBeenCalledWith("job_1", { cleanupWorktree: false, forceCleanup: true });
    expect(runner.cancelPlan).toHaveBeenCalledOnce();
    expect(await call("orch_cancel")).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT" } } });
  });

  it.each([
    [{ job_id: "job_1" }, "action"],
    [{ action: "check", job_ids: [] }, "plan_id"],
    [{ action: "apply", plan_id: PLAN_ID }, "integration_id"],
    [{ action: "check", job_ids: ["a"], job_id: "b" }, "job_ids"],
    [{ action: "apply", job_id: "other", integration_id: "integration-fixture" }, "integration_id"],
    [{ action: "discard", job_id: "other", integration_id: "integration-fixture" }, "integration_id"],
  ])("validates integration arguments with an example (%j)", async (args, field) => {
    expect(await call("orch_integrate", args)).toMatchObject({
      isError: true, data: { error: { code: "INVALID_INPUT", message: expect.stringContaining(field), details: { example: expect.any(Object) } } },
    });
    expect(runner.integrate).not.toHaveBeenCalled();
  });

  it("refuses stage, apply and discard with RECURSION_BLOCKED at the depth limit before resolving the target, but still serves check", async () => {
    const blocked = { code: "RECURSION_BLOCKED", message: "ORCH_DEPTH 1 reached the limit 1.", retryable: false } as const;
    runner.recursionLimitError.mockReturnValue(blocked);
    const missing = join(root, "missing");
    for (const args of [
      { action: "stage", job_id: "job_1", target_cwd: missing },
      { action: "apply", integration_id: "integration-fixture", target_cwd: missing },
      { action: "discard", integration_id: "integration-fixture", target_cwd: missing },
    ]) {
      expect(await call("orch_integrate", args), JSON.stringify(args)).toMatchObject({ isError: true, data: { error: { code: "RECURSION_BLOCKED" } } });
    }
    expect(runner.integrate).not.toHaveBeenCalled();
    // check only reads: it is not gated, so the bogus target is reported as such.
    expect(await call("orch_integrate", { action: "check", job_id: "job_1", target_cwd: missing })).toMatchObject({
      isError: true, data: { error: { code: "INVALID_CWD" } },
    });
  });

  it("validates an explicit integration target before calling the runner", async () => {
    expect(await call("orch_integrate", { action: "check", job_id: "job_1", target_cwd: join(root, "missing") })).toMatchObject({
      isError: true, data: { error: { code: "INVALID_CWD" } },
    });
    expect(runner.integrate).not.toHaveBeenCalled();
  });

  it("refuses integration from an allowed subdirectory when the Git root is outside the allowlist", async () => {
    await execFileAsync("git", ["init", "-q", "--template=", root], { timeout: 5_000 });
    const subdir = join(root, "nested");
    await mkdir(subdir);
    vi.stubEnv("ORCH_ALLOWED_ROOTS", subdir);
    runner.getJob.mockReturnValue(job({ cwd: subdir }));
    for (const target_cwd of [undefined, subdir]) {
      expect(await call("orch_integrate", { action: "stage", job_id: "job_1", target_cwd })).toMatchObject({
        isError: true, data: { error: { code: "INVALID_CWD", message: expect.stringContaining("outside the allowed roots") } },
      });
    }
    expect(runner.integrate).not.toHaveBeenCalled();
  });

  it("passes integration aliases and preserves the full check, stage, apply and discard results", async () => {
    const job_ids = ["job_1"];
    const integration_id = "integration-fixture";
    const worktree = { path: join(root, "stage"), branch: "stage", base_commit: "base" };
    const changed_files = ["feature.txt"];
    const check = { ok: true, target_head: "head", dirty_target_paths: [], unrelated_dirty_count: 0, conflicts: [], candidates: [] };
    const stage = { ok: true as const, integration_id, ...worktree, candidate_sha: "candidate", artifact_digest: "digest",
      combined_diff_stat: "one file changed", changed_files, has_binary_files: false, applied_job_ids: job_ids, worktree };
    const apply = { applied: true as const, changed_files, diff_stat: "one file changed", candidate_sha: "candidate",
      artifact_digest: "digest", cleaned_job_ids: job_ids, cleanup_warnings: [] };
    const discard = { results: [{ job_id: "job_1", removed: true }] };
    const common = { plan_id: PLAN_ID, job_ids, warnings: [] };
    runner.integrate
      .mockResolvedValueOnce({ action: "check", ...common, check })
      .mockResolvedValueOnce({ action: "stage", ...common, integration_id, stage })
      .mockResolvedValueOnce({ action: "apply", ...common, integration_id, apply })
      .mockResolvedValueOnce({ action: "discard", ...common, discard });
    expect(await call("orch_integrate", { action: "preview", job_id: "job_1", plan_id: PLAN_ID, target_cwd: root }))
      .toMatchObject({ isError: false, data: { action: "check", check } });
    expect(await call("orch_integrate", { action: "merge", job_ids }))
      .toMatchObject({ isError: false, data: { action: "stage", integration_id, stage } });
    expect(await call("orch_integrate", { action: "apply", integration_id, cleanup: "yes" }))
      .toMatchObject({ isError: false, data: { action: "apply", apply } });
    expect(await call("orch_integrate", { action: "clean", job_ids }))
      .toMatchObject({ isError: false, data: { action: "discard", discard } });
    expect(runner.integrate).toHaveBeenNthCalledWith(1, expect.objectContaining({
      action: "check", job_ids, plan_id: PLAN_ID, target_cwd: root, cleanup: false, signal: expect.any(AbortSignal),
    }));
    expect(runner.integrate).toHaveBeenNthCalledWith(3, expect.objectContaining({ action: "apply", integration_id, cleanup: true }));
  });

  it("can apply by staged ID alone when allowed roots are configured", async () => {
    vi.stubEnv("ORCH_ALLOWED_ROOTS", root);
    const worktree = { path: join(root, "stage"), branch: "stage", base_commit: "base" };
    const integration_id = "integration-scoped";
    runner.integrate.mockResolvedValueOnce({
      action: "stage", integration_id, job_ids: ["job_1"], warnings: [],
      stage: { ...worktree, ok: true, integration_id, candidate_sha: "candidate", artifact_digest: "digest",
        combined_diff_stat: "", changed_files: [], has_binary_files: false, applied_job_ids: ["job_1"], worktree },
    }).mockResolvedValueOnce({ action: "apply", integration_id, job_ids: ["job_1"], already_integrated: true, warnings: [] });
    expect(await call("orch_integrate", { action: "stage", job_id: "job_1", target_cwd: root })).toMatchObject({ isError: false });
    expect(await call("orch_integrate", { action: "apply", integration_id })).toMatchObject({ isError: false });
    expect(runner.integrate).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: "apply", integration_id, target_cwd: root }));
  });

  it("marks conflicts and thrown integration failures as tool errors with their original details", async () => {
    const stage = { ok: false as const, error_code: "INTEGRATION_CONFLICT" as const, conflicting_job_id: "job_2",
      applied_job_ids: ["job_1"], conflicting_paths: ["feature.txt"], message: "Candidates conflict." };
    runner.integrate.mockResolvedValueOnce({ action: "stage", job_ids: ["job_1", "job_2"], warnings: [], stage });
    expect(await call("orch_integrate", { action: "stage", plan_id: PLAN_ID })).toMatchObject({ isError: true, data: { stage } });
    const check = { ok: false, target_head: "head", dirty_target_paths: ["feature.txt"], unrelated_dirty_count: 0, conflicts: [], candidates: [] };
    runner.integrate.mockResolvedValueOnce({ action: "check", job_ids: ["job_1"], warnings: [], check });
    expect(await call("orch_integrate", { action: "check", job_ids: "job_1" })).toMatchObject({ isError: true, data: { check } });
    const error = { code: "TARGET_DIRTY", message: "Target has local changes.", retryable: false, details: { dirty_paths: ["feature.txt"] } };
    runner.integrate.mockRejectedValueOnce(error);
    expect(await call("orch_integrate", { action: "apply", integration_id: "integration-fixture" }))
      .toMatchObject({ isError: true, data: { error } });
  });

  describe("M32: the smallest REVIEW_EXHAUSTED keeps an exact retrieval reference", () => {
    const LINEAGE_ID = "lin_0123456789abcdef01234567";
    const LEDGER_FILE = "git_0123456789abcdef01234567.json";
    const POINTER = "<plans_dir>/lineage/<ledger_file>";
    const FULL_PACKET = "/home/user/.local/state/orchestrator-mcp/jobs/job_1/review-exhausted.json";
    /** The typed stub is reserved by the response budget; no tight reply may exceed it by more than this. */
    const MAX_TYPED_FLOOR_BYTES = 512;

    function exhausted(ledgerPath: string) {
      return {
        code: "REVIEW_EXHAUSTED", retryable: false, failure_scope: "job", safe_to_reroute: false,
        message: `Review lineage ${LINEAGE_ID} is exhausted; ask the user.`,
        details: {
          lineage_id: LINEAGE_ID, reason: "budget_exhausted", rounds_used: 4, base_rounds: 3, ceiling: 4,
          earned_round: { status: "ineligible", ineligible_because: ["blockers_not_shrinking"] },
          blockers_per_round: [9, 7, 5, 30], closed_per_round: [0, 2, 2, 0],
          open_blockers: Array.from({ length: 30 }, (_, index) => ({
            finding_id: `F-${index}`, severity: "high", file: `src/file-${index}.ts`, grounded: true,
            description: `Blocker ${index}: ${"the repair does not close the finding ".repeat(40)}`,
          })),
          reviewers: [], next_step: "ask_user", ledger_path: ledgerPath,
        },
      };
    }

    const DEEP = `/${Array.from({ length: 12 }, (_, index) => `plans-directory-segment-${index}`).join("/")}/lineage/${LEDGER_FILE}`;
    const VERY_DEEP = `/${Array.from({ length: 30 }, (_, index) => `plans-directory-segment-${index}`).join("/")}/lineage/${LEDGER_FILE}`;
    const CALLS: Array<[tool: "orch_run" | "orch_integrate", args: Record<string, unknown>]> = [
      ["orch_run", { plan_id: PLAN_ID, subtask_id: "reviewer", prompt: "go" }],
      ["orch_integrate", { action: "check", job_id: "job_1" }],
    ];

    for (const [tool, args] of CALLS) {
      for (const [label, ledgerPath] of [["a 300+ character", DEEP], ["an over-512 character", VERY_DEEP]] as const) {
        it.each([1, 200, 400, 700, 1_200, 2_500])(`${tool} keeps lineage_id and the whole ledger_file with ${label} ledger_path at %i bytes`, async (bytes) => {
          expect(ledgerPath.length).toBeGreaterThan(label.startsWith("a 300") ? 300 : 512);
          limitOutput(bytes);
          runner.run.mockRejectedValue(exhausted(ledgerPath));
          runner.integrate.mockRejectedValue(exhausted(ledgerPath));
          const reply = await call<{ error: { code: string; details: Record<string, unknown> } }>(tool, args);
          expect(reply.isError).toBe(true);
          expect(reply.data.error.code).toBe("REVIEW_EXHAUSTED");
          const details = reply.data.error.details;
          expect(details).toMatchObject({ lineage_id: LINEAGE_ID, reason: "budget_exhausted", next_step: "ask_user" });
          // A path is either whole or absent: never clipped into an unusable fragment.
          if (details.ledger_path !== undefined) expect(details.ledger_path).toBe(ledgerPath);
          // Whenever the path is not whole, the exact store file name and its fixed location are.
          if (details.ledger_path === undefined) expect(details).toMatchObject({ ledger_file: LEDGER_FILE, retrieval: POINTER });
          expect(JSON.stringify(details)).not.toContain("…/");
          expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(Math.max(bytes, MAX_TYPED_FLOOR_BYTES));
        });
      }

      it(`${tool} keeps the exact ledger_file even in the floor stub`, async () => {
        limitOutput(1);
        runner.run.mockRejectedValue(exhausted(VERY_DEEP));
        runner.integrate.mockRejectedValue(exhausted(VERY_DEEP));
        const reply = await call<{ error: { code: string; details: Record<string, unknown> } }>(tool, args);
        expect(reply.data.error).toMatchObject({
          code: "REVIEW_EXHAUSTED", details: { lineage_id: LINEAGE_ID, ledger_file: LEDGER_FILE, retrieval: POINTER, truncated: true },
        });
        expect(reply.data.error.details).not.toHaveProperty("ledger_path");
      });

      it(`${tool} never invents a ledger_file from a path whose basename is not a store file`, async () => {
        limitOutput(1);
        const notAStore = `/plans/lineage/${"x".repeat(80)}.json`;
        runner.run.mockRejectedValue(exhausted(notAStore));
        runner.integrate.mockRejectedValue(exhausted(notAStore));
        const reply = await call<{ error: { code: string; details: Record<string, unknown> } }>(tool, args);
        expect(reply.data.error.code).toBe("REVIEW_EXHAUSTED");
        expect(reply.data.error.details).not.toHaveProperty("ledger_file");
        expect(reply.data.error.details).toMatchObject({ lineage_id: LINEAGE_ID });
      });

      // M32: the floor reserves room for the whole full_packet_path, so even a 1-byte budget keeps it.
      it.each([1, 200, 400, 500, 700, 2_500])(`${tool} keeps the whole full_packet_path of a thrown packet at %i bytes`, async (bytes) => {
        limitOutput(bytes);
        const error = exhausted(DEEP);
        const thrown = { ...error, details: { ...error.details, full_packet_path: FULL_PACKET } };
        runner.run.mockRejectedValue(thrown);
        runner.integrate.mockRejectedValue(thrown);
        const reply = await call<{ error: { code: string; details: Record<string, unknown> } }>(tool, args);
        expect(reply.data.error).toMatchObject({
          code: "REVIEW_EXHAUSTED", details: { lineage_id: LINEAGE_ID, full_packet_path: FULL_PACKET, next_step: "ask_user" },
        });
        expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(Math.max(bytes, MAX_TYPED_FLOOR_BYTES));
      });
    }

    describe("a job result that exhausted its lineage keeps the canonical pointer (orch_status and orch_run)", () => {
      /** A packet the runner cut to its byte bound: the complete one is offloaded to the job directory (`null`: not offloaded). */
      function resultPacket(blockers: number, fullPacketPath: string | null = FULL_PACKET) {
        const { details } = exhausted(DEEP);
        return {
          ...details, open_blockers: details.open_blockers.slice(0, blockers), details_truncated: true, open_blockers_total: 30,
          ...(fullPacketPath !== null ? { full_packet_path: fullPacketPath } : {}),
        } as unknown as ReviewExhaustedDetails;
      }
      const exhaustedJob = (blockers: number, fullPacketPath: string | null = FULL_PACKET) => job({
        result: result(`Verdict prose ${"x".repeat(3_000)}`, { structured: VERDICT, contract: "valid", review_exhausted: resultPacket(blockers, fullPacketPath) }),
      });

      function expectPointer(pointer: Record<string, unknown> | undefined, fullPath: "required" | "absent") {
        expect(pointer).toMatchObject({
          code: "REVIEW_EXHAUSTED", lineage_id: LINEAGE_ID, reason: "budget_exhausted", next_step: "ask_user",
          ledger_file: LEDGER_FILE, retrieval: POINTER,
        });
        // M32: a whole full_packet_path is never dropped, whatever the budget; one that was never offloaded is never invented.
        if (fullPath === "required") expect(pointer!.full_packet_path).toBe(FULL_PACKET);
        if (fullPath === "absent") expect(pointer).not.toHaveProperty("full_packet_path");
        if (pointer!.ledger_path !== undefined) expect(pointer!.ledger_path).toBe(DEEP);
        expect(JSON.stringify(pointer)).not.toContain("…/");
      }

      it("orch_status returns the whole packet under a normal budget", async () => {
        runner.listJobs.mockReturnValue([exhaustedJob(3)]);
        const reply = await call<{ jobs: Array<{ result: { review_exhausted: Record<string, unknown> } }> }>("orch_status", { plan_id: PLAN_ID });
        expect(reply.isError).toBe(false);
        expect(reply.data.jobs[0].result.review_exhausted).toMatchObject({
          lineage_id: LINEAGE_ID, reason: "budget_exhausted", ledger_path: DEEP, full_packet_path: FULL_PACKET, open_blockers_total: 30,
          open_blockers: [expect.objectContaining({ finding_id: "F-0" }), expect.anything(), expect.anything()],
        });
      });

      it("orch_status compacts an oversized packet to its compact form with the pointer under the default budget", async () => {
        runner.listJobs.mockReturnValue([exhaustedJob(30)]);
        const reply = await call<{ jobs: Array<{ result: { review_exhausted: Record<string, unknown> } }> }>("orch_status", { plan_id: PLAN_ID });
        expect(reply.isError).toBe(false);
        const packet = reply.data.jobs[0].result.review_exhausted;
        expectPointer(packet, "required");
        expect(packet).toMatchObject({ open_blocker_count: 30, rounds_used: 4, ceiling: 4 });
      });

      it.each([1, 200, 400, 700, 1_200, 2_500])("orch_status never answers OVERSIZED and keeps the pointer at %i bytes", async (bytes) => {
        limitOutput(bytes);
        runner.listJobs.mockReturnValue([exhaustedJob(30), job({ job_id: "job_2", result: result("y".repeat(5_000)) })]);
        const reply = await call<{ jobs: Array<{ job_id?: string; result: { review_exhausted: Record<string, unknown> } }> }>("orch_status", { plan_id: PLAN_ID });
        expect(reply.isError).toBe(false);
        const row = reply.data.jobs.find((candidate) => candidate.result?.review_exhausted !== undefined);
        expectPointer(row?.result.review_exhausted, "required");
        expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(Math.max(bytes, MAX_TYPED_FLOOR_BYTES));
      });

      it.each([1, 200, 400, 700, 1_200, 2_500, 24_000])("orch_run keeps result.review_exhausted with the pointer at %i bytes", async (bytes) => {
        limitOutput(bytes);
        runner.run.mockResolvedValue(exhaustedJob(30));
        const reply = await call<{ job_id?: string; result: { review_exhausted: Record<string, unknown> } }>("orch_run", {
          plan_id: PLAN_ID, subtask_id: "reviewer", prompt: "go",
        });
        expect(reply.isError).toBe(false);
        expectPointer(reply.data.result.review_exhausted, "required");
        expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(Math.max(bytes, MAX_TYPED_FLOOR_BYTES));
      });

      it("never invents a full_packet_path when the complete packet was not offloaded", async () => {
        limitOutput(400);
        runner.run.mockResolvedValue(exhaustedJob(30, null));
        const reply = await call<{ result: { review_exhausted: Record<string, unknown> } }>("orch_run", { plan_id: PLAN_ID, subtask_id: "reviewer", prompt: "go" });
        expectPointer(reply.data.result.review_exhausted, "absent");
      });
    });

    describe("M32: a 448-character full_packet_path survives every tool, every budget and a JobStore round trip", () => {
      const SUFFIX = "/jobs/job_1/review-exhausted.json";
      const PREFIX = "/home/user/.local/state/orchestrator-mcp";
      const LONG_PACKET = `${PREFIX}${"/nested-dir".repeat(Math.ceil((448 - PREFIX.length - SUFFIX.length) / 11))}`
        .slice(0, 448 - SUFFIX.length) + SUFFIX;
      const TINY_BUDGETS = [1, 200, 385, 400, 700];
      const RUN_ARGS = { plan_id: PLAN_ID, subtask_id: "reviewer", prompt: "go" };

      function longPacket(blockers = 30): ReviewExhaustedDetails {
        const { details } = exhausted(DEEP);
        return {
          ...details, open_blockers: details.open_blockers.slice(0, blockers), details_truncated: true, open_blockers_total: 30,
          full_packet_path: LONG_PACKET,
        } as unknown as ReviewExhaustedDetails;
      }

      function expectLongPointer(pointer: Record<string, unknown> | undefined) {
        expect(pointer).toMatchObject({
          lineage_id: LINEAGE_ID, reason: "budget_exhausted", next_step: "ask_user", ledger_file: LEDGER_FILE, retrieval: POINTER,
        });
        expect(pointer!.full_packet_path).toBe(LONG_PACKET);
      }

      const withinFloor = (text: string, bytes: number) =>
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(Math.max(bytes, MAX_TYPED_FLOOR_BYTES + LONG_PACKET.length));

      it("uses a full_packet_path of exactly 448 characters", () => {
        expect(LONG_PACKET).toHaveLength(448);
        expect(LONG_PACKET.endsWith(SUFFIX)).toBe(true);
      });

      for (const [tool, args] of CALLS) {
        it.each(TINY_BUDGETS)(`${tool} keeps the whole pointer of a thrown packet at %i bytes`, async (bytes) => {
          limitOutput(bytes);
          const thrown = { ...exhausted(DEEP), details: longPacket() };
          runner.run.mockRejectedValue(thrown);
          runner.integrate.mockRejectedValue(thrown);
          const reply = await call<{ error: { code: string; details: Record<string, unknown> } }>(tool, args);
          expect(reply.isError).toBe(true);
          expect(reply.data.error.code).toBe("REVIEW_EXHAUSTED");
          expectLongPointer(reply.data.error.details);
          withinFloor(reply.text, bytes);
        });
      }

      it.each(TINY_BUDGETS)("orch_run keeps the whole pointer of a completed job's result at %i bytes", async (bytes) => {
        limitOutput(bytes);
        runner.run.mockResolvedValue(job({ result: result("x".repeat(3_000), { structured: VERDICT, contract: "valid", review_exhausted: longPacket() }) }));
        const reply = await call<{ result: { review_exhausted: Record<string, unknown> } }>("orch_run", RUN_ARGS);
        expect(reply.isError).toBe(false);
        expect(reply.data.result.review_exhausted.code).toBe("REVIEW_EXHAUSTED");
        expectLongPointer(reply.data.result.review_exhausted);
        withinFloor(reply.text, bytes);
      });

      it.each(TINY_BUDGETS)("orch_status keeps the whole pointer of a completed job's result at %i bytes", async (bytes) => {
        limitOutput(bytes);
        runner.listJobs.mockReturnValue([
          job({ result: result("x".repeat(3_000), { structured: VERDICT, contract: "valid", review_exhausted: longPacket() }) }),
          job({ job_id: "job_2", result: result("y".repeat(5_000)) }),
        ]);
        const reply = await call<{ jobs: Array<{ result?: { review_exhausted?: Record<string, unknown> } }> }>("orch_status", { plan_id: PLAN_ID });
        expect(reply.isError).toBe(false);
        const row = reply.data.jobs.find((candidate) => candidate.result?.review_exhausted !== undefined);
        expect(row?.result?.review_exhausted?.code).toBe("REVIEW_EXHAUSTED");
        expectLongPointer(row?.result?.review_exhausted);
        withinFloor(reply.text, bytes);
      });

      it("re-compacts a JobStore-persisted pointer (ledger_file + retrieval, no ledger_path) losslessly in orch_run and orch_status", async () => {
        const store = new JobStore(join(root, "runs"));
        const record = job({
          job_id: "job_persisted",
          result: result("x".repeat(300_000), { structured: { ...VERDICT, decision: "request_changes" }, contract: "valid", review_exhausted: longPacket() }),
        });
        await store.initialize(record.job_id);
        await store.persistJobMeta(record);
        const stored = await store.readStoredJobMeta(record.job_id) as JobRecord;
        // What JobStore persisted is its own pointer: the whole store path as ledger_file, its retrieval text, the exact packet path.
        const persisted = stored.result!.review_exhausted as unknown as Record<string, unknown>;
        expect(persisted).toMatchObject({ ledger_file: DEEP, retrieval: expect.any(String), full_packet_path: LONG_PACKET });
        expect(persisted).not.toHaveProperty("ledger_path");
        for (const bytes of [1, 400, 2_500, 24_000]) {
          limitOutput(bytes);
          runner.run.mockResolvedValue(stored);
          runner.listJobs.mockReturnValue([stored, job({ job_id: "job_2", result: result("y".repeat(5_000)) })]);
          const run = await call<{ result: { review_exhausted: Record<string, unknown> } }>("orch_run", RUN_ARGS);
          if (run.data.result.review_exhausted.ledger_file === DEEP) {
            // The record fit whole: JobStore's own pointer is returned unchanged.
            expect(run.data.result.review_exhausted).toMatchObject({ ledger_file: DEEP, full_packet_path: LONG_PACKET });
          } else {
            expectLongPointer(run.data.result.review_exhausted);
          }
          const status = await call<{ jobs: Array<{ result?: { review_exhausted?: Record<string, unknown> } }> }>("orch_status", { plan_id: PLAN_ID });
          const row = status.data.jobs.find((candidate) => candidate.result?.review_exhausted !== undefined)?.result?.review_exhausted;
          if (row?.ledger_file === DEEP) expect(row).toMatchObject({ full_packet_path: LONG_PACKET });
          else expectLongPointer(row);
        }
        // Compacting an already compacted pointer again changes nothing.
        limitOutput(1);
        runner.run.mockResolvedValue(stored);
        const first = (await call<{ result: { review_exhausted: Record<string, unknown> } }>("orch_run", RUN_ARGS)).data.result.review_exhausted;
        expectLongPointer(first);
        runner.run.mockRejectedValue({ ...exhausted(DEEP), details: first });
        const again = (await call<{ error: { details: Record<string, unknown> } }>("orch_run", RUN_ARGS)).data.error.details;
        expect(again).toMatchObject({ ledger_file: first.ledger_file, retrieval: first.retrieval, full_packet_path: first.full_packet_path });
      });

      it("preserves a JSON-escaped valid POSIX full_packet_path up to 512 chars across orch_run, orch_status and orch_integrate at a 1-byte budget", async () => {
        // Control chars are legal POSIX path bytes and expand to 6 JSON bytes each (\u0001): 502 chars -> 2,884 JSON bytes.
        const escapedPath = `/${"\u0001".repeat(502 - 2 - SUFFIX.length)}/${SUFFIX}`;
        expect(escapedPath).toHaveLength(502);
        expect(Buffer.byteLength(JSON.stringify(escapedPath))).toBeGreaterThan(2_800);
        limitOutput(1);
        const packet = { ...exhausted(DEEP).details, full_packet_path: escapedPath };
        runner.run.mockRejectedValue({ ...exhausted(DEEP), details: packet });
        const runErr = await call<{ error: { details: Record<string, unknown> } }>("orch_run", RUN_ARGS);
        expect(runErr.data.error.details).toMatchObject({ ledger_file: LEDGER_FILE, full_packet_path: escapedPath });

        runner.integrate.mockRejectedValue({ ...exhausted(DEEP), details: packet });
        const intErr = await call<{ error: { details: Record<string, unknown> } }>("orch_integrate", { action: "check", job_ids: ["job_1"] });
        expect(intErr.data.error.details).toMatchObject({ ledger_file: LEDGER_FILE, full_packet_path: escapedPath });

        const exhaustedJob = job({ job_id: "job_esc", result: { ...result("x".repeat(4_000)), review_exhausted: packet as unknown as JobRecord["result"] extends { review_exhausted?: infer P } ? P : never } });
        runner.run.mockResolvedValue(exhaustedJob);
        const runRes = await call<{ result: { review_exhausted: Record<string, unknown> } }>("orch_run", RUN_ARGS);
        expect(runRes.data.result.review_exhausted).toMatchObject({ ledger_file: LEDGER_FILE, full_packet_path: escapedPath });

        runner.listJobs.mockReturnValue([exhaustedJob]);
        const statusRes = await call<{ jobs: Array<{ result?: { review_exhausted?: Record<string, unknown> } }> }>("orch_status", { plan_id: PLAN_ID });
        expect(statusRes.data.jobs[0]?.result?.review_exhausted).toMatchObject({ ledger_file: LEDGER_FILE, full_packet_path: escapedPath });
      });
    });
  });

  it.each([1_000, 550])("retains the stage ID within a %i-byte output budget", async (bytes) => {
    limitOutput(bytes);
    const integration_id = "integration-large";
    const worktree = { path: join(root, ...Array<string>(3).fill("x".repeat(200))), branch: "stage", base_commit: "base" };
    runner.integrate.mockResolvedValueOnce({
      action: "stage", integration_id, job_ids: ["job_1"], warnings: [],
      stage: { ...worktree, ok: true, integration_id, candidate_sha: "candidate", artifact_digest: "digest",
        combined_diff_stat: "many files", changed_files: Array.from({ length: 1_000 }, (_, index) => `file-${index}`),
        has_binary_files: false, applied_job_ids: ["job_1"], worktree },
    });
    const reply = await call("orch_integrate", { action: "stage", job_id: "job_1" });
    expect(reply).toMatchObject({ isError: false, data: { integration_id, truncated: true } });
    if (bytes === 1_000) {
      expect(reply.data.stage).toEqual({ ok: true, path: worktree.path, candidate_sha: "candidate" });
    } else {
      expect(reply.data.ok).toBe(true);
    }
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(bytes);
  });

  describe("orch_status worktree diff summary", () => {
    const STAT_LINES = " src/a.ts | 4 ++--\n src/b.ts | 2 +-\n";
    const SHORTSTAT = "2 files changed, 3 insertions(+), 3 deletions(-)";
    type Row = { job_id: string; status?: string; worktree?: Record<string, unknown> };

    function writeJob(id: string, worktreeExtra: Record<string, unknown> | undefined, overrides: Partial<JobRecord> = {}): JobRecord {
      return job({
        job_id: id, subtask_id: id, mode: "write", isolation: "worktree",
        worktree: worktreeExtra && { path: `/tmp/wt/${id}`, branch: `b-${id}`, base_commit: "base", dirty: false,
          result_commit: "result", artifact_digest: "digest", artifact_status: "complete", ...worktreeExtra },
        result: result(`Done ${id}.`), ...overrides,
      });
    }

    function eligible(id: string, extra: Record<string, unknown> = {}, overrides: Partial<JobRecord> = {}): JobRecord {
      return writeJob(id, { changed_files: ["src/a.ts", "src/b.ts"], diff_stat: `${STAT_LINES} ${SHORTSTAT}\n`, ...extra }, overrides);
    }

    async function statusRows(jobs: JobRecord[]): Promise<Row[]> {
      runner.listJobs.mockReturnValue(jobs);
      const reply = await call<{ jobs: Row[] }>("orch_status", { plan_id: PLAN_ID });
      expect(reply.isError).toBe(false);
      return reply.data.jobs;
    }

    it("adds the validated count and shortstat to an eligible row without exposing raw capture fields", async () => {
      const [row] = await statusRows([eligible("w1")]);
      expect(row.worktree).toMatchObject({ result_commit: "result", changed_files_count: 2, diff_shortstat: SHORTSTAT });
      expect(row.worktree).not.toHaveProperty("changed_files");
      expect(row.worktree).not.toHaveProperty("diff_stat");
    });

    it("keeps orch_run and orch_cancel replies free of the summary fields", async () => {
      runner.run.mockResolvedValue(eligible("w1"));
      runner.cancelJob.mockResolvedValue(eligible("w1"));
      const run = await call("orch_run", { plan_id: PLAN_ID, subtask_id: "w1", prompt: "Write." });
      const cancel = await call("orch_cancel", { job_id: "w1" });
      for (const reply of [run, cancel]) {
        expect(reply.text).not.toContain("changed_files_count");
        expect(reply.text).not.toContain("diff_shortstat");
      }
    });

    it.each([
      ["an empty capture without result_commit", writeJob("w1", { result_commit: undefined, changed_files: [], diff_stat: "" })],
      ["a same-tree commit with an empty file list", writeJob("w1", { changed_files: [], diff_stat: "" })],
      ["an empty file list with a stale stat", writeJob("w1", { changed_files: [], diff_stat: ` ${SHORTSTAT}` })],
    ])("reports a count of 0 and no shortstat for %s", async (_name, record) => {
      const [row] = await statusRows([record]);
      expect(row.worktree).toMatchObject({ changed_files_count: 0 });
      expect(row.worktree).not.toHaveProperty("diff_shortstat");
    });

    it("counts both paths of a rename while the shortstat counts the file once", async () => {
      const [row] = await statusRows([eligible("w1", {
        changed_files: ["old/name.ts", "new/name.ts"], diff_stat: " {old => new}/name.ts | 0\n 1 file changed, 0 insertions(+), 0 deletions(-)",
      })]);
      expect(row.worktree).toMatchObject({ changed_files_count: 2, diff_shortstat: "1 file changed, 0 insertions(+), 0 deletions(-)" });
    });

    it("counts a sentinel-shaped literal path as one path", async () => {
      const [row] = await statusRows([eligible("w1", { changed_files: ["[... 7 more file(s) omitted ...]"], diff_stat: " 1 file changed, 1 insertion(+)" })]);
      expect(row.worktree).toMatchObject({ changed_files_count: 1, diff_shortstat: "1 file changed, 1 insertion(+)" });
    });

    it.each([
      ["both counts", " 3 files changed, 10 insertions(+), 2 deletions(-)\n", "3 files changed, 10 insertions(+), 2 deletions(-)"],
      ["insertions only", `${STAT_LINES}2 files changed, 1 insertion(+)`, "2 files changed, 1 insertion(+)"],
      ["deletions only", `${STAT_LINES} 1 file changed, 4 deletions(-)\r\n`, "1 file changed, 4 deletions(-)"],
      ["a bare file count", "1 file changed", "1 file changed"],
    ])("accepts a valid final line with %s", async (_name, diff_stat, expected) => {
      const [row] = await statusRows([eligible("w1", { diff_stat })]);
      expect(row.worktree).toMatchObject({ changed_files_count: 2, diff_shortstat: expected });
    });

    it.each([
      ["a malformed last line", `${STAT_LINES} 2 files changed, lots of changes`],
      ["a non-final summary followed by a file line", ` ${SHORTSTAT}\n src/c.ts | 1 +`],
      ["a redacted last line", " 2 files changed, 1 insertion(+) Authorization: Bearer abcdef0123456789abcdef"],
      ["an over-long last line", ` 2 files changed, ${"9".repeat(80)} insertions(+)`],
      ["a non-ASCII digit last line", " ２ files changed, 1 insertion(+)"],
      ["an empty diff_stat", ""],
      ["a missing diff_stat", undefined],
    ])("omits diff_shortstat for %s but keeps the count", async (_name, diff_stat) => {
      const [row] = await statusRows([eligible("w1", { diff_stat })]);
      expect(row.worktree).toMatchObject({ changed_files_count: 2 });
      expect(row.worktree).not.toHaveProperty("diff_shortstat");
    });

    it("accepts a last line of exactly 96 bytes and rejects 97", async () => {
      const make = (digits: number) => `1 file changed, ${"1".repeat(digits)} insertions(+), 1 deletion(-)`;
      const base = Buffer.byteLength(make(0));
      const fits = make(96 - base);
      expect(Buffer.byteLength(fits)).toBe(96);
      const [ok] = await statusRows([eligible("w1", { diff_stat: fits })]);
      expect(ok.worktree).toMatchObject({ diff_shortstat: fits });
      const [over] = await statusRows([eligible("w1", { diff_stat: make(97 - base) })]);
      expect(over.worktree).not.toHaveProperty("diff_shortstat");
    });

    it.each([
      ["trailing spaces on the summary line", ` ${SHORTSTAT}  `],
      ["a single trailing space on the summary line", ` ${SHORTSTAT} `],
      ["a trailing tab on the summary line", ` ${SHORTSTAT}\t`],
      ["a leading tab on the summary line", `\t${SHORTSTAT}`],
      ["a trailing blank line after the summary line", ` ${SHORTSTAT}\n\n`],
      ["a trailing CRLF blank line after the summary line", ` ${SHORTSTAT}\r\n\r\n`],
      ["a whitespace-only final line after the summary line", ` ${SHORTSTAT}\n  \n`],
    ])("omits diff_shortstat for %s instead of reading an earlier line", async (_name, tail) => {
      const [row] = await statusRows([eligible("w1", { diff_stat: `${STAT_LINES}${tail}` })]);
      expect(row.worktree).toMatchObject({ changed_files_count: 2 });
      expect(row.worktree).not.toHaveProperty("diff_shortstat");
    });

    it("trims leading spaces before applying the 96-byte limit", async () => {
      const make = (digits: number) => `1 file changed, ${"1".repeat(digits)} insertions(+), 1 deletion(-)`;
      const base = Buffer.byteLength(make(0));
      const fits = make(96 - base);
      const over = make(97 - base);
      expect([Buffer.byteLength(fits), Buffer.byteLength(over)]).toEqual([96, 97]);
      const [ok] = await statusRows([eligible("w1", { diff_stat: `${STAT_LINES}   ${fits}\n` })]);
      expect(ok.worktree).toMatchObject({ diff_shortstat: fits });
      const [tooLong] = await statusRows([eligible("w1", { diff_stat: `${STAT_LINES}   ${over}\n` })]);
      expect(tooLong.worktree).toMatchObject({ changed_files_count: 2 });
      expect(tooLong.worktree).not.toHaveProperty("diff_shortstat");
    });

    it("accepts a valid summary behind 256 or more leading spaces", async () => {
      const summary = "1 file changed, 1 insertion(+)";
      for (const spaces of [256, 257, 1000]) {
        const [row] = await statusRows([eligible("w1", { diff_stat: `${STAT_LINES}${" ".repeat(spaces)}${summary}` })]);
        expect(row.worktree).toMatchObject({ diff_shortstat: summary });
      }
    });

    it("omits diff_shortstat only because redaction changed a line that otherwise matches", async () => {
      const secret = "12345678";
      const diff_stat = `${STAT_LINES} 1 file changed, ${secret} insertions(+)`;
      try {
        const [plain] = await statusRows([eligible("w1", { diff_stat })]);
        expect(plain.worktree).toMatchObject({ diff_shortstat: `1 file changed, ${secret} insertions(+)` });
        registerSecretValues([secret]);
        const [redacted] = await statusRows([eligible("w1", { diff_stat })]);
        expect(redacted.worktree).toMatchObject({ changed_files_count: 2 });
        expect(redacted.worktree).not.toHaveProperty("diff_shortstat");
      } finally {
        clearRegisteredSecretValues();
      }
    });

    it("redacts the final line before stripping its leading spaces", async () => {
      const diff_stat = " 1 file changed, 2 insertions(+)";
      const record = () => eligible("w1", { changed_files: ["a.ts"], diff_stat });
      try {
        registerSecretValues([" 1 file "]);
        const [redacted] = await statusRows([record()]);
        expect(redacted.worktree).toMatchObject({ changed_files_count: 1 });
        expect(redacted.worktree).not.toHaveProperty("diff_shortstat");
      } finally {
        clearRegisteredSecretValues();
      }
      const [plain] = await statusRows([record()]);
      expect(plain.worktree).toMatchObject({ diff_shortstat: "1 file changed, 2 insertions(+)" });
    });

    it("reads only the tail of a huge diff_stat", async () => {
      const huge = `${" file | 1 +\n".repeat(200_000)}${SHORTSTAT}`;
      const [row] = await statusRows([eligible("w1", { diff_stat: huge })]);
      expect(row.worktree).toMatchObject({ diff_shortstat: SHORTSTAT });
    });

    it.each([
      ["a readonly cwd_from row with a captured file list", writeJob("r1", { changed_files: ["a.ts"], diff_stat: " 1 file changed" }, { mode: "readonly" })],
      ["a shared write with an otherwise eligible capture", eligible("s1", {}, { isolation: "shared" })],
      ["a failed job with a complete capture", eligible("f1", {}, { status: "failed" })],
      ["a timed-out dirty write", eligible("t1", { dirty: true }, { status: "timed_out" })],
      ["a cancelled dirty write", eligible("c1", { dirty: true }, { status: "cancelled" })],
      ["a running continuation carrying a stale complete parent capture", eligible("k1", {}, { status: "running", result: undefined, continued_from: "parent" })],
      ["a running continuation carrying a stale parent capture without artifact_status", eligible("k2", { artifact_status: undefined }, { status: "running", result: undefined, continued_from: "parent" })],
      ["a failed continuation carrying a stale parent capture without artifact_status", eligible("k3", { artifact_status: undefined }, { status: "failed", continued_from: "parent" })],
      ["a failed continuation whose capture failed", eligible("k4", { artifact_status: "failed" }, { status: "failed", continued_from: "parent" })],
      ["a completed continuation whose capture failed", eligible("k5", { artifact_status: "failed" }, { continued_from: "parent" })],
      ["a row without a changed_files array", writeJob("n1", { diff_stat: " 1 file changed" })],
    ])("omits both fields for %s", async (_name, record) => {
      const [row] = await statusRows([record]);
      expect(row.worktree ?? {}).not.toHaveProperty("changed_files_count");
      expect(row.worktree ?? {}).not.toHaveProperty("diff_shortstat");
    });

    it("never re-adds worktree to a tight row that dropped it", async () => {
      limitOutput(500);
      const record = eligible("w1", {}, { result: result("x".repeat(4_000), { contract: "valid", structured: VERDICT }) });
      runner.listJobs.mockReturnValue([record]);
      const reply = await call<{ jobs: Row[] }>("orch_status", { plan_id: PLAN_ID });
      expect(reply.isError).toBe(false);
      expect(reply.text).not.toContain("changed_files_count");
      expect(reply.data.jobs[0]).not.toHaveProperty("worktree");
    });

    describe("BASELINE_FIRST pagination", () => {
      type Page = { cursor?: string; next?: { args: Record<string, unknown> }; omitted_jobs?: number; unseen_count?: number;
        plan_progress?: unknown; progress_summary?: string; jobs: Row[] };
      const ids = ["w1", "w2", "w3", "w4"];
      const fixture = (withCapture: boolean) => [
        ...ids.map((id) => withCapture ? eligible(id, { path: `/tmp/${"p".repeat(60)}/${id}` }, { result: result("s".repeat(120)) })
          : writeJob(id, { path: `/tmp/${"p".repeat(60)}/${id}` }, { result: result("s".repeat(120)) })),
        job({ job_id: "run1", subtask_id: "run1", status: "running", mode: "write", isolation: "worktree" }),
      ];

      const withoutStat = (jobs: JobRecord[]) => jobs.map((record) => record.worktree
        ? { ...record, worktree: { ...record.worktree, diff_stat: undefined } } : record);

      const TERMINAL_IDS = ids;
      const BOOT = "boot";
      const incomingSeq = (cursor: unknown): number | undefined => {
        const match = typeof cursor === "string" ? new RegExp(`^${BOOT}:(\\d+)$`).exec(cursor) : null;
        return match ? Number(match[1]) : undefined;
      };

      /** Mirrors OrchestratorRunner.waitForStatusDetailed: terminal jobs get terminalSeq 1..n in order, and a cursor only reports later changes.
       * The running job finishes (seq n+1) once the caller acknowledged every other terminal job, so a paging loop can reach the end. */
      function stage(jobs: JobRecord[]) {
        runner.getPlanProgress.mockResolvedValue(progress());
        runner.waitForStatusDetailed.mockImplementation(async (options: { cursor?: string }) => {
          const acknowledged = incomingSeq(options.cursor);
          const finishRunning = acknowledged !== undefined && acknowledged >= TERMINAL_IDS.length;
          const visible = jobs.map((record) => record.job_id === "run1" && finishRunning
            ? { ...record, status: "completed" as const, result: result("done") } : record);
          const seqs: Record<string, { changeSeq: number; terminalSeq?: number }> = {};
          let nextSeq = 0;
          for (const record of visible) {
            if (record.status === "running") { seqs[record.job_id] = { changeSeq: 0 }; continue; }
            nextSeq += 1;
            seqs[record.job_id] = { changeSeq: nextSeq, terminalSeq: nextSeq };
          }
          const changed = visible.filter((record) => acknowledged === undefined
            ? record.status !== "running" : seqs[record.job_id].changeSeq > acknowledged);
          return {
            jobs: visible, cursor: `${BOOT}:${nextSeq}`, changedJobIds: changed.map((record) => record.job_id),
            wakeReason: "terminal" as const, heldMs: 0, activity: {}, jobSeqs: seqs,
          };
        });
      }

      async function pages(bytes: number): Promise<{ pages: Page[]; texts: string[] }> {
        limitOutput(bytes);
        const collected: Page[] = [];
        const texts: string[] = [];
        let args: Record<string, unknown> = { plan_id: PLAN_ID, until: "any_terminal", wait_ms: 0 };
        for (let index = 0; index < 12; index += 1) {
          const reply = await call<Page>("orch_status", args);
          collected.push(reply.data);
          texts.push(reply.text);
          if (reply.isError || !reply.data.next) break;
          args = { ...reply.data.next.args, wait_ms: 0 };
        }
        return { pages: collected, texts };
      }

      /** Freezes only the wall clock (real I/O timers stay untouched) so a minute boundary cannot change progress_summary between compared requests. */
      async function withFrozenNow(run: () => Promise<void>): Promise<void> {
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now());
        try {
          await run();
        } finally {
          nowSpy.mockRestore();
        }
      }

      const stripSummary = (page: Page): Page => ({ ...page, jobs: page.jobs.map((row) => {
        if (!row.worktree) return row;
        const { changed_files_count: _count, diff_shortstat: _stat, ...worktree } = row.worktree;
        return { ...row, worktree };
      }) });

      /** Following next.args until next is absent must show every terminal row, each page moving the cursor strictly forward. */
      function assertReachesEveryTerminalRow(collected: Page[], label: string): void {
        expect(collected.at(-1)!.next, `${label}: the chain ends without next`).toBeUndefined();
        const completedIds = new Set(collected.flatMap((page) => page.jobs.filter((row) => row.status === "completed").map((row) => row.job_id)));
        for (const id of [...ids, "run1"]) expect(completedIds.has(id), `${label}: ${id} delivered as completed`).toBe(true);
        const lastTerminalSeq = TERMINAL_IDS.length + 1;
        expect(collected.at(-1)!.cursor, `${label}: final cursor is the last terminal sequence`).toBe(`${BOOT}:${lastTerminalSeq}`);
        let previous = -1;
        for (const page of collected) {
          const seq = incomingSeq(page.cursor);
          expect(seq, `${label}: cursor ${page.cursor} is a boot cursor`).toBeDefined();
          expect(seq!, `${label}: cursor ${page.cursor} moves forward`).toBeGreaterThan(previous);
          previous = seq!;
        }
      }

      it("keeps rows, cursor, next, counts and progress identical to the baseline under every byte budget", async () => withFrozenNow(async () => {
          stage(fixture(false));
          const baselineFull = await pages(1_000_000);
          const baselineBytes = Buffer.byteLength(baselineFull.texts[0]);
          stage(fixture(true));
          const bothFull = await pages(1_000_000);
          const bothBytes = Buffer.byteLength(bothFull.texts[0]);
          stage(withoutStat(fixture(true)));
          const countBytes = Buffer.byteLength((await pages(1_000_000)).texts[0]);
          expect(bothBytes).toBeGreaterThan(countBytes);
          expect(countBytes).toBeGreaterThan(baselineBytes);
          expect(bothFull.pages[0].progress_summary).toBeDefined();

          const modes = new Set<string>();
          let longestChain = 0;
          const budgets = [bothBytes, countBytes, baselineBytes, bothBytes - 1, countBytes - 1,
            ...Array.from({ length: 16 }, (_, index) => 600 + index * Math.ceil((bothBytes - 600) / 16))];
          for (const bytes of budgets) {
            stage(fixture(false));
            const expected = await pages(bytes);
            stage(fixture(true));
            const actual = await pages(bytes);
            expect(actual.pages.map(stripSummary), `budget ${bytes}`).toEqual(expected.pages);
            assertReachesEveryTerminalRow(actual.pages, `budget ${bytes}`);
            longestChain = Math.max(longestChain, actual.pages.length);
            for (const [index, page] of actual.pages.entries()) {
              expect(Buffer.byteLength(actual.texts[index])).toBeLessThanOrEqual(bytes);
              const rows = page.jobs.filter((row) => row.worktree && "changed_files_count" in row.worktree);
              if (page.jobs.some((row) => row.worktree)) {
                const withStat = rows.filter((row) => row.worktree && "diff_shortstat" in row.worktree).length;
                // Every eligible row on a page shares one mode: both fields, only the count, or neither.
                const eligibleRows = page.jobs.filter((row) => ids.includes(row.job_id) && row.worktree).length;
                expect([0, eligibleRows]).toContain(rows.length);
                expect([0, rows.length]).toContain(withStat);
                modes.add(rows.length === 0 ? "none" : withStat === 0 ? "count" : "both");
              }
            }
          }
          expect([...modes].sort()).toEqual(["both", "count", "none"]);
          // The tight budgets really paged: some chain needed several `next` hops to reach every terminal row.
          expect(longestChain).toBeGreaterThanOrEqual(3);
      }), 30_000);

      it.each([
        ["both fields fit", (sizes: number[]) => sizes[0], "both"],
        ["only the count fits", (sizes: number[]) => sizes[1], "count"],
        ["neither fits", (sizes: number[]) => sizes[2], "none"],
      ])("degrades exactly when %s", async (_name, pick, mode) => withFrozenNow(async () => {
          stage(fixture(false));
          const baseline = Buffer.byteLength((await pages(1_000_000)).texts[0]);
          stage(fixture(true));
          const both = Buffer.byteLength((await pages(1_000_000)).texts[0]);
          stage(withoutStat(fixture(true)));
          const count = Buffer.byteLength((await pages(1_000_000)).texts[0]);
          const bytes = pick([both, count, baseline]);
          stage(fixture(true));
          const actual = await pages(bytes);
          stage(fixture(false));
          const expected = await pages(bytes);
          expect(actual.pages.map(stripSummary)).toEqual(expected.pages);
          assertReachesEveryTerminalRow(actual.pages, `mode ${mode}`);
          const [first] = actual.pages;
          const worktree = first.jobs[0].worktree!;
          expect("changed_files_count" in worktree).toBe(mode !== "none");
          expect("diff_shortstat" in worktree).toBe(mode === "both");
      }));
    });
  });
});
