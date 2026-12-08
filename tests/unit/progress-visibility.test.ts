import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { clearRegisteredSecretValues, registerSecretValues } from "../../src/logging.js";
import { describeProgress, startProgressHeartbeat } from "../../src/mcp/tools.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import type { JobActivity, WaitForStatusResult } from "../../src/runtime/runner.js";
import type { JobRecord } from "../../src/types.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const NOW = Date.parse("2026-01-01T00:10:00.000Z");

const job = (overrides: Partial<JobRecord> = {}): JobRecord => ({
  job_id: "job-1", version: 1, status: "running", harness: "codex", driver: "codex", model: "gpt-x", cli_model: "m", effort: "medium",
  mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: ROOT, effective_cwd: ROOT, log_path: ROOT,
  warnings: [], created_at: "2026-01-01T00:08:00.000Z", started_at: "2026-01-01T00:08:18.000Z", ...overrides,
});
const bytes = (text: string) => Buffer.byteLength(text);

describe("describeProgress", () => {
  it("keeps the prefix, subtask id, and the output age of a quiet job", () => {
    const text = describeProgress([job({ subtask_id: "impl" })], {}, NOW);
    expect(text).toBe("0/1 done · codex/gpt-x running 1m42s [impl] (no output yet)");
    expect(describeProgress([job()], { "job-1": { output_bytes: 1, last_output_ms_ago: 4_000 } }, NOW))
      .toBe("0/1 done · codex/gpt-x running 1m42s (output 4s ago)");
  });

  it("shows a non-executing phase, counters, the last tool step and an active stall signal", () => {
    const stalled = job({ stall_signal: { pattern: "repeated_action_outcome", count: 4, action: "warn", detected_at: "x", summary: "s" } });
    const live = (patch: Partial<JobActivity>): Record<string, JobActivity> => ({ "job-1": { output_bytes: 1, ...patch } });
    expect(describeProgress([stalled], live({ phase: "preparing", turns: 2, tool_calls: 5,
      last_tool: { tool: "Read", target: "src/a.ts", status: "error" }, last_output_ms_ago: 1_000 }), NOW))
      .toContain("(preparing, 2t/5 calls, last Read src/a.ts [error], stall:repeated_action_outcome, output 1s ago)");
    expect(describeProgress([job()], live({ phase: "executing", tool_calls: 3, last_tool: { tool: "Bash", status: "started" } }), NOW))
      .toContain("(3 calls, last Bash [started], no output yet)");
    expect(describeProgress([job()], live({ turns: 1, last_tool: { tool: "Edit", target: "b.ts", status: "ok" } }), NOW))
      .toContain("(1 turns, last Edit b.ts, no output yet)");
  });

  it("uses neutral finalizing text when no job is active", () => {
    const done = job({ status: "completed" });
    expect(describeProgress([done, job({ job_id: "job-2", status: "failed" })], {}, NOW)).toBe("2/2 done · finalizing response");
  });

  it("caps each segment at 180 bytes and the whole line at 512 bytes, even with multibyte text", () => {
    const wide = "界".repeat(400);
    const jobs = Array.from({ length: 5 }, (_unused, index) => job({ job_id: `j${index}`, subtask_id: wide, model: `m${index}` }));
    const activity = Object.fromEntries(jobs.map(({ job_id }) => [job_id, { output_bytes: 1, last_tool: { tool: "Read", target: wide, status: "ok" as const } }]));
    const segments = describeProgress(jobs.slice(0, 1), activity, NOW).split(" · ");
    expect(bytes(segments[1])).toBeLessThanOrEqual(180);
    expect(segments[1]).toContain("codex/m0 running");
    const line = describeProgress(jobs, activity, NOW);
    expect(bytes(line)).toBeLessThanOrEqual(512);
    expect(line.startsWith("0/5 done · codex/m0 running")).toBe(true);
    expect(line).not.toContain("�");
  });

  it("collapses control characters and redacts a secret before clipping can split it", () => {
    const secret = `sk-${"A".repeat(400)}`;
    const noisy = job({ subtask_id: "a\u0000b\r\n\tc\u001b[31m" });
    const text = describeProgress([noisy], { "job-1": { output_bytes: 1, last_tool: { tool: "Bash", target: `curl ${secret}`, status: "ok" } } }, NOW);
    expect(text).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(text).toContain("[a b c [31m]");
    expect(text).not.toContain("sk-");
    expect(text).toContain("[REDACTED]");
    // A secret that starts inside the clip window must not leave a readable prefix behind.
    const late = describeProgress([job({ subtask_id: "x".repeat(120) })], { "job-1": { output_bytes: 1, last_tool: { tool: "Bash", target: `a ${secret}`, status: "ok" } } }, NOW);
    expect(late).not.toMatch(/sk-/);
  });

  it("redacts a registered secret with repeated spaces before whitespace is collapsed", () => {
    const secret = "my  spaced   secret-token";
    registerSecretValues([secret]);
    try {
      const text = describeProgress([job({ subtask_id: `id ${secret}` })],
        { "job-1": { output_bytes: 1, last_tool: { tool: "Bash", target: `echo ${secret}`, status: "ok" } } }, NOW);
      expect(text).not.toContain("spaced");
      expect(text).not.toContain("secret-token");
      expect(text).toContain("[REDACTED]");
    } finally {
      clearRegisteredSecretValues();
    }
  });

  it("removes C1 controls such as U+009B from the subtask id, tool name and target", () => {
    const text = describeProgress([job({ subtask_id: "a\u009b[31mb\u0085c" })],
      { "job-1": { output_bytes: 1, last_tool: { tool: "Ba\u009bsh", target: "x\u009b \u0007  y", status: "ok" } } }, NOW);
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(text).toContain("[a [31mb c]");
    expect(text).toContain("last Ba sh x y");
  });

  it("keeps the tool status, stall signal and output age when a long target competes for the 180-byte segment", () => {
    const stalled = job({ stall_signal: { pattern: "repeated_action_outcome", count: 4, action: "warn", detected_at: "x", summary: "s" }, subtask_id: "impl" });
    const text = describeProgress([stalled], {
      "job-1": { output_bytes: 1, phase: "preparing", turns: 2, tool_calls: 5, last_output_ms_ago: 3_000,
        last_tool: { tool: "Read", target: `src/${"d".repeat(116)}`, status: "error" } },
    }, NOW);
    const segment = text.split(" · ")[1];
    expect(bytes(segment)).toBeLessThanOrEqual(180);
    expect(segment).toContain("[impl]");
    expect(segment).toContain("[error]");
    expect(segment).toContain("stall:repeated_action_outcome");
    expect(segment).toContain("output 3s ago");
    expect(segment).toContain("last Read src/");
  });

  it("omits the target instead of cutting off high-signal fields when no budget is left", () => {
    // The model name is 5 bytes shorter than the old 60-byte fixture to offset the 5-byte-longer stall pattern name.
    const stalled = job({ model: "m".repeat(55), stall_signal: { pattern: "repeated_action_outcome", count: 4, action: "warn", detected_at: "x", summary: "s" } });
    const segment = describeProgress([stalled], {
      "job-1": { output_bytes: 1, phase: "preparing", turns: 12, tool_calls: 34, last_output_ms_ago: 3_000,
        last_tool: { tool: "NotebookEdit", target: "t".repeat(100), status: "started" } },
    }, NOW).split(" · ")[1];
    expect(bytes(segment)).toBeLessThanOrEqual(180);
    expect(segment).toContain("last NotebookEdit [started]");
    expect(segment).not.toContain("ttt");
    expect(segment).toContain("stall:repeated_action_outcome");
    expect(segment.endsWith("output 3s ago)")).toBe(true);
  });

  it("caps an oversized subtask id cleanly and keeps its closing bracket and the details", () => {
    const segment = describeProgress([job({ subtask_id: "s".repeat(100) })], {
      "job-1": { output_bytes: 1, last_output_ms_ago: 2_000, last_tool: { tool: "Bash", target: "ls", status: "error" } },
    }, NOW).split(" · ")[1];
    expect(bytes(segment)).toBeLessThanOrEqual(180);
    expect(segment).toMatch(/ \[s{1,32}\] \(/);
    expect(segment).not.toContain("s".repeat(33));
    expect(segment).toContain("last Bash ls [error], output 2s ago)");
    const multibyte = describeProgress([job({ subtask_id: "界".repeat(100) })], {
      "job-1": { output_bytes: 1, last_output_ms_ago: 2_000, last_tool: { tool: "Bash", target: "界".repeat(100), status: "error" } },
    }, NOW).split(" · ")[1];
    expect(bytes(multibyte)).toBeLessThanOrEqual(180);
    expect(multibyte).toMatch(/ \[界+\] \(/);
    expect(multibyte).toContain("[error]");
    expect(multibyte).toContain("output 2s ago)");
    expect(multibyte).not.toContain("�");
  });

  it("holds the 180-byte per-job and 512-byte total caps with three multibyte running jobs", () => {
    const wide = "界".repeat(200);
    const jobs = Array.from({ length: 4 }, (_unused, index) => job({ job_id: `j${index}`, subtask_id: wide, model: `m${index}`,
      stall_signal: { pattern: "repeated_action_outcome", count: 4, action: "warn", detected_at: "x", summary: "s" } }));
    const activity = Object.fromEntries(jobs.map(({ job_id }) => [job_id, { output_bytes: 1, last_output_ms_ago: 9_000,
      last_tool: { tool: "Read", target: wide, status: "error" as const } }]));
    const line = describeProgress(jobs, activity, NOW);
    expect(bytes(line)).toBeLessThanOrEqual(512);
    for (const segment of line.split(" · ").filter((part) => part.includes(" running "))) expect(bytes(segment)).toBeLessThanOrEqual(180);
    expect(line).not.toContain("�");
  });

  it("redacts a registered multi-space secret in the model and harness before whitespace is collapsed", () => {
    const modelSecret = "model  spaced   secret";
    const harnessSecret = "harness  spaced   secret";
    registerSecretValues([modelSecret, harnessSecret]);
    try {
      const text = describeProgress([job({ model: `prefix-${modelSecret}`, harness: harnessSecret })],
        { "job-1": { output_bytes: 1, last_output_ms_ago: 4_000 } }, NOW);
      for (const leaked of [modelSecret, "model spaced secret", harnessSecret, "harness spaced secret", "spaced", "secret"]) {
        expect(text).not.toContain(leaked);
      }
      expect(text).toContain("prefix-[REDACTED]");
      expect(text).toContain("[REDACTED]/prefix-[REDACTED] running 1m42s (output 4s ago)");
    } finally {
      clearRegisteredSecretValues();
    }
  });

  it("clips an oversized model and tool name to keep [error], the stall signal and the output age inside 180 bytes", () => {
    const stalled = job({ model: "gpt-very-long-model-name-".repeat(3), subtask_id: "impl",
      stall_signal: { pattern: "repeated_action_outcome", count: 4, action: "warn", detected_at: "x", summary: "s" } });
    const segment = describeProgress([stalled], {
      "job-1": { output_bytes: 1, phase: "preparing", turns: 12, tool_calls: 34, last_output_ms_ago: 7_000,
        last_tool: { tool: "VeryLongToolName".repeat(3), target: "t".repeat(120), status: "error" } },
    }, NOW).split(" · ")[1];
    expect(bytes(segment)).toBeLessThanOrEqual(180);
    expect(segment).toContain("[error]");
    expect(segment).toContain("stall:repeated_action_outcome");
    expect(segment).toContain("output 7s ago)");
    expect(segment).toContain("preparing, 12t/34 calls, last VeryLong");
    expect(segment).not.toContain("VeryLongToolName");
    expect(segment).toMatch(/^codex\/gpt-very-long-model-name-/);
    expect(segment).toContain(" running 1m42s");
    expect(segment).not.toContain("ttt");
    // A normal label is untouched even when the details are rich.
    const normal = describeProgress([job({ stall_signal: stalled.stall_signal })],
      { "job-1": { output_bytes: 1, last_output_ms_ago: 7_000, last_tool: { tool: "Read", target: "a.ts", status: "error" } } }, NOW).split(" · ")[1];
    expect(normal).toBe("codex/gpt-x running 1m42s (last Read a.ts [error], stall:repeated_action_outcome, output 7s ago)");
  });

  it("keeps every required field of the third job plus the overflow and queued suffixes inside 512 bytes", () => {
    const long = "model-".repeat(12);
    const jobs = [
      ...Array.from({ length: 5 }, (_unused, index) => job({ job_id: `r${index}`, model: `${long}${index}`, subtask_id: "s".repeat(40),
        stall_signal: { pattern: "repeated_action_outcome", count: 4, action: "warn", detected_at: "x", summary: "s" } })),
      job({ job_id: "q1", status: "queued" }), job({ job_id: "q2", status: "queued" }),
    ];
    const activity = Object.fromEntries(jobs.slice(0, 5).map(({ job_id }) => [job_id, { output_bytes: 1, phase: "preparing" as const, turns: 12,
      tool_calls: 34, last_output_ms_ago: 9_000, last_tool: { tool: "NotebookEdit", target: "t".repeat(120), status: "error" as const } }]));
    const line = describeProgress(jobs, activity, NOW);
    expect(bytes(line)).toBeLessThanOrEqual(512);
    const parts = line.split(" · ");
    expect(parts[0]).toBe("0/7 done");
    expect(parts.slice(1, 4)).toHaveLength(3);
    for (const segment of parts.slice(1, 4)) {
      expect(segment).toMatch(/^codex\/model-/);
      expect(segment).toContain("[error]");
      expect(segment).toContain("stall:repeated_action_outcome");
      expect(segment).toMatch(/output 9s ago\)$/);
      expect(bytes(segment)).toBeLessThanOrEqual(180);
    }
    expect(parts.slice(4)).toEqual(["+2 more running", "2 queued"]);
    expect(line).toContain("+2 more running");
    expect(line.endsWith("2 queued")).toBe(true);
  });
});

describe("masked auth headers inside a last_tool target", () => {
  const SECRETS = ["supersecret123", "bearer-synthetic-987654"];
  const stall = { pattern: "repeated_error" as const, count: 3, action: "warn" as const, detected_at: "x", summary: "s" };
  const targets: Array<{ tool: string; target: string }> = [
    { tool: "Bash", target: "curl -H X-API-Key: supersecret123" },
    { tool: "Bash", target: "curl -H Authorization: Bearer bearer-synthetic-987654" },
    { tool: "Bash", target: "curl -H X-API-Key:" },
    { tool: "Authorization", target: ": supersecret123" },
    { tool: "X-API-Key", target: ": bearer-synthetic-987654" },
  ];
  const fixture = ({ tool, target }: { tool: string; target: string }) => {
    const jobs = [
      ...Array.from({ length: 4 }, (_unused, index) => job({ job_id: `r${index}`, model: `m${index}`, stall_signal: stall })),
      job({ job_id: "q1", status: "queued" }),
    ];
    const activity: Record<string, JobActivity> = Object.fromEntries(jobs.slice(0, 4).map(({ job_id }) => [job_id,
      { output_bytes: 1, turns: 2, tool_calls: 5, last_output_ms_ago: 9_000, last_tool: { tool, target, status: "error" as const } }]));
    return { jobs, activity };
  };
  const expectIntact = (line: string) => {
    for (const secret of SECRETS) expect(line).not.toContain(secret);
    const parts = line.split(" · ");
    expect(parts[0]).toBe("0/5 done");
    expect(parts.slice(1, 4)).toHaveLength(3);
    for (const segment of parts.slice(1, 4)) {
      expect(segment).toContain("[error]");
      expect(segment).toContain("stall:repeated_error");
      expect(segment).toMatch(/output 9s ago\)$/);
    }
    expect(parts.slice(4)).toEqual(["+1 more running", "1 queued"]);
  };

  it.each(targets)("describeProgress keeps every later field after $tool / $target", (entry) => {
    const { jobs, activity } = fixture(entry);
    const line = describeProgress(jobs, activity, NOW);
    expect(bytes(line)).toBeLessThanOrEqual(512);
    expectIntact(line);
    expect(line).toContain("[REDACTED]");
  });

  describe("serialized orch_status progress_summary", () => {
    const runner = {
      savePlan: vi.fn(), getPlan: vi.fn(), getRuntimeDegradations: vi.fn(() => []), clearRuntimeDegradations: vi.fn(),
      run: vi.fn(), getJob: vi.fn(), listJobs: vi.fn(() => [] as JobRecord[]), waitForStatus: vi.fn(async () => [] as JobRecord[]),
      waitForStatusDetailed: vi.fn(), getJobActivity: vi.fn(() => ({}) as Record<string, JobActivity>),
      readLogs: vi.fn(), cancelJob: vi.fn(), shutdown: vi.fn(),
    };
    let client: Client;
    let server: ReturnType<typeof createOrchestratorMcpServer>;

    beforeEach(async () => {
      vi.clearAllMocks();
      const configManager = new ConfigManager({
        defaultPath: join(ROOT, "defaults", "catalog.toml"), userPath: join(ROOT, "defaults", "test-overrides.toml"),
      });
      vi.spyOn(configManager, "reloadIfChanged").mockReturnValue({ ...configManager.load(), harnesses: {} });
      server = createOrchestratorMcpServer({
        configManager, adapterRegistry: new AdapterRegistry(), runner: runner as never, initialHoldCapMs: 1_000, maxHoldCapMs: 1_000, settleMs: 0,
      });
      client = new Client({ name: "masked-header-test", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
    });

    afterEach(async () => {
      await client.close();
      await server.close();
    });

    it.each(targets)("keeps every later field after $tool / $target", async (entry) => {
      const { jobs, activity } = fixture(entry);
      runner.listJobs.mockReturnValue(jobs);
      runner.getJob.mockImplementation((jobId: string) => jobs.find((entry) => entry.job_id === jobId));
      runner.getJobActivity.mockReturnValue(activity);
      const reply = await client.callTool({ name: "orch_status", arguments: { until: "any_change" } });
      const text = (reply.content as Array<{ text: string }>)[0].text;
      const data = JSON.parse(text) as { progress_summary?: string };
      expect(data.progress_summary).toBeDefined();
      expectIntact(data.progress_summary!);
      expect(data.progress_summary).toContain("[REDACTED]");
      for (const secret of SECRETS) expect(data.progress_summary).not.toContain(secret);
    });
  });
});

describe("startProgressHeartbeat initial frame", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const sender = () => vi.fn(async (_notification: unknown) => undefined);

  it("sends one early frame before a long first interval, then keeps the periodic ticks", async () => {
    const sendNotification = sender();
    const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", 15_000, () => "live");
    await vi.advanceTimersByTimeAsync(999);
    expect(sendNotification).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(sendNotification).toHaveBeenCalledTimes(2);
    await heartbeat.stop();
  });

  it("emits nothing when stop() runs before the initial delay (immediate terminal wake)", async () => {
    const sendNotification = sender();
    const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", 15_000, () => "live");
    await vi.advanceTimersByTimeAsync(500);
    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("does not duplicate a frame that a state change already sent", async () => {
    const sendNotification = sender();
    const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", 15_000, () => "live");
    heartbeat.send();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    await heartbeat.stop();
  });

  it("schedules no early frame when the interval is 1s or shorter", async () => {
    for (const intervalMs of [500, 1_000]) {
      const sendNotification = sender();
      const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", intervalMs, () => "x");
      await vi.advanceTimersByTimeAsync(intervalMs - 1);
      expect(sendNotification, `before ${intervalMs}ms`).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(sendNotification, `at ${intervalMs}ms`).toHaveBeenCalledTimes(1);
      await heartbeat.stop();
    }
  });

  it("fires the fixed 1s frame ahead of the first 15s tick, with strictly increasing progress", async () => {
    const sendNotification = sender();
    const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", 15_000, () => "x");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(14_000);
    const progress = sendNotification.mock.calls.map(([frame]) => (frame as { params: { progress: number } }).params.progress);
    expect(progress).toHaveLength(2);
    expect(progress[1]).toBeGreaterThan(progress[0]);
    await heartbeat.stop();
  });

  it("suppresses the 1s frame when a send already happened before it", async () => {
    const sendNotification = sender();
    const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", 15_000, () => "x");
    await vi.advanceTimersByTimeAsync(400);
    heartbeat.send();
    await vi.advanceTimersByTimeAsync(600);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    await heartbeat.stop();
  });

  it("emits zero frames when stop() runs before the 1s mark", async () => {
    const sendNotification = sender();
    const heartbeat = startProgressHeartbeat({ sendNotification } as never, "tok", 15_000, () => "x");
    await vi.advanceTimersByTimeAsync(999);
    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("has no initial-delay parameter (four required parameters, flush grace is the only default)", () => {
    expect(startProgressHeartbeat.length).toBe(4);
  });
});

describe("orch_status live activity", () => {
  const act = (patch: Partial<JobActivity> = {}): JobActivity => ({
    output_bytes: 10, last_output_ms_ago: 2_000, phase: "stopping", turns: 3, tool_calls: 7,
    last_tool: { tool: "Read", target: "src/a.ts", status: "ok" }, ...patch,
  });
  const runner = {
    savePlan: vi.fn(), getPlan: vi.fn(), getRuntimeDegradations: vi.fn(() => []), clearRuntimeDegradations: vi.fn(),
    run: vi.fn(), getJob: vi.fn(), listJobs: vi.fn(() => [] as JobRecord[]), waitForStatus: vi.fn(async () => [] as JobRecord[]),
    waitForStatusDetailed: vi.fn(), getJobActivity: vi.fn(() => ({}) as Record<string, JobActivity>),
    readLogs: vi.fn(), cancelJob: vi.fn(), shutdown: vi.fn(),
  };
  let client: Client;
  let configManager: ConfigManager;
  let server: ReturnType<typeof createOrchestratorMcpServer>;

  const running = job({ job_id: "run-1", subtask_id: "a" });
  const done = job({ job_id: "done-1", status: "completed", result: { summary: "ok", duration_ms: 5, truncated: false } as JobRecord["result"] });
  const activity = { "run-1": act(), "done-1": act() };

  const waitResult = (patch: Partial<WaitForStatusResult> = {}): WaitForStatusResult => ({
    jobs: [done, running], cursor: "boot:3", changedJobIds: ["done-1"], wakeReason: "terminal", heldMs: 5, activity,
    jobSeqs: { "done-1": { changeSeq: 3, terminalSeq: 3 }, "run-1": { changeSeq: 1 } }, ...patch,
  } as WaitForStatusResult);

  type Row = { job_id: string; last_output_ms_ago?: number; activity?: Record<string, unknown> };
  type Reply = { jobs: Row[]; progress_summary?: string; omitted_jobs?: number; pending_count?: number; cursor?: string; next?: unknown };

  function setBudget(maxBytes?: number) {
    const snapshot = configManager.getSnapshot();
    vi.mocked(configManager.reloadIfChanged).mockReturnValue({
      ...snapshot, defaults: { ...snapshot.defaults, ...(maxBytes === undefined ? {} : { max_mcp_output_bytes: maxBytes }) }, harnesses: {},
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    const jobs = [done, running];
    runner.listJobs.mockReturnValue(jobs);
    runner.getJob.mockImplementation((jobId: string) => jobs.find((entry) => entry.job_id === jobId));
    runner.getJobActivity.mockReturnValue(activity);
    runner.waitForStatusDetailed.mockResolvedValue(waitResult());
    configManager = new ConfigManager({
      defaultPath: join(ROOT, "defaults", "catalog.toml"), userPath: join(ROOT, "defaults", "test-overrides.toml"),
    });
    vi.spyOn(configManager, "reloadIfChanged").mockReturnValue({ ...configManager.load(), harnesses: {} });
    server = createOrchestratorMcpServer({
      configManager, adapterRegistry: new AdapterRegistry(), runner: runner as never, initialHoldCapMs: 1_000, maxHoldCapMs: 1_000, settleMs: 0,
    });
    client = new Client({ name: "progress-visibility-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  async function status(args: Record<string, unknown>) {
    const reply = await client.callTool({ name: "orch_status", arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { data: JSON.parse(text) as Reply, text, isError: reply.isError === true };
  }
  const rowOf = (reply: Reply, id: string) => reply.jobs.find((row) => row.job_id === id)!;

  function expectLive(reply: Reply) {
    expect(rowOf(reply, "run-1")).toMatchObject({
      last_output_ms_ago: 2_000,
      activity: { phase: "stopping", turns: 3, tool_calls: 7, last_tool: { tool: "Read", target: "src/a.ts", status: "ok" }, last_output_ms_ago: 2_000 },
    });
    expect(rowOf(reply, "done-1")).not.toHaveProperty("activity");
    expect(reply.progress_summary).toContain("codex/gpt-x running");
    expect(reply.progress_summary).toContain("[a]");
  }

  it("instant any_change snapshot shows live activity and a progress_summary", async () => {
    expectLive((await status({ until: "any_change" })).data);
  });

  it("held wait reply shows live activity and a progress_summary", async () => {
    expectLive((await status({ until: "any_terminal", wait_ms: 100 })).data);
  });

  it("cancelled-wait snapshot shows live activity and a progress_summary", async () => {
    let first = true;
    runner.waitForStatusDetailed.mockImplementation((options: { signal: AbortSignal }) => {
      if (!first) return Promise.resolve(waitResult());
      first = false;
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const args = { until: "any_terminal", wait_ms: 1_000 };
    const superseded = status(args);
    await vi.waitFor(() => expect(runner.waitForStatusDetailed).toHaveBeenCalledTimes(1));
    await status(args);
    const reply = (await superseded).data as Reply & { cancelled_wait?: boolean };
    expect(reply.cancelled_wait).toBe(true);
    expectLive(reply);
  });

  it("unchanged-cursor runningStub keeps flat last_output_ms_ago and carries activity", async () => {
    runner.waitForStatusDetailed.mockResolvedValue(waitResult({ changedJobIds: ["done-1"] }));
    const reply = (await status({ until: "any_terminal", wait_ms: 100, cursor: "boot:1" })).data;
    const stub = rowOf(reply, "run-1");
    expect(stub).not.toHaveProperty("effort");
    expect(stub).toMatchObject({ last_output_ms_ago: 2_000, activity: { phase: "stopping", tool_calls: 7 } });
    expect(rowOf(reply, "done-1")).not.toHaveProperty("activity");
  });

  it("omits activity for a job the runner knows nothing live about", async () => {
    runner.getJobActivity.mockReturnValue({});
    const reply = (await status({ until: "any_change" })).data;
    expect(rowOf(reply, "run-1")).not.toHaveProperty("activity");
    expect(reply.progress_summary).toContain("no output yet");
  });

  it("omits progress_summary when nothing is pending", async () => {
    runner.waitForStatusDetailed.mockResolvedValue(waitResult({ jobs: [done], wakeReason: "all_terminal" }));
    runner.listJobs.mockReturnValue([done]);
    for (const args of [{ until: "any_terminal", wait_ms: 100 }, { until: "any_change" }]) {
      const reply = (await status(args)).data;
      expect(reply, JSON.stringify(args)).not.toHaveProperty("progress_summary");
    }
  });

  it("drops progress_summary before it displaces a job row, and tight rows keep only phase + last_output_ms_ago", async () => {
    const full = (await status({ until: "any_terminal", wait_ms: 100 })).data;
    const fullBytes = Buffer.byteLength(JSON.stringify(full));
    const summaryCost = Buffer.byteLength(JSON.stringify({ progress_summary: full.progress_summary })) + 1;
    // Exactly enough for every row but not for the summary on top.
    const without = { ...full } as Partial<Reply>;
    delete without.progress_summary;
    setBudget(Buffer.byteLength(JSON.stringify(without)) + Math.floor(summaryCost / 2));
    const squeezed = await status({ until: "any_terminal", wait_ms: 100 });
    expect(squeezed.data).not.toHaveProperty("progress_summary");
    expect(squeezed.data.jobs).toHaveLength(2);
    expect(squeezed.data).not.toHaveProperty("omitted_jobs");
    expect(squeezed.data.cursor).toBe(full.cursor);
    expect(squeezed.data.next).toEqual(full.next);
    expect(fullBytes).toBeGreaterThan(Buffer.byteLength(squeezed.text));

    // Roomy: the summary is back. Tight: rows shrink to identifiers + phase + last_output_ms_ago.
    setBudget(fullBytes + 10);
    expect((await status({ until: "any_terminal", wait_ms: 100 })).data.progress_summary).toBeDefined();
    const bloated = job({ job_id: "run-1", subtask_id: "a", label: "L".repeat(3_000) });
    runner.waitForStatusDetailed.mockResolvedValue(waitResult({ jobs: [bloated], changedJobIds: ["run-1"] }));
    // Scan down from a roomy budget to the first one where the single bloated row only fits in its tight form.
    let tight: Reply | undefined;
    for (let budgetBytes = 6_000; budgetBytes >= 1_200 && !tight; budgetBytes -= 25) {
      setBudget(budgetBytes);
      const candidate = (await status({ until: "any_terminal", wait_ms: 100 })).data;
      const candidateRow = candidate.jobs.find((entry) => entry.job_id === "run-1");
      if (candidateRow && !("label" in candidateRow) && candidate.jobs.length === 1) tight = candidate;
    }
    expect(tight).toBeDefined();
    const row = rowOf(tight!, "run-1");
    expect(row.activity).toEqual({ phase: "stopping" });
    expect(row.last_output_ms_ago).toBe(2_000);
    expect(row).not.toHaveProperty("turns");
    expect(tight).not.toHaveProperty("omitted_jobs");
  });
});
