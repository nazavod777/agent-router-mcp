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
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import type { ToolDependencies } from "../../src/mcp/tools.js";
import type { PlanPreviewResult } from "../../src/planner/preview.js";
import type { PlanProgressSummary } from "../../src/runtime/plan-ledger.js";
import type { JobRecord } from "../../src/types.js";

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
});
