import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterRegistryLike, CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import { OrchestratorRunner } from "../../src/runtime/runner.js";
import type { JobRecord } from "../../src/types.js";

const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const WAIT_TIMEOUT_MS = 8_000;
const POLL_MS = 20;
/**
 * Held-author test budget: parallel readiness poll (WAIT_TIMEOUT_MS) + MCP wake wait << held worker deadline < Vitest timeout,
 * so a slow runner can neither time the held mock worker out early nor hang past the test timeout.
 */
const HELD_WAKE_WAIT_MS = 10_000;
const HELD_WORKER_DEADLINE_SEC = 40;
const HELD_AUTHOR_TEST_TIMEOUT_MS = 50_000;
/** Headroom above the server-side wake wait for the SDK request timeout, so teardown never waits on the 60s SDK default. */
const HELD_WAKE_SDK_TIMEOUT_MS = HELD_WAKE_WAIT_MS + 5_000;
const TERMINAL = new Set(["completed", "failed", "timed_out", "cancelled"]);
const PLAN_RESULT = { steps: [], risks: [], rejected_options: [] };
const PATCH_RESULT = { files_changed: ["site/index.html"], requirements_covered: ["R1"], checks_run: [], checks_passed: true, open_issues: [] };
const APPROVE = { decision: "approve", reasons: ["Consistent."], must_fix: [] };
const CHANGES = { decision: "request_changes", reasons: ["Wrong gamma."], must_fix: [{ description: "Fix the gamma value." }] };
/** Each marked author's diff alone fits the upstream budget; three of them together do not. */
const LARGE_DIFF_BYTES = 10 * 1024;
const MAX_UPSTREAM_ARTIFACT_BYTES = 16 * 1024;
const UPSTREAM_BLOCK = /<upstream_artifacts untrusted="true">\n[\s\S]*?\n<\/upstream_artifacts>/;
const MONITORS = [
  { id: "m1", title: "ASUS #1", prompt: "Tune the first ASUS monitor." },
  { id: "m2", title: "ARDOR", prompt: "Tune the ARDOR monitor." },
  { id: "m3", title: "ASUS #2", prompt: "Tune the second ASUS monitor." },
];

const fence = (value: unknown) => "```orch_result\n" + JSON.stringify(value) + "\n```";

describe("workflow.deliverables end to end over MCP (preview -> launch ready -> coherence gate)", () => {
  let root: string;
  let cwd: string;
  let client: Client;
  let runner: OrchestratorRunner;
  let closeAll: () => Promise<void>;
  /** Deliverable whose verifier requests changes; undefined approves everything. */
  let rejectDeliverable: string | undefined;
  /** Deliverable whose verifier stays running until the gate file exists; undefined holds nothing. */
  let holdDeliverable: string | undefined;
  let gateFile: string;
  /** When set, write authors of these deliverables commit a large marked file and reviews approve with marked reasons. */
  let markedDeliverables: readonly string[];
  /** The exact prompt the coherence worker received, captured by the stub adapter. */
  let coherencePrompt: string | undefined;
  /** When set, marked write authors report this file list in patch_report instead of the file they really wrote. */
  let reportedFiles: string[] | undefined;
  /** Write authors of these deliverables write a ready marker, then stay running until their release marker exists. */
  let heldAuthors: readonly string[];

  const readyFileOf = (id: string) => join(root, `author-ready-${id}`);
  const releaseFileOf = (id: string) => join(root, `author-release-${id}`);
  const markedDeliverableOf = (prompt: string): string | undefined =>
    markedDeliverables.find((id) => prompt.includes(`Deliverable ${id} (`));
  const marker = (id: string, kind: "DIFF" | "PATCH" | "VERDICT") => `${id.toUpperCase()}_${kind}_MARKER`;

  /** A plain-text file of about LARGE_DIFF_BYTES whose first line is the deliverable's diff marker. */
  function largeFileFor(id: string): string {
    const lines = [marker(id, "DIFF")];
    for (let line = 1; lines.join("\n").length < LARGE_DIFF_BYTES; line++) lines.push(`deliverable ${id} note line ${line} keeps the diff large`);
    return lines.join("\n") + "\n";
  }

  /** Answers by the stored prompt/mode: write authors emit patch_report, reviews/verifiers/coherence emit verdict, researchers emit plan. */
  function answerFor(prompt: string, mode: "readonly" | "write"): unknown {
    const marked = prompt.includes("Review the deliverables below together") ? undefined : markedDeliverableOf(prompt);
    if (mode === "write") {
      return marked === undefined
        ? PATCH_RESULT
        : { ...PATCH_RESULT, files_changed: reportedFiles ?? [`${marked}/notes.txt`], requirements_covered: [marker(marked, "PATCH")] };
    }
    if (marked !== undefined) return { ...APPROVE, reasons: [marker(marked, "VERDICT")] };
    if (prompt.includes("Review the deliverables below together")) return APPROVE;
    if (prompt.includes("Independently verify the research result")) {
      return rejectDeliverable && prompt.includes(`Deliverable ${rejectDeliverable} (`) ? CHANGES : APPROVE;
    }
    if (prompt.includes("Review ") || prompt.includes("Verify that the patch")) return APPROVE;
    return PLAN_RESULT;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-deliverables-e2e-")));
    cwd = join(root, "project");
    await mkdir(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
    execFileSync("git", ["config", "user.name", "Test"], { cwd });
    await writeFile(join(cwd, "README.md"), "# demo\n");
    execFileSync("git", ["add", "README.md"], { cwd });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
    rejectDeliverable = undefined;
    holdDeliverable = undefined;
    markedDeliverables = [];
    coherencePrompt = undefined;
    reportedFiles = undefined;
    heldAuthors = [];
    gateFile = join(root, "release-verifier");
    const adapter: CliAdapter = {
      driver: "claude",
      securityGuarantees: { readonly: "os_sandbox", write: "os_sandbox" },
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        const output = JSON.stringify(fence(answerFor(input.prompt, input.mode)));
        if (input.prompt.includes("Review the deliverables below together")) coherencePrompt = input.prompt;
        const held = holdDeliverable !== undefined && input.prompt.includes("Independently verify the research result") &&
          input.prompt.includes(`Deliverable ${holdDeliverable} (`);
        const marked = input.mode === "write" ? markedDeliverableOf(input.prompt) : undefined;
        // A marked author writes its large file into its own worktree, so the runner captures it as the job's diff.
        const writeLargeFile = marked === undefined ? "" :
          `const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(join(input.cwd, marked))}, { recursive: true }); ` +
          `fs.writeFileSync(${JSON.stringify(join(input.cwd, marked, "notes.txt"))}, ${JSON.stringify(largeFileFor(marked))}); `;
        const heldAuthor = input.mode === "write" ? heldAuthors.find((id) => input.prompt.includes(`Deliverable ${id} (`)) : undefined;
        // A held verifier polls for the gate file the test creates, so the test decides when it finishes.
        const script = heldAuthor !== undefined
          ? `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(readyFileOf(heldAuthor))}, "ready"); ` +
            `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(releaseFileOf(heldAuthor))})) { clearInterval(timer); ` +
            `${writeLargeFile}process.stdout.write(${JSON.stringify(output)} + "\\n"); } }, 20);`
          : held
          ? `const fs = require("node:fs"); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(gateFile)})) { ` +
            `clearInterval(timer); process.stdout.write(${JSON.stringify(output)} + "\\n"); } }, 20);`
          : `${writeLargeFile}process.stdout.write(${JSON.stringify(output)} + "\\n")`;
        return {
          command: process.execPath, args: ["-e", script],
          stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode: "buffered",
        };
      },
      createStreamParser() {
        const lines: string[] = [];
        return {
          pushLine(line) { if (line) lines.push(JSON.parse(line) as string); },
          finish: () => ({ ok: true, summary: lines.join("\n") }),
          checkpoint: () => ({ tool_trail: [], turns: 0 }),
        };
      },
    };
    const health = (id: string, driver: CliAdapter["driver"]) => ({
      harness: id, driver, enabled: true, installed: true, auth_status: "ready" as const,
      security_guarantees: { readonly: "os_sandbox" as const, write: "os_sandbox" as const }, checked_at: new Date().toISOString(),
    });
    const registry: AdapterRegistryLike = {
      get: () => adapter,
      probeHarness: async (id, harness) => health(id, harness.driver),
      getCachedHealth: (id, harness) => health(id, harness.driver),
    };
    const configPath = join(root, "override.toml");
    await writeFile(configPath, "[defaults]\nmax_timeout_sec = 6\n");
    const configManager = new ConfigManager({ defaultPath: CATALOG_PATH, userPath: configPath });
    runner = new OrchestratorRunner({
      configManager, adapterRegistry: registry, runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"), allowedCwdRoots: [root], env: {}, cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
    const server = createOrchestratorMcpServer({ configManager, adapterRegistry: registry, runner, settleMs: 0 });
    client = new Client({ name: "deliverables-e2e", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closeAll = async () => {
      await client.close();
      await server.close();
      await runner.shutdown();
    };
  });

  afterEach(async () => {
    await closeAll();
    await rm(root, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>, options?: RequestOptions): Promise<{ isError: boolean; data: any }> {
    const reply = await client.callTool({ name, arguments: args }, undefined, options);
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { isError: reply.isError === true, data: JSON.parse(text) };
  }

  async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    for (;;) {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise((resolveWait) => setTimeout(resolveWait, POLL_MS));
    }
  }

  const jobsOf = (planId: string): JobRecord[] => runner.listJobs({ planId });

  /** Launches every ready node over MCP and waits until all of them finished; returns the launched subtask IDs. */
  async function launchWave(planId: string): Promise<string[]> {
    const before = new Set(jobsOf(planId).map((job) => job.job_id));
    const reply = await call("orch_run", { plan_id: planId, launch: "ready", cwd });
    expect(reply.isError, JSON.stringify(reply.data)).toBe(false);
    const launched = jobsOf(planId).filter((job) => !before.has(job.job_id)).map((job) => job.subtask_id!);
    await waitFor(() => jobsOf(planId).every((job) => TERMINAL.has(job.status)) || undefined, `wave of ${planId}`);
    return launched.sort();
  }

  async function previewMonitors(): Promise<string> {
    const reply = await call("orch_plan_preview", {
      cwd, workflow: {
        kind: "research_review", subject: "Optimize monitors", author_prompt: "Find the best picture settings.", deliverables: MONITORS,
      },
    });
    expect(reply.isError, JSON.stringify(reply.data)).toBe(false);
    expect(reply.data).toMatchObject({ workflow_kind: "research_review", launchable: true,
      waves: [["m1.research", "m2.research", "m3.research"], ["m1.verify", "m2.verify", "m3.verify"], ["coherence"]] });
    expect(reply.data.ignored_arguments).toBeUndefined();
    return reply.data.plan_id as string;
  }

  it("coherence waits for every deliverable's approval and never runs while one verifier requests changes", async () => {
    rejectDeliverable = "m2";
    const planId = await previewMonitors();
    expect(await launchWave(planId)).toEqual(["m1.research", "m2.research", "m3.research"]);
    expect(await launchWave(planId)).toEqual(["m1.verify", "m2.verify", "m3.verify"]);
    const verdicts = Object.fromEntries(jobsOf(planId).filter((job) => job.subtask_id?.endsWith(".verify"))
      .map((job) => [job.subtask_id, (job.result?.structured as { decision?: string } | undefined)?.decision]));
    expect(verdicts).toEqual({ "m1.verify": "approve", "m2.verify": "request_changes", "m3.verify": "approve" });
    await call("orch_run", { plan_id: planId, launch: "ready", cwd });
    expect(jobsOf(planId).some((job) => job.subtask_id === "coherence")).toBe(false);
    const progress = await waitFor(async () => {
      const current = await runner.getPlanProgress!(planId);
      return current?.blocked?.coherence ? current : undefined;
    }, "coherence to be blocked");
    expect(progress.blocked.coherence!.join(" ")).toContain("request_changes");
  }, 30_000);

  it("launches coherence once all three verifiers approve", async () => {
    const planId = await previewMonitors();
    await launchWave(planId);
    await launchWave(planId);
    expect(await launchWave(planId)).toEqual(["coherence"]);
    const coherence = jobsOf(planId).find((job) => job.subtask_id === "coherence")!;
    expect(coherence).toMatchObject({ status: "completed", result: { contract: "valid", structured: { decision: "approve" } } });
  }, 20_000);

  it("keeps coherence gated while one approval is outstanding and launches it exactly once after the last one", async () => {
    holdDeliverable = "m3";
    // The default 6s worker deadline is shorter than the progress waits below; this test raises it for its own jobs only.
    await writeFile(join(root, "override.toml"), `[defaults]\nmax_timeout_sec = ${HELD_WORKER_DEADLINE_SEC}\ndefault_timeout_sec = ${HELD_WORKER_DEADLINE_SEC}\n`);
    try {
      const planId = await previewMonitors();
      expect(await launchWave(planId)).toEqual(["m1.research", "m2.research", "m3.research"]);
      const verifiers = await call("orch_run", { plan_id: planId, launch: "ready", cwd });
      expect(verifiers.isError, JSON.stringify(verifiers.data)).toBe(false);
      const statusOf = (id: string) => jobsOf(planId).find((job) => job.subtask_id === id)?.status;
      await waitFor(() => (statusOf("m1.verify") === "completed" && statusOf("m2.verify") === "completed") || undefined, "m1/m2 approvals");
      await waitFor(() => statusOf("m3.verify") === "running" || undefined, "m3.verify running");
      expect(statusOf("m3.verify")).toBe("running");
      const decision = (id: string) => (jobsOf(planId).find((job) => job.subtask_id === id)?.result?.structured as { decision?: string } | undefined)?.decision;
      expect([decision("m1.verify"), decision("m2.verify")]).toEqual(["approve", "approve"]);

      const early = await call("orch_run", { plan_id: planId, launch: "ready", cwd });
      expect(early.isError, JSON.stringify(early.data)).toBe(false);
      expect((early.data.launched as Array<{ subtask_id: string }>).map((job) => job.subtask_id)).not.toContain("coherence");
      expect(jobsOf(planId).some((job) => job.subtask_id === "coherence")).toBe(false);
      const pending = await runner.getPlanProgress!(planId);
      expect(pending?.ready ?? []).not.toContain("coherence");

      await writeFile(gateFile, "go");
      await waitFor(() => statusOf("m3.verify") === "completed" || undefined, "m3 approval");
      expect(decision("m3.verify")).toBe("approve");
      expect(await launchWave(planId)).toEqual(["coherence"]);
      // A further batch launch finds nothing left and never starts coherence twice.
      const after = await call("orch_run", { plan_id: planId, launch: "ready", cwd });
      expect(after.isError, JSON.stringify(after.data)).toBe(false);
      expect(after.data.launched).toEqual([]);
      expect(jobsOf(planId).filter((job) => job.subtask_id === "coherence")).toHaveLength(1);
      expect(jobsOf(planId).find((job) => job.subtask_id === "coherence")).toMatchObject({ status: "completed", result: { structured: { decision: "approve" } } });
    } finally {
      // Always release the held verifier, so a failing assertion never leaves its child polling until the worker deadline.
      await writeFile(gateFile, "go");
    }
  }, HELD_AUTHOR_TEST_TIMEOUT_MS);

  it("refuses a per-deliverable model choice at the MCP layer without saving a plan", async () => {
    const reply = await call("orch_plan_preview", {
      cwd, workflow: { kind: "research_review", deliverables: [MONITORS[0], { ...MONITORS[1], model: "pi-glm-5.3" }] },
    });
    expect(reply).toMatchObject({ isError: true, data: { error: { code: "INVALID_INPUT", message: expect.stringContaining("share one role routing") } } });
    const tournament = await call("orch_plan_preview", { cwd, workflow: { kind: "tournament", deliverables: MONITORS } });
    expect(tournament.data.error).toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("ONE deliverable") });
  });

  it("accepts layout, coherence, visual_review and explorer_roles through the tool schema", async () => {
    const unified = await call("orch_plan_preview", {
      cwd, workflow: { kind: "two_stage_review", author_task_type: "ui_design", layout: "combined", deliverables: MONITORS.slice(0, 2), visual_review: "false" },
    });
    expect(unified.isError, JSON.stringify(unified.data)).toBe(false);
    expect(unified.data.items.map((row: { id: string }) => row.id)).toEqual(["author", "spec_review", "code_review"]);
    const noCoherence = await call("orch_plan_preview", { cwd, workflow: { kind: "research_review", deliverables: MONITORS.slice(0, 2), coherence: false } });
    expect(noCoherence.data.items.map((row: { id: string }) => row.id)).toEqual(["m1.research", "m1.verify", "m2.research", "m2.verify"]);
    const ultraplan = await call("orch_plan_preview", { cwd, workflow: { kind: "ultraplan", explorer_roles: ["research", "architecture"] } });
    expect(ultraplan.data.items.map((row: { role: string }) => row.role)).toEqual(["research", "architecture", "second_opinion"]);
    const typo = await call("orch_plan_preview", { cwd, workflow: { kind: "research_review", deliverables: [{ ...MONITORS[0], scopes: ["a"] }, MONITORS[1]] } });
    // Like every other tool argument, an unknown deliverable key is ignored and reported, never silently dropped.
    expect(typo.isError).toBe(false);
    expect(typo.data.ignored_arguments).toEqual(['workflow.deliverables[0].scopes (did you mean "scope"?)']);
  });

  it("accepts 16 auto_advance nodes and rejects 17 through orch_plan_preview", async () => {
    const ok16 = await call("orch_plan_preview", {
      cwd, auto_advance: true,
      workflow: { kind: "spec_driven", title: "Three templates", prompt: "Build templates", deliverables: MONITORS, coherence: true },
    });
    expect(ok16.isError, JSON.stringify(ok16.data)).toBe(false);
    expect((ok16.data.items as unknown[]).length).toBe(16);

    const err17 = await call("orch_plan_preview", {
      cwd, auto_advance: true,
      workflow: { kind: "spec_driven", title: "Three templates", prompt: "Build templates", deliverables: MONITORS, coherence: true },
      subtasks: [{ id: "extra_note", task_type: "writing", mode: "readonly", title: "Extra summary", depends_on: ["coherence"], prompt: "Summarize." }],
    });
    expect(err17).toMatchObject({ isError: true, data: { error: { code: "PLAN_REQUIRED", details: { max_subtasks: 16 } } } });
  });

  it("keeps peer diagnostics in a preview trimmed to its leanest launchable step", async () => {
    const subtasks = ["a", "b", "c"].map((id, index) => ({
      id, title: `Template ${id}`, task_type: "ui_design", prompt: "x".repeat(4_000),
      override: { harness: ["claude", "codex", "opencode"][index] },
    }));
    const full = await call("orch_plan_preview", { cwd, subtasks });
    expect(full.isError, JSON.stringify(full.data).slice(0, 400)).toBe(false);
    const tags = (warnings: string[]) => warnings.filter((warning) => warning.startsWith("peer_")).map((warning) => warning.split(" — ")[0]);
    expect(tags(full.data.warnings)).toEqual(["peer_route_skew", "peer_single_pass"]);
    expect(full.data.markdown_table).toContain("⚠ peer_route_skew");
    expect((full.data.warnings as string[]).some((warning) => !warning.startsWith("peer_")), "per-row warnings exist to shed").toBe(true);
    // A byte budget that forces the step without the markdown table and the per-row warning list still keeps them.
    const bytes = Buffer.byteLength(JSON.stringify(full.data), "utf8");
    await writeFile(join(root, "override.toml"), `[defaults]\nmax_timeout_sec = 6\nmax_mcp_output_bytes = ${bytes - 4_000}\n`);
    const trimmed = await call("orch_plan_preview", { cwd, subtasks });
    expect(trimmed.isError, JSON.stringify(trimmed.data).slice(0, 400)).toBe(false);
    expect(trimmed.data).not.toHaveProperty("markdown_table");
    expect(trimmed.data.warnings.every((warning: string) => warning.startsWith("peer_"))).toBe(true);
    expect(tags(trimmed.data.warnings)).toEqual(["peer_route_skew", "peer_single_pass"]);
    expect((trimmed.data.items as Array<Record<string, unknown>>).every((row) => row.prompt_stored === true && !("prompt" in row))).toBe(true);
  });

  it("emits both peer warnings through orch_plan_preview for the 3-monitor fan-in shape", async () => {
    const reply = await call("orch_plan_preview", {
      cwd,
      subtasks: [
        { id: "asus_1", title: "ASUS XG27AQMR", task_type: "architecture", mode: "readonly", override: { model: "claude-opus-5-5" } },
        { id: "ardor", title: "ARDOR AQ27H1", task_type: "architecture", mode: "readonly", override: { model: "pi-glm-5.3" } },
        { id: "asus_2", title: "ASUS VG249QM1A", task_type: "architecture", mode: "readonly", override: { model: "claude-opus-5-5" } },
        { id: "wave_2", title: "Cross-check all 3 monitors", task_type: "second_opinion", mode: "readonly", depends_on: ["asus_1", "ardor", "asus_2"] },
      ],
    });
    expect(reply.isError, JSON.stringify(reply.data)).toBe(false);
    const warnings = (reply.data.warnings as string[]).filter((w) => w.startsWith("peer_")).map((w) => w.split(" — ")[0]);
    expect(warnings).toEqual(["peer_route_skew", "peer_single_pass"]);
  });

  it("executes 3 UI templates with isolated worktrees and per-template reviews through coherence", async () => {
    const templates = [
      { id: "tpl_1", title: "Minimal editorial", prompt: "Create template 1.", scope: ["tpl1/**"] },
      { id: "tpl_2", title: "Dark SaaS", prompt: "Create template 2.", scope: ["tpl2/**"] },
      { id: "tpl_3", title: "Portfolio grid", prompt: "Create template 3.", scope: ["tpl3/**"] },
    ];
    const preview = await call("orch_plan_preview", {
      cwd,
      workflow: { kind: "two_stage_review", author_task_type: "ui_design", title: "Site templates", deliverables: templates, coherence: true },
    });
    expect(preview.isError, JSON.stringify(preview.data)).toBe(false);
    const planId = preview.data.plan_id as string;
    const authors = (preview.data.items as Array<{ id: string; model: string; isolation: string }>).filter((row) => row.id.endsWith(".author"));
    expect(authors).toHaveLength(3);
    expect(new Set(authors.map((row) => row.model)).size).toBe(1);
    expect(authors.every((row) => row.isolation === "worktree")).toBe(true);
    // Wave 1: 3 isolated authors; Wave 2: 3 spec_reviews; Wave 3: 3 code_reviews + 3 ui_reviews; Wave 4: coherence.
    expect((await launchWave(planId)).sort()).toEqual(["tpl_1.author", "tpl_2.author", "tpl_3.author"]);
    expect((await launchWave(planId)).sort()).toEqual(["tpl_1.spec_review", "tpl_2.spec_review", "tpl_3.spec_review"]);
    expect((await launchWave(planId)).sort()).toEqual([
      "tpl_1.code_review", "tpl_1.ui_review", "tpl_2.code_review", "tpl_2.ui_review", "tpl_3.code_review", "tpl_3.ui_review",
    ]);
    expect(await launchWave(planId)).toEqual(["coherence"]);
    const coherence = jobsOf(planId).find((job) => job.subtask_id === "coherence")!;
    expect(coherence).toMatchObject({ status: "completed", result: { contract: "valid", structured: { decision: "approve" } } });
  }, 20_000);

  it("hands coherence every deliverable's diff, patch_report and terminal verdict when the diffs overflow the budget", async () => {
    const deliverables = ["d1", "d2", "d3"].map((id, index) => ({
      id, title: `Module ${index + 1}`, prompt: `Write the notes of module ${index + 1}.`, scope: [`${id}/**`],
    }));
    markedDeliverables = deliverables.map((entry) => entry.id);
    const preview = await call("orch_plan_preview", {
      cwd, workflow: { kind: "two_stage_review", title: "Large modules", deliverables, coherence: true },
    });
    expect(preview.isError, JSON.stringify(preview.data)).toBe(false);
    const planId = preview.data.plan_id as string;
    expect(await launchWave(planId)).toEqual(["d1.author", "d2.author", "d3.author"]);
    expect(await launchWave(planId)).toEqual(["d1.spec_review", "d2.spec_review", "d3.spec_review"]);
    expect(await launchWave(planId)).toEqual(["d1.code_review", "d2.code_review", "d3.code_review"]);
    expect(await launchWave(planId)).toEqual(["coherence"]);
    expect(jobsOf(planId).find((job) => job.subtask_id === "coherence")).toMatchObject({ status: "completed" });

    const block = coherencePrompt?.match(UPSTREAM_BLOCK)?.[0];
    expect(block, "coherence prompt carries an upstream_artifacts block").toBeDefined();
    expect(Buffer.byteLength(block!, "utf8")).toBeLessThanOrEqual(MAX_UPSTREAM_ARTIFACT_BYTES);
    for (const { id } of deliverables) {
      expect(block, `${id} terminal verdict`).toContain(marker(id, "VERDICT"));
      expect(block, `${id} patch_report`).toContain(marker(id, "PATCH"));
      expect(block, `${id} diff`).toContain(marker(id, "DIFF"));
      expect(block).toContain(`## ${id}.author (diff)`);
    }
  }, 20_000);
  it("exposes ground-truth worktree counts on the pre-review wake even when patch_report disagrees, and never on the readonly reviewer", async () => {
    markedDeliverables = ["d1"];
    heldAuthors = ["d1", "d2"];
    reportedFiles = ["ghost/claimed.txt", "ghost/other.txt"];
    let wakePromise: ReturnType<typeof call> | undefined;
    const wakeAbort = new AbortController();
    // The default 6s worker deadline is too short for held workers on a slow runner; this test raises it for its own jobs only.
    await writeFile(join(root, "override.toml"), `[defaults]\nmax_timeout_sec = ${HELD_WORKER_DEADLINE_SEC}\ndefault_timeout_sec = ${HELD_WORKER_DEADLINE_SEC}\n`);
    try {
      const preview = await call("orch_plan_preview", {
        cwd, workflow: { kind: "two_stage_review", deliverables: [
          { id: "d1", title: "Module one", prompt: "Write the notes of module one.", scope: ["d1/**"] },
          { id: "d2", title: "Module two", prompt: "Write the notes of module two.", scope: ["d2/**"] },
        ], coherence: false },
      });
      expect(preview.isError, JSON.stringify(preview.data)).toBe(false);
      const planId = preview.data.plan_id as string;
      type WakeRow = { subtask_id: string; status: string; worktree?: Record<string, unknown> };
      const before = new Set(jobsOf(planId).map((job) => job.job_id));
      const launch = await call("orch_run", { plan_id: planId, launch: "ready", cwd });
      expect(launch.isError, JSON.stringify(launch.data)).toBe(false);
      const launched = jobsOf(planId).filter((job) => !before.has(job.job_id)).map((job) => job.subtask_id!).sort();
      expect(launched).toEqual(["d1.author", "d2.author"]);

      // Both authors are held running, so the wait below genuinely blocks until d1 alone is released.
      await Promise.all(["d1", "d2"].map((id) => waitFor(() => existsSync(readyFileOf(id)) || undefined, `held author ${id} to start`)));
      const statusOf = (id: string) => jobsOf(planId).find((job) => job.subtask_id === id)?.status;
      expect([statusOf("d1.author"), statusOf("d2.author")]).toEqual(["running", "running"]);
      const watchers = (runner as unknown as { watchers: Set<unknown> }).watchers;
      const baselineWatchers = watchers.size;
      const waitStartedAt = Date.now();
      wakePromise = call(
        "orch_status", { plan_id: planId, until: "any_terminal", wait_ms: HELD_WAKE_WAIT_MS },
        { signal: wakeAbort.signal, timeout: HELD_WAKE_SDK_TIMEOUT_MS },
      );
      // The wait is registered with the runner and nothing is terminal yet, so only the release below can wake it.
      wakePromise.catch(() => undefined);
      await waitFor(() => watchers.size > baselineWatchers || undefined, "orch_status to register its wait");
      expect(statusOf("d1.author")).toBe("running");
      await writeFile(releaseFileOf("d1"), "go");
      const wake = await wakePromise;
      expect(wake.isError, JSON.stringify(wake.data)).toBe(false);
      expect(wake.data.wake_reason).toBe("terminal");
      // The completion notification woke the hold well before the server-side wait deadline, not the deadline itself.
      expect(Date.now() - waitStartedAt).toBeLessThan(HELD_WAKE_WAIT_MS - 1_000);
      const authorRow = (wake.data.jobs as WakeRow[]).find((row) => row.subtask_id === "d1.author");
      expect(authorRow).toMatchObject({ status: "completed", mode: "write", isolation: "worktree" });
      expect((wake.data.jobs as WakeRow[]).find((row) => row.subtask_id === "d2.author")?.status).toBe("running");

      const author = jobsOf(planId).find((job) => job.subtask_id === "d1.author")!;
      expect(author).toMatchObject({ status: "completed", mode: "write", isolation: "worktree", worktree: { artifact_status: "complete" } });
      expect((author.result?.structured as { files_changed: string[] }).files_changed).toEqual(["ghost/claimed.txt", "ghost/other.txt"]);
      expect(author.worktree?.changed_files).toEqual(["d1/notes.txt"]);

      // Asserted directly on the wake-up reply, although patch_report.files_changed disagrees with the capture.
      expect(authorRow!.worktree).toMatchObject({ changed_files_count: 1, diff_shortstat: expect.stringMatching(/^1 file changed, \d+ insertions?\(\+\)$/) });
      expect(authorRow!.worktree).not.toHaveProperty("changed_files");
      expect(authorRow!.worktree).not.toHaveProperty("diff_stat");
      const statLast = author.worktree!.diff_stat!.trimEnd().split("\n").at(-1)!.trim();
      expect(authorRow!.worktree!.diff_shortstat).toBe(statLast);

      // Landing stays blocked right away: the captured author's review is still pending, however clean the wake-up summary looks.
      const early = await call("orch_integrate", { action: "check", plan_id: planId });
      expect(early).toMatchObject({ isError: true, data: { error: { code: "DEPENDENCY_PENDING" } } });
      expect(jobsOf(planId).some((job) => job.subtask_id?.endsWith(".spec_review"))).toBe(false);

      // d2 wrote nothing, yet its patch_report still claims a file: the empty capture is reported as a count of 0.
      await writeFile(releaseFileOf("d2"), "go");
      await waitFor(() => jobsOf(planId).every((job) => TERMINAL.has(job.status)) || undefined, `authors of ${planId}`);
      const snapshot = await call("orch_status", { plan_id: planId });
      const idleRow = (snapshot.data.jobs as WakeRow[]).find((row) => row.subtask_id === "d2.author")!;
      expect(idleRow.worktree).toMatchObject({ changed_files_count: 0 });
      expect(idleRow.worktree).not.toHaveProperty("diff_shortstat");

      expect(await launchWave(planId)).toEqual(["d1.spec_review", "d2.spec_review"]);
      const after = await call("orch_status", { plan_id: planId });
      const reviewerRows = (after.data.jobs as Array<{ subtask_id: string; mode: string; status: string; worktree?: Record<string, unknown> }>).filter((row) => row.subtask_id.endsWith(".spec_review"));
      expect(reviewerRows).toHaveLength(2);
      for (const row of reviewerRows) {
        expect(row.mode).toBe("readonly");
        expect(row.status).toBe("completed");
        expect(row.worktree ?? {}).not.toHaveProperty("changed_files_count");
        expect(row.worktree ?? {}).not.toHaveProperty("diff_shortstat");
      }
    } finally {
      // Release both held authors even when an assertion threw, so no mock author process stays hung.
      for (const id of ["d1", "d2"]) await writeFile(releaseFileOf(id), "go").catch(() => undefined);
      // Abort the SDK request so teardown never waits on its default timeout, then settle the pending wait before the MCP client and server are torn down; its own failure must not mask the real one.
      wakeAbort.abort();
      await Promise.allSettled(wakePromise ? [wakePromise] : []);
    }
  }, HELD_AUTHOR_TEST_TIMEOUT_MS);
});
