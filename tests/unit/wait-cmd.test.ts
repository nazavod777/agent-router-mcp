import { watch, type FSWatcher } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWaitCommand, waitForJobsOnDisk, WAIT_EXIT_CODES, type WaitCliOptions } from "../../src/cli/wait-cmd.js";
import type { JobStatus } from "../../src/types.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    watch: vi.fn((path: string, listener: (event: string, filename: string | null) => void) => {
      const watcher = actual.watch(path, listener);
      vi.spyOn(watcher, "close");
      return watcher;
    }),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile), stat: vi.fn(actual.stat) };
});

describe("agrmcp wait", () => {
  let stateDir: string;
  let controller: AbortController;
  let activeWait: ReturnType<typeof waitForJobsOnDisk> | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    stateDir = await mkdtemp(join(tmpdir(), "orch-wait-"));
    controller = new AbortController();
    activeWait = undefined;
  });

  afterEach(async () => {
    try {
      controller.abort();
      await activeWait;
      for (const watcher of openedWatchers()) expect(watcher.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  function jobDir(id: string): string {
    return join(stateDir, "runs", id);
  }

  async function persist(id: string, status: JobStatus): Promise<void> {
    const dir = jobDir(id);
    await mkdir(dir, { recursive: true });
    const temporary = join(dir, "meta.json.tmp");
    await writeFile(temporary, JSON.stringify({
      job_id: id,
      status,
      harness: "mock-harness",
      model: "mock-model",
      subtask_id: "check",
      plan_id: "plan",
      result: status === "completed" ? { exit_code: 0 } : undefined,
      error: status === "failed" ? { code: "NON_ZERO_EXIT" } : undefined,
    }));
    await rename(temporary, join(dir, "meta.json"));
  }

  function startWait(jobIds: string[], options: Partial<WaitCliOptions> = {}) {
    activeWait = waitForJobsOnDisk({ jobIds, stateDir, signal: controller.signal, timeoutSec: 2, ...options });
    return activeWait;
  }

  function openedWatchers(path?: string): FSWatcher[] {
    const { calls, results } = vi.mocked(watch).mock;
    return results.flatMap((result, index) => result.type === "return" && (path === undefined || calls[index]?.[0] === path)
      ? [result.value] : []);
  }

  async function waitForWatcher(path: string): Promise<void> {
    await vi.waitFor(() => expect(openedWatchers(path)).not.toHaveLength(0), { interval: 5 });
  }

  async function waitForRead(id: string, status: JobStatus | "pending", times = 1): Promise<void> {
    const path = join(jobDir(id), "meta.json");
    await vi.waitFor(async () => {
      const { calls, results } = vi.mocked(readFile).mock;
      let matches = 0;
      for (const [index, [filename]] of calls.entries()) {
        const observation = results[index];
        if (filename !== path || observation?.type !== "return") continue;
        const text = await observation.value.catch(() => undefined);
        const observed = text ? JSON.parse(text.toString()).status : "pending";
        if (observed === status && ++matches === times) return;
      }
      throw new Error(`Did not observe ${id} in ${status} state.`);
    }, { interval: 5 });
  }

  it("returns a terminal disk snapshot without opening watchers or settling", async () => {
    await persist("done", "completed");
    const result = await startWait(["done", "missing"]);

    expect(result).toMatchObject({
      wake_reason: "terminal",
      until: "any",
      pending_count: 1,
      jobs: [
        { job_id: "done", status: "completed", harness: "mock-harness", model: "mock-model", subtask_id: "check", plan_id: "plan", exit_code: 0 },
        { job_id: "missing", status: "pending" },
      ],
    });
    expect(result.held_ms).toBeLessThan(500);
    expect(watch).not.toHaveBeenCalled();
  });

  it("skips the settle window when all jobs are already terminal", async () => {
    await Promise.all([persist("done", "completed"), persist("failed", "failed")]);
    const result = await startWait(["done", "failed", "done"], { settleMs: 10_000 });

    expect(result).toMatchObject({
      wake_reason: "all_terminal",
      pending_count: 0,
      jobs: [{ job_id: "done", status: "completed" }, { job_id: "failed", status: "failed", error_code: "NON_ZERO_EXIT" }],
    });
    expect(result.held_ms).toBeLessThan(500);
    expect(watch).not.toHaveBeenCalled();
  });

  it.each(["existing job directory", "late-created job directory"])("wakes within 500 ms via fs.watch for an %s", async (scenario) => {
    const existing = scenario === "existing job directory";
    if (existing) await persist("job", "running");
    const result = startWait(["job"], { settleMs: 0, timeoutSec: 6 });
    await waitForWatcher(existing ? jobDir("job") : stateDir);
    await waitForRead("job", existing ? "running" : "pending", 2);

    const start = performance.now();
    await persist("job", "completed");
    expect(await result).toMatchObject({ wake_reason: "all_terminal", jobs: [{ job_id: "job", status: "completed" }] });
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("coalesces close completions in any mode while another job remains pending", async () => {
    await Promise.all([persist("first", "running"), persist("second", "running"), persist("third", "queued")]);
    const result = startWait(["first", "second", "third"], { settleMs: 400 });
    await waitForWatcher(jobDir("first"));

    await persist("first", "completed");
    await waitForRead("first", "completed");
    await persist("second", "failed");
    expect(await result).toMatchObject({
      wake_reason: "terminal",
      pending_count: 1,
      jobs: [{ status: "completed" }, { status: "failed" }, { status: "queued" }],
    });
  });

  it("keeps waiting after the first completion in all mode", async () => {
    await Promise.all([persist("first", "running"), persist("second", "running")]);
    const result = startWait(["first", "second"], { until: "all", settleMs: 0 });
    await waitForWatcher(jobDir("first"));

    await persist("first", "completed");
    await waitForRead("first", "completed");
    await persist("second", "cancelled");
    expect(await result).toMatchObject({
      wake_reason: "all_terminal",
      until: "all",
      pending_count: 0,
      jobs: [{ status: "completed" }, { status: "cancelled" }],
    });
  });

  it("ignores log writes inside a watched job directory and still wakes on meta.json", async () => {
    await persist("job", "running");
    const result = startWait(["job"], { settleMs: 0, timeoutSec: 6 });
    await waitForWatcher(jobDir("job"));
    await waitForRead("job", "running", 2);
    const metaReads = () => vi.mocked(readFile).mock.calls.filter(([file]) => file === join(jobDir("job"), "meta.json")).length;
    const before = metaReads();

    for (let write = 0; write < 10; write++) {
      await appendFile(join(jobDir("job"), "stdout.log"), "noisy worker output\n");
      await delay(20);
    }
    expect(metaReads()).toBe(before);

    await persist("job", "completed");
    expect(await result).toMatchObject({ wake_reason: "all_terminal", jobs: [{ job_id: "job", status: "completed" }] });
  });

  it("does not re-read an unchanged meta.json when a watcher event replays (macOS FSEvents)", async () => {
    await persist("job", "running");
    const result = startWait(["job"], { settleMs: 0, timeoutSec: 6 });
    await waitForWatcher(jobDir("job"));
    await waitForRead("job", "running", 2);
    const metaReads = () => vi.mocked(readFile).mock.calls.filter(([file]) => file === join(jobDir("job"), "meta.json")).length;
    const before = metaReads();

    // A leftover `meta.json.<id>.tmp` name passes the event filter, like a replayed event for meta.json itself.
    await writeFile(join(jobDir("job"), "meta.json.replayed.tmp"), "");
    await delay(150);
    expect(metaReads()).toBe(before);

    await persist("job", "completed");
    expect(await result).toMatchObject({ wake_reason: "all_terminal", jobs: [{ job_id: "job", status: "completed" }] });
  });

  it("keeps a terminal snapshot when a later read of its meta.json fails", async () => {
    await Promise.all([persist("done", "completed"), persist("late", "running")]);
    const result = startWait(["done", "late"], { until: "all", settleMs: 0, timeoutSec: 6 });
    await waitForWatcher(jobDir("done"));
    await waitForRead("late", "running", 2);

    await rm(join(jobDir("done"), "meta.json"));
    await waitForRead("done", "pending");
    await persist("late", "failed");
    expect(await result).toMatchObject({
      wake_reason: "all_terminal", pending_count: 0, jobs: [{ job_id: "done", status: "completed" }, { job_id: "late", status: "failed" }],
    });
  });

  it("returns a timeout and closes every watcher", async () => {
    await persist("job", "running");
    const result = startWait(["job"], { timeoutSec: 1 });
    await waitForWatcher(jobDir("job"));

    expect(await result).toMatchObject({ wake_reason: "timeout", pending_count: 1, jobs: [{ status: "running" }] });
    expect(openedWatchers(jobDir("job"))[0].close).toHaveBeenCalledTimes(1);
  });

  it("responds to abort and closes every watcher", async () => {
    await persist("job", "running");
    const result = startWait(["job", "missing"]);
    await waitForWatcher(jobDir("job"));
    await waitForWatcher(join(stateDir, "runs"));

    controller.abort();
    expect(await result).toMatchObject({ wake_reason: "cancelled", pending_count: 2 });
    expect(openedWatchers()).toHaveLength(2);
    for (const watcher of openedWatchers()) expect(watcher.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    { args: [], error: "Specify at least one job ID." },
    { args: ["--job="], error: "Invalid job ID" },
    { args: ["--job", "../outside"], error: "Invalid job ID" },
    { args: ["--job", "path/to/job"], error: "Invalid job ID" },
    { args: ["job", "--timeout", "2.5"], error: "--timeout must be an integer" },
    { args: ["job", "--timeout", "0"], error: "--timeout must be an integer" },
    { args: ["job", "--timeout", "7201"], error: "--timeout must be an integer between 1 and 7200." },
    { args: ["job", "--until", "first"], error: "--until must be any, all or quorum." },
  ])("rejects invalid arguments $args before opening watchers", async ({ args, error }) => {
    await expect(runWaitCommand(args)).rejects.toThrow(error);
    expect(watch).not.toHaveBeenCalled();
  });

  it("accepts the 7200-second timeout without waiting for already finished jobs", async () => {
    await persist("done", "completed");
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await runWaitCommand(["done", "--timeout", "7200", "--state-dir", stateDir])).toBe(0);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ wake_reason: "all_terminal", pending_count: 0 });
    expect(watch).not.toHaveBeenCalled();
  });

  it("documents the 1800-second timeout default in the usage text", async () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await runWaitCommand(["--help"])).toBe(0);
    expect(stdout).toHaveBeenCalledWith(expect.stringMatching(/Defaults:.*--timeout 1800\b/));
  });

  it("documents the distinct exit codes in the usage text", async () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runWaitCommand(["-h"]);
    const usage = String(stdout.mock.calls[0][0]);
    expect(usage).toMatch(/0\s+a job finished/);
    expect(usage).toMatch(/2\s+--timeout elapsed/);
    expect(usage).toMatch(/130\s+interrupted by SIGINT or SIGTERM/);
  });

  describe("exit codes", () => {
    it("returns 0 when a job reached a terminal state (any and all)", async () => {
      await persist("a", "completed");
      await persist("b", "failed");
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      expect(await runWaitCommand(["a", "--state-dir", stateDir])).toBe(0);
      expect(await runWaitCommand(["a", "b", "--until", "all", "--state-dir", stateDir])).toBe(0);
    });

    it("returns 2 when the timeout elapses with jobs still pending, so `wait && next` does not continue", async () => {
      await persist("slow", "running");
      const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
      expect(await runWaitCommand(["slow", "--timeout", "1", "--settle-ms", "0", "--state-dir", stateDir])).toBe(2);
      expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ wake_reason: "timeout", pending_count: 1 });
    });

    it.each(["SIGINT", "SIGTERM"] as const)("returns 130 after %s and still prints the result", async (signal) => {
      await persist("slow", "running");
      const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const subscribe = vi.spyOn(process, "on");
      const finished = runWaitCommand(["slow", "--state-dir", stateDir]);
      await vi.waitFor(() => expect(subscribe.mock.calls.some(([name]) => name === signal)).toBe(true));
      const handler = subscribe.mock.calls.find(([name]) => name === signal)?.[1] as () => void;
      handler();
      expect(await finished).toBe(130);
      expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ wake_reason: "cancelled" });
    });
  });

  it("emits JSON and keeps job order across positional, repeated and comma-separated arguments", async () => {
    await Promise.all(["first", "second", "third", "fourth"].map((id) => persist(id, "completed")));
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runWaitCommand(["first", "--job", "second,third", "--job", "fourth,first", "--state-dir", stateDir]);

    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({
      wake_reason: "all_terminal",
      jobs: ["first", "second", "third", "fourth"].map((id) => ({ job_id: id, status: "completed" })),
    });
  });

  describe("until quorum guards", () => {
    const VENDORS: Record<string, string> = { "model-a": "anthropic", "model-b": "openai" };
    const vendorOf = (model: string) => VENDORS[model];

    async function persistMeta(id: string, meta: Record<string, unknown>): Promise<void> {
      const dir = jobDir(id);
      await mkdir(dir, { recursive: true });
      const temporary = join(dir, "meta.json.tmp");
      await writeFile(temporary, JSON.stringify({ job_id: id, harness: "h", plan_id: "plan", subtask_id: id, ...meta }));
      await rename(temporary, join(dir, "meta.json"));
    }
    const completed = (id: string, model: string, extra: Record<string, unknown> = {}) =>
      persistMeta(id, { status: "completed", model, mode: "readonly", finished_at: new Date().toISOString(), ...extra });

    it("does not let a running straggler whose metadata omits its mode satisfy the quorum", async () => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a" });
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 1, stragglerGraceSec: 0, vendorOf });
      expect(result.wake_reason).toBe("timeout");
      expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(2);
    });

    it("keeps waiting while a completed job carries no verified readonly mode", async () => {
      await completed("a", "model-a");
      await persistMeta("b", { status: "completed", model: "model-b", finished_at: new Date().toISOString() });
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 1, stragglerGraceSec: 0, vendorOf });
      expect(result.wake_reason).toBe("timeout");
    });

    it("exits with a timeout, not a quorum, when the timeout elapses before the straggler grace does", async () => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 1, stragglerGraceSec: 5, vendorOf });
      expect(result.wake_reason).toBe("timeout");
      expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(2);
      expect(result.quorum).toMatchObject({ satisfied: true, stragglers: ["slow"] });
    });

    it("never arms the straggler grace timer shorter than the grace itself, so a 1s timeout with a 5s grace reports a timeout", async () => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const armed: number[] = [];
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) => {
        armed.push(ms ?? 0);
        return realSetTimeout(handler, ms, ...rest);
      }) as typeof setTimeout);
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 1, stragglerGraceSec: 5, vendorOf });
      expect(result.wake_reason).toBe("timeout");
      expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(2);
      // The grace timer waits for the grace (about 5s), not for the wait deadline (1s).
      expect(armed.filter((ms) => ms >= 4_000)).toHaveLength(1);
    });

    it("re-verifies readonly membership when the grace timer fires: a straggler that lost its mode mid-grace is no quorum", async () => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const waiting = startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 2, stragglerGraceSec: 1, vendorOf });
      await delay(300);
      // The metadata loses its mode while the grace is still running.
      await persistMeta("slow", { status: "running", model: "model-a" });
      const result = await waiting;
      expect(result.wake_reason).toBe("timeout");
      expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(2);
    });

    it("re-reads every job's metadata right before a quorum exit: a mode removed in flight, with no watcher event yet, blocks the exit", async () => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const slowPath = join(jobDir("slow"), "meta.json");
      const realReadFile = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readFile;
      let slowReads = 0;
      // The first two reads (the initial one and the gap-closing one) see a readonly job. The next read of it is the exit
      // confirmation: by then the metadata has lost its mode, and no watcher event ever told the wait about it.
      vi.mocked(readFile).mockImplementation((async (...args: Parameters<typeof realReadFile>) => {
        const text = await realReadFile(...args);
        if (args[0] !== slowPath || ++slowReads <= 2) return text;
        const { mode: _mode, ...rest } = JSON.parse(String(text)) as Record<string, unknown>;
        return JSON.stringify(rest);
      }) as typeof readFile);
      try {
        const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 2, stragglerGraceSec: 1, vendorOf });
        expect(slowReads).toBeGreaterThanOrEqual(3);
        expect(result.wake_reason).toBe("timeout");
        expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(2);
      } finally {
        vi.mocked(readFile).mockImplementation(realReadFile as typeof readFile);
      }
    });

    it.each([
      ["disappears (ENOENT)", () => { throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }); }],
      ["is unparsable", () => "{ not json"],
    ] as const)("never confirms a quorum on a stale terminal snapshot when a completed advisor's metadata %s before the verification read", async (_label, failure) => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const advisorPath = join(jobDir("a"), "meta.json");
      const realReadFile = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readFile;
      let advisorReads = 0;
      // The first two reads (the initial one and the gap-closing one) see the completed advisor; the next read of it is the
      // exit confirmation, by which time the file is gone (or garbled) and no watcher event ever told the wait about it.
      vi.mocked(readFile).mockImplementation((async (...args: Parameters<typeof realReadFile>) => {
        if (args[0] === advisorPath && ++advisorReads > 2) return failure();
        return realReadFile(...args);
      }) as typeof readFile);
      try {
        const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 2, stragglerGraceSec: 1, vendorOf });
        expect(advisorReads).toBeGreaterThanOrEqual(3);
        expect(result.wake_reason).toBe("timeout");
        expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(2);
        expect(result.quorum?.satisfied).toBe(false);
        expect(result.jobs.find((job) => job.job_id === "a")?.status).toBe("pending");
      } finally {
        vi.mocked(readFile).mockImplementation(realReadFile as typeof readFile);
      }
    });

    it.each([
      ["disappears (ENOENT)", () => { throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }); }],
      ["is unparsable", () => "{ not json"],
    ] as const)("verifies a quorum on a private fresh read even when an overlapping poll has just cached the job and its metadata %s", async (_label, failure) => {
      const finishedAt = new Date().toISOString();
      await completed("a", "model-a", { finished_at: finishedAt });
      await completed("b", "model-b", { finished_at: finishedAt });
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const advisorPath = join(jobDir("a"), "meta.json");
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let advisorReads = 0;
      let releasePoll: (() => Promise<unknown>) | undefined;
      // Lets the held poll read finish and be applied to the shared cache (after the real read, only microtasks remain, so one macrotask turn is enough).
      const letPollLand = async (): Promise<void> => {
        const release = releasePoll;
        releasePoll = undefined;
        if (release === undefined) return;
        await release();
        await new Promise<void>((resolve) => setImmediate(resolve));
      };
      vi.mocked(readFile).mockImplementation((async (...args: Parameters<typeof actualFs.readFile>) => {
        if (args[0] !== advisorPath) return actualFs.readFile(...args);
        const read = ++advisorReads;
        if (read <= 2) return actualFs.readFile(...args); // the initial read and the gap-closing read
        if (read === 3) { // an overlapping regular poll: it read the file before it went bad and is still in flight
          return new Promise((resolve, reject) => { releasePoll = () => actualFs.readFile(...args).then(resolve, reject); });
        }
        await letPollLand(); // the poll lands (completed, signature cached) right before the verification's own read
        return failure();
      }) as typeof readFile);
      vi.mocked(stat).mockImplementation((async (...args: Parameters<typeof actualFs.stat>) => {
        if (args[0] === advisorPath) await letPollLand(); // the poll lands before a signature-based skip check could run
        return actualFs.stat(...args);
      }) as typeof stat);
      try {
        const waiting = startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 2, stragglerGraceSec: 1, vendorOf });
        await waitForWatcher(jobDir("a"));
        await completed("a", "model-a", { finished_at: finishedAt }); // rewritten: a new inode, so a watcher poll reads it
        await vi.waitFor(() => expect(advisorReads).toBe(3), { interval: 5 });
        const result = await waiting;
        expect(advisorReads).toBeGreaterThanOrEqual(4); // the verification really read the file instead of trusting the cache
        expect(result.wake_reason).toBe("timeout");
        expect(result.quorum?.satisfied).toBe(false);
        expect(result.jobs.find((job) => job.job_id === "a")?.status).toBe("pending");
      } finally {
        vi.mocked(readFile).mockImplementation(actualFs.readFile as typeof readFile);
        vi.mocked(stat).mockImplementation(actualFs.stat as typeof stat);
      }
    });

    it("confirms a quorum exit against a fresh read of all jobs and still exits with the quorum when nothing changed", async () => {
      await completed("a", "model-a", { finished_at: new Date(Date.now() - 10_000).toISOString() });
      await completed("b", "model-b", { finished_at: new Date(Date.now() - 9_000).toISOString() });
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const reads = () => vi.mocked(readFile).mock.calls.filter(([file]) => file === join(jobDir("slow"), "meta.json")).length;
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 2, stragglerGraceSec: 1, vendorOf });
      expect(result.wake_reason).toBe("quorum");
      // Initial read, the read that closes the watcher gap, and the confirmation read before the exit.
      expect(reads()).toBeGreaterThanOrEqual(3);
    });

    it("freezes the first-observed completion time of a job without finished_at, so the straggler grace really expires", async () => {
      // No finished_at: before the fix every poll re-dated the completion to "now", the grace restarted each time and never elapsed.
      await persistMeta("a", { status: "completed", model: "model-a", mode: "readonly" });
      await persistMeta("b", { status: "completed", model: "model-b", mode: "readonly" });
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const started = Date.now();
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 4, stragglerGraceSec: 1, vendorOf });
      expect(result.wake_reason).toBe("quorum");
      expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(0);
      expect(result.quorum).toMatchObject({ satisfied: true, stragglers: ["slow"] });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(3_000);
    });

    it("does not finish a quorum before the grace has elapsed even when the grace timer fires early", async () => {
      await completed("a", "model-a");
      await completed("b", "model-b");
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const realSetTimeout = globalThis.setTimeout;
      // Every timer of 1s or more fires after 100ms: the grace callback runs long before its grace has elapsed.
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
        realSetTimeout(handler, ms !== undefined && ms >= 800 && ms <= 1_200 ? 100 : ms, ...rest)) as typeof setTimeout);
      const started = Date.now();
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 3, stragglerGraceSec: 1, vendorOf });
      expect(result.wake_reason).toBe("quorum");
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    });

    it("still wakes with a quorum once the straggler grace has elapsed", async () => {
      await completed("a", "model-a", { finished_at: new Date(Date.now() - 10_000).toISOString() });
      await completed("b", "model-b", { finished_at: new Date(Date.now() - 9_000).toISOString() });
      await persistMeta("slow", { status: "running", model: "model-a", mode: "readonly" });
      const result = await startWait(["a", "b", "slow"], { until: "quorum", timeoutSec: 2, stragglerGraceSec: 1, vendorOf });
      expect(result.wake_reason).toBe("quorum");
      expect(WAIT_EXIT_CODES[result.wake_reason]).toBe(0);
    });
  });
});
