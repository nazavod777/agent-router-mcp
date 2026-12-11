import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import type { AdapterStreamParser, CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { buildPlanPreview } from "../../src/planner/preview.js";
import { evaluateDeadline, type DeadlinePolicy, type DeadlineState } from "../../src/runtime/deadline.js";
import { DeadlineTimer } from "../../src/runtime/deadline-timer.js";
import { validateCwd } from "../../src/runtime/guard.js";
import {
  attributeHiddenProcesses, currentHostId, DEFAULT_ORPHAN_PROBE, JobStore, LogBudget, stderrReserveBytes, withOwnedLockFile, type OrphanProbe,
} from "../../src/runtime/job-store.js";
import { buildPersistedPlanRecord, PlanLedger } from "../../src/runtime/plan-ledger.js";
import {
  directoryIdentity, isPollingCommand, OrchestratorRunner, overrideReasonOf, ownedManifestStates, ownedPathKey, pathCandidatesOf,
  type RunJobRequest, type StoredPlanItem,
} from "../../src/runtime/runner.js";
import type { NormalizedActionEvent, StuckSignalResult } from "../../src/runtime/stuck-detector.js";
import {
  collectRuns, CommandTimingCollector, commandTimingKey, shellCommandHead, unwrapShellCommand,
} from "../../src/runtime/telemetry.js";
import { createWorktree } from "../../src/runtime/worktree.js";
import type { JobRecord, ProgressToolStep, SelectionSource, StructuredError, TimeoutKind } from "../../src/types.js";

const SECOND = 1_000;
const DAY_MS = 24 * 60 * 60 * SECOND;
const identity = (text: string) => text;

// ---------------------------------------------------------------------------------------------------------------------
// A1 / A2: deadline policy
// ---------------------------------------------------------------------------------------------------------------------

describe("deadline policy: productive window and extension veto", () => {
  const WRITE: DeadlinePolicy = {
    outputMode: "streaming", softSec: 100, hardSec: 3_600, idleSec: 0, autoExtend: true, strict: false, chunkSec: 600, windowSec: 180,
  };
  const soft = (overrides: Partial<DeadlineState> = {}): DeadlineState => ({
    spawnedAt: 0, softDeadline: 1_000 * SECOND, hardDeadline: 3_600 * SECOND, progressCounterAvailable: false, ...overrides,
  });
  const gate = (lastProductiveAt: number | undefined, extra: { productiveWindowSec?: number; maxExtensions?: number } = {}) => ({
    startedAt: 0, maxExtensions: extra.maxExtensions ?? 5, lastProductiveAt: () => lastProductiveAt,
    ...(extra.productiveWindowSec !== undefined ? { productiveWindowSec: extra.productiveWindowSec } : {}),
  });
  const now = 1_000 * SECOND;

  it("keeps an edit productive for max(activity_window_sec, timeout_extension_sec) and widens the streaming output window", () => {
    // Edit 400s before the soft edge, silent for 400s (one long test run): the 180s activity window alone would kill it.
    const state = soft({ lastOutputAt: now - 400 * SECOND });
    const narrow = evaluateDeadline({ ...WRITE, extensionGate: gate(now - 400 * SECOND) }, state, { now });
    expect(narrow).toEqual({ action: "kill", kind: "soft" });
    const wide = evaluateDeadline({ ...WRITE, extensionGate: gate(now - 400 * SECOND, { productiveWindowSec: 600 }) }, state, { now });
    expect(wide).toEqual({ action: "extend", softDeadline: now + 600 * SECOND });
  });

  it("still kills a zero-edit write job and a stale edit at the soft deadline (negative controls)", () => {
    const state = soft({ lastOutputAt: now - SECOND });
    expect(evaluateDeadline({ ...WRITE, extensionGate: gate(undefined, { productiveWindowSec: 600 }) }, state, { now }))
      .toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline({ ...WRITE, extensionGate: gate(now - 601 * SECOND, { productiveWindowSec: 600 }) }, state, { now }))
      .toEqual({ action: "kill", kind: "soft" });
  });

  it("keeps max_extensions, strict mode and the hard cap strictly in force", () => {
    const state = soft({ lastOutputAt: now - SECOND });
    const productive = gate(now - SECOND, { productiveWindowSec: 600, maxExtensions: 0 });
    expect(evaluateDeadline({ ...WRITE, extensionGate: productive }, state, { now })).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline({ ...WRITE, strict: true, extensionGate: gate(now - SECOND, { productiveWindowSec: 600 }) }, state, { now }))
      .toEqual({ action: "kill", kind: "soft" });
    const atCap = soft({ lastOutputAt: 3_600 * SECOND - SECOND, softDeadline: 3_600 * SECOND });
    expect(evaluateDeadline({ ...WRITE, extensionGate: gate(3_600 * SECOND - SECOND, { productiveWindowSec: 600 }) }, atCap, { now: 3_600 * SECOND }))
      .toEqual({ action: "kill", kind: "hard" });
  });

  it("treats a busy process group as output only for a write job with a productive window", () => {
    const state = soft({ lastOutputAt: now - 900 * SECOND });
    const busy = { now, cpuDeltaMs: 5_000 };
    expect(evaluateDeadline({ ...WRITE, extensionGate: gate(now - 100 * SECOND, { productiveWindowSec: 600 }) }, state, busy).action).toBe("extend");
    // A readonly streaming job keeps the old rule: CPU alone is no output.
    expect(evaluateDeadline(WRITE, state, busy)).toEqual({ action: "kill", kind: "soft" });
  });

  it("vetoes every extension while a diagnostic is active, for write and readonly jobs alike", () => {
    const state = soft({ lastOutputAt: now - SECOND });
    const write = { ...WRITE, extensionGate: gate(now - SECOND, { productiveWindowSec: 600 }) };
    expect(evaluateDeadline(write, state, { now }).action).toBe("extend");
    expect(evaluateDeadline({ ...write, extensionVeto: () => true }, state, { now })).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline({ ...write, extensionVeto: () => false }, state, { now }).action).toBe("extend");
    expect(evaluateDeadline(WRITE, state, { now }).action).toBe("extend");
    expect(evaluateDeadline({ ...WRITE, extensionVeto: () => true }, state, { now })).toEqual({ action: "kill", kind: "soft" });
  });

  it("counts a verified edit as activity of a streaming write job whose last parser event is older than one step (M4)", () => {
    const productive = { ...WRITE, extensionGate: gate(now - 30 * SECOND, { productiveWindowSec: 600 }) };
    // One long silent shell command: no output for 700s and the progress counter last moved 700s ago, beyond chunkSec (600s).
    const silent = soft({ lastOutputAt: now - 700 * SECOND, progressCounterAvailable: true, lastProgressAt: now - 700 * SECOND });
    expect(evaluateDeadline(productive, silent, { now })).toEqual({ action: "extend", softDeadline: now + 600 * SECOND });
    // Negative controls: without a verified edit in the window it is killed, and a tool loop or a veto still wins over the edit.
    expect(evaluateDeadline({ ...WRITE, extensionGate: gate(now - 700 * SECOND, { productiveWindowSec: 600 }) }, silent, { now }))
      .toEqual({ action: "kill", kind: "soft" });
    const loop = Array.from({ length: 10 }, () => ({ tool: "Bash", target: "npm test" }));
    expect(evaluateDeadline(productive, { ...silent, toolTrail: loop }, { now })).toEqual({ action: "kill", kind: "soft" });
    expect(evaluateDeadline({ ...productive, extensionVeto: () => true }, silent, { now })).toEqual({ action: "kill", kind: "soft" });
  });

  it("never lets a veto kill before the soft deadline", () => {
    const state = soft({ lastOutputAt: now - SECOND, softDeadline: now + 10 * SECOND });
    expect(evaluateDeadline({ ...WRITE, extensionVeto: () => true }, state, { now }).action).toBe("wait");
  });
});

describe("DeadlineTimer: write-progress probes for streaming jobs", () => {
  let clock: number;
  let kills: TimeoutKind[];
  let extensions: number;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1_000;
    kills = [];
    extensions = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function create(policy: Partial<DeadlinePolicy>, probe: () => Promise<void>): DeadlineTimer {
    return new DeadlineTimer({
      policy: {
        outputMode: "buffered", softSec: 10, hardSec: 100, idleSec: 0, autoExtend: true, strict: false, chunkSec: 10, windowSec: 30, ...policy,
      },
      startedAt: clock,
      now: () => clock,
      sampleCpu: async () => 0,
      probeProgress: probe,
      onExtend: () => { extensions += 1; },
      onKill: (kind) => kills.push(kind),
    });
  }

  async function advance(seconds: number, each?: () => void): Promise<void> {
    for (let second = 0; second < seconds; second++) {
      clock += SECOND;
      each?.();
      await vi.advanceTimersByTimeAsync(SECOND);
    }
  }

  it("probes a streaming write job at spawn and at its soft edge, and extends on the edit the probe verified", async () => {
    let lastProductiveAt: number | undefined;
    const probe = vi.fn(async () => {
      if (probe.mock.calls.length >= 2) lastProductiveAt = clock; // The shell edit is seen by the soft-edge probe.
    });
    const timer = create({ extensionGate: { startedAt: clock, maxExtensions: 3, lastProductiveAt: () => lastProductiveAt } }, probe);
    timer.markSpawned({ pgid: 4242, outputMode: "streaming", progressCounterAvailable: false });
    expect(probe).toHaveBeenCalledTimes(1);
    await advance(11, () => timer.noteStdout());
    expect(probe.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(extensions).toBe(1);
    expect(kills).toEqual([]);
    timer.freeze();
  });

  it("kills a streaming zero-edit write job at its soft deadline even though it probed", async () => {
    const probe = vi.fn(async () => undefined);
    const timer = create({ extensionGate: { startedAt: clock, maxExtensions: 3, lastProductiveAt: () => undefined } }, probe);
    timer.markSpawned({ pgid: 4242, outputMode: "streaming", progressCounterAvailable: false });
    await advance(11, () => timer.noteStdout());
    expect(probe).toHaveBeenCalled();
    expect(kills).toEqual(["soft"]);
  });

  it("allows a pre-spawn baseline or a shell probe only while a probe could still earn an extension (M5)", () => {
    const gate = { startedAt: clock, maxExtensions: 3, lastProductiveAt: () => undefined };
    const probe = async () => undefined;
    expect(create({ extensionGate: gate }, probe).canProbeForExtension()).toBe(true);
    expect(create({ strict: true, extensionGate: gate }, probe).canProbeForExtension()).toBe(false);
    expect(create({ autoExtend: false, extensionGate: gate }, probe).canProbeForExtension()).toBe(false);
    expect(create({ extensionGate: { ...gate, maxExtensions: 0 } }, probe).canProbeForExtension()).toBe(false);
    expect(create({ hardSec: 10, extensionGate: gate }, probe).canProbeForExtension()).toBe(false);
    expect(create({}, probe).canProbeForExtension()).toBe(false); // a readonly job has no extension gate
    const frozen = create({ extensionGate: gate }, probe);
    frozen.freeze();
    expect(frozen.canProbeForExtension()).toBe(false);
  });

  it("never probes a strict streaming write job (negative control)", async () => {
    const probe = vi.fn(async () => undefined);
    const timer = create({ strict: true, extensionGate: { startedAt: clock, maxExtensions: 3, lastProductiveAt: () => clock } }, probe);
    timer.markSpawned({ pgid: 4242, outputMode: "streaming", progressCounterAvailable: false });
    await advance(11, () => timer.noteStdout());
    expect(probe).not.toHaveBeenCalled();
    expect(kills).toEqual(["soft"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A3: command timing keys and durations
// ---------------------------------------------------------------------------------------------------------------------

describe("commandTimingKey shell unwrapping", () => {
  it.each([
    ["bash -lc 'cd /repo && timeout 600 npm test -- --run'", "npm test"],
    ['sh -c "git status --short"', "git status"],
    ["cd packages/app; pytest -q", "pytest"],
    ["cd /x || exit 1", "exit"],
    ["timeout -s KILL 30s cargo test --all", "cargo test"],
    ["timeout --kill-after=5 10 go test ./...", "go test"],
    ["FOO=1 BAR=2 bash -c 'npm run build'", "npm run"],
    ["/bin/zsh -ic 'node script.js'", "node"],
  ])("keys %s as %s", (command, expected) => {
    expect(commandTimingKey("Bash", command, identity)).toBe(expected);
  });

  it("keeps a non-wrapper command and odd input bounded without executing anything", () => {
    expect(commandTimingKey("Bash", "bash ./script.sh", identity)).toBe("bash");
    expect(commandTimingKey("Bash", "timeout notaduration npm test", identity)).toBe("timeout");
    expect(commandTimingKey("Bash", "echo $(touch /tmp/never-created-by-a-parser)", identity)).toBe("echo");
    expect(commandTimingKey("Read", "src/a.ts", identity)).toBe("Read");
    const nested = `${"bash -c '".repeat(40)}npm test${"'".repeat(40)}`;
    expect(() => unwrapShellCommand(nested)).not.toThrow();
    expect(unwrapShellCommand("x".repeat(100_000)).length).toBeLessThanOrEqual(4_096);
  });

  it("redacts the unwrapped key", () => {
    expect(commandTimingKey("Bash", "bash -lc 'git status'", (text) => text.replace("git", "[REDACTED]"))).toBe("[REDACTED] status");
  });

  it("finds polling commands after unwrapping, and nothing else", () => {
    expect(shellCommandHead("Bash", "bash -lc 'sleep 30'")).toBe("sleep");
    expect(isPollingCommand("Bash", "while pgrep -f server; do sleep 5; done")).toBe(true);
    expect(isPollingCommand("Bash", "cd /x && timeout 60 watch -n1 ls")).toBe(true);
    expect(isPollingCommand("Bash", "pgrep node")).toBe(true);
    expect(isPollingCommand("Bash", "npm test")).toBe(false);
    expect(isPollingCommand("Read", "sleep")).toBe(false);
  });

  it.each([
    "sleep 1 && cargo test",
    "cargo build; sleep 5",
    "sleep 1 || npm test",
    "sleep $(cargo build --release)",
    "sleep `make`",
    "pgrep -f x | xargs kill && npm run deploy",
    "while true; do npm test; sleep 1; done",
    "until make; do sleep 1; done",
    "if sleep 1; then cargo test; fi",
  ])("never classifies real work as polling: %s (M7)", (command) => {
    expect(isPollingCommand("Bash", command)).toBe(false);
    expect(isPollingCommand("Bash", `bash -lc ${JSON.stringify(command)}`)).toBe(false);
  });

  it.each([
    "sleep 30",
    "timeout 60 sleep 30",
    "while ! curl -sf localhost:3000; do sleep 1; done",
    "until pgrep -f server >/dev/null; do sleep 2; done",
    "sleep $(echo 5)",
  ])("classifies a pure wait as polling: %s (M7)", (command) => {
    expect(isPollingCommand("Bash", command)).toBe(true);
  });

  it("never classifies a target that may have been clipped (M7)", () => {
    expect(isPollingCommand("Bash", `sleep 1 ${"#".repeat(400)}`)).toBe(false);
  });

  it.each([
    // The wrapper's own script is a wait, but the outer command list goes on to real work.
    "bash -c 'sleep 1' && npm test",
    "sh -c 'sleep 5'; make",
    // A loop whose body writes files or runs work is productive, however much it sleeps.
    "while true; do echo x >> f; sleep 1; done",
    "while true; do printf tick > status.txt; sleep 1; done",
    "bash -c 'while true; do echo tick; sleep 1; done' > report",
    "bash -c 'sleep 5' > 123",
    "sleep 5 > 123",
    "while true; do sleep 1; done >&out.txt",
    "until curl -sf -o out.json localhost:3000; do sleep 1; done",
    "until curl -sf -D headers.txt localhost:3000; do sleep 1; done",
    "until curl -sf -c cookies.txt localhost:3000; do sleep 1; done",
    "until curl -Zc cookies.txt localhost:3000; do sleep 1; done",
    "until curl -sf --dump-header headers.txt localhost:3000; do sleep 1; done",
    "until curl -sf --cookie-jar cookies.txt localhost:3000; do sleep 1; done",
    "until curl -sf --trace trace.txt localhost:3000; do sleep 1; done",
    "while ! curl -X POST localhost:3000/deploy; do sleep 1; done",
    "while true; do kill -HUP 1234; sleep 1; done",
    // watch re-runs its command: only an observer command makes it a wait.
    "watch make",
    "watch -n 5 npm test",
  ])("keeps outer tails and productive loop bodies out of polling: %s (M7)", (command) => {
    expect(isPollingCommand("Bash", command)).toBe(false);
  });

  it.each([
    "watch -n 1 ls",
    "bash -c 'sleep 5' 2>&1",
    "bash -c 'sleep 5' > /dev/null",
    "while ! curl -Acheck localhost:3000; do sleep 1; done",
    "while ! curl -sSfLAcheck localhost:3000; do sleep 1; done",
    "while true; do echo waiting > /dev/null; sleep 1; done",
    "until wget --spider -q localhost:3000; do sleep 1; done",
    "until nc -z localhost 5432; do sleep 1; done",
  ])("still classifies a pure wait with an observer body as polling: %s (M7)", (command) => {
    expect(isPollingCommand("Bash", command)).toBe(true);
  });
});

describe("CommandTimingCollector start -> end (M10)", () => {
  it("measures a call from its own correlated start, and falls back to the inter-event upper bound without one", () => {
    const timings = new CommandTimingCollector(0, identity);
    timings.record("Read", "a.ts", 500);
    timings.noteStart("1", 1_000);
    timings.record("Bash", "bash -lc 'npm test'", 4_000, "1");
    timings.record("Bash", "git status", 5_000);
    expect(timings.snapshot()).toEqual({
      Read: { count: 1, total_ms: 500, max_ms: 500 },
      "npm test": { count: 1, total_ms: 3_000, max_ms: 3_000 },
      "git status": { count: 1, total_ms: 1_000, max_ms: 1_000 },
    });
  });

  it("never pairs concurrent calls of one command by their key: each end takes its own start", () => {
    const timings = new CommandTimingCollector(0, identity);
    timings.noteStart("1", 100);
    timings.noteStart("2", 1_000);
    // The SECOND call ends first: by key (first in, first out) it would be measured from the first call's start.
    timings.record("Bash", "npm test", 1_200, "2");
    timings.record("Bash", "npm test", 5_100, "1");
    expect(timings.snapshot()).toEqual({ "npm test": { count: 2, total_ms: 5_200, max_ms: 5_000 } });
    // A start recorded after its end (clock skew) is ignored, and an id never started falls back to the upper bound.
    const late = new CommandTimingCollector(0, identity);
    late.noteStart("9", 9_000);
    late.record("Bash", "ls", 2_000, "9");
    late.record("Bash", "pwd", 2_500, "unknown");
    expect(late.snapshot()).toEqual({ ls: { count: 1, total_ms: 2_000, max_ms: 2_000 }, pwd: { count: 1, total_ms: 500, max_ms: 500 } });
  });
});

describe("command timing keys never carry assignment values (M9)", () => {
  it.each([
    ['API_TOKEN="sk live secret value" npm test', "npm test"],
    ["bash -lc 'TOKEN=\"alpha beta gamma\" ./deploy.sh --prod'", "deploy.sh"],
    ["env -i; FOO='one two' cargo build", "env"],
    ["cd 'my dir' && SECRET=\"a b\" git push origin main", "git push"],
    // Double quotes inside a command substitution inside a double-quoted assignment never end the assignment early.
    ['SECRET="$(echo ")" hunter2)" npm test', "npm test"],
    ['TOKEN="$(printf \'%s\' "alpha beta")" git commit -m x', "git commit"],
    ['KEY="${VAR:-"one two"}" cargo test', "cargo test"],
  ])("keys %s as %s", (command, expected) => {
    const key = commandTimingKey("Bash", command, identity);
    expect(key).toBe(expected);
    for (const secret of ["sk", "live", "secret", "alpha", "beta", "gamma", "one", "two", "hunter2"]) expect(key.split(" ")).not.toContain(secret);
  });

  it("never keys an unterminated quote or substitution by a word it may have swallowed (M9)", () => {
    for (const command of ['SECRET="$(echo hunter2 npm test', "TOKEN='hunter2 npm test", 'X="unterminated hunter2']) {
      const key = commandTimingKey("Bash", command, identity);
      expect(key).not.toContain("hunter2");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A5: log budget
// ---------------------------------------------------------------------------------------------------------------------

describe("LogBudget stderr reserve", () => {
  it("reserves stderr capacity that noisy stdout can never use", () => {
    const budget = new LogBudget(64 * 1024);
    expect(budget.stderrReserve).toBe(32 * 1024);
    budget.consume("stdout", budget.available("stdout"));
    expect(budget.available("stdout")).toBe(0);
    expect(budget.available("stderr")).toBe(32 * 1024);
    budget.consume("stderr", 1_000);
    expect(budget.available("stderr")).toBe(32 * 1024 - 1_000);
  });

  it("lets stderr use the whole cap and bounds the reserve", () => {
    const budget = new LogBudget(64 * 1024);
    budget.consume("stderr", budget.available("stderr"));
    expect(budget.available("stdout")).toBe(0);
    expect(stderrReserveBytes(1_024)).toBe(0);
    expect(stderrReserveBytes(100 * 1024 * 1024)).toBe(1024 * 1024);
    expect(stderrReserveBytes(1024 * 1024)).toBe(512 * 1024);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A4: orphan reconciliation, plan pruning
// ---------------------------------------------------------------------------------------------------------------------

async function deadProcessId(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  return child.pid!;
}

function persisted(jobId: string, patch: Partial<JobRecord> = {}): JobRecord {
  return {
    job_id: jobId, status: "running", version: 3, harness: "claude", driver: "claude", model: "m", cli_model: "m", effort: "low",
    mode: "readonly", isolation: "shared", security_guarantee: "tool_allowlist", cwd: "/repo", effective_cwd: "/repo",
    session_key: "s", session_id: "s", created_at: new Date().toISOString(), log_path: "/unused", warnings: [], ...patch,
  } as JobRecord;
}

describe("JobStore.reconcileOrphanedJobs", () => {
  let root: string;
  let store: JobStore;
  const DEAD = 999_991;
  const LIVE = 4_242;
  const noMarkers = async (jobIds: readonly string[]) => new Map(jobIds.map((jobId): [string, number[]] => [jobId, []]));
  const probe = (overrides: Partial<OrphanProbe> = {}): OrphanProbe => ({
    hostId: () => "host-a", isProcessAlive: (pid) => pid !== DEAD, markedPids: noMarkers, ...overrides,
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-p1a-store-")));
    store = new JobStore(join(root, "runs"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function seed(record: JobRecord): Promise<void> {
    await mkdir(store.getJobDir(record.job_id), { recursive: true });
    await store.persistJobMeta(record);
    await writeFile(join(store.getJobDir(record.job_id), "stdout.log"), "kept\n");
  }

  const meta = async (jobId: string) => JSON.parse(await readFile(join(store.getJobDir(jobId), "meta.json"), "utf8")) as JobRecord;
  const lockOf = (jobId: string) => join(store.getJobDir(jobId), "reconcile.lock");

  it("marks a job of a dead owner on this host failed, keeps its artifacts and releases the lock", async () => {
    await seed(persisted("orphan", { owner: { pid: DEAD, host_id: "host-a" } }));
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true })).resolves.toEqual(["orphan"]);
    const record = await meta("orphan");
    expect(record).toMatchObject({
      status: "failed", version: 4,
      error: { code: "INTERNAL_ERROR", retryable: true, safe_to_reroute: false, details: { interrupted: true, reason: "owner_process_gone" } },
    });
    expect(record.finished_at).toBeDefined();
    expect((await readdir(store.getJobDir("orphan"))).sort()).toEqual(["meta.json", "stdout.log"]);
  });

  it.each<[string, Partial<JobRecord>, Partial<OrphanProbe>]>([
    ["a live owner", { owner: { pid: LIVE, host_id: "host-a" } }, {}],
    ["an owner on another host", { owner: { pid: DEAD, host_id: "host-b" } }, {}],
    ["a live CLI process", { owner: { pid: DEAD, host_id: "host-a" }, pid: 4343 }, {}],
    ["a process still carrying the job marker", { owner: { pid: DEAD, host_id: "host-a" } },
      { markedPids: async (jobIds) => new Map(jobIds.map((jobId): [string, number[]] => [jobId, [5151]])) }],
    ["an unreadable process table", { owner: { pid: DEAD, host_id: "host-a" } }, { markedPids: async () => undefined }],
    ["a throwing process listing", { owner: { pid: DEAD, host_id: "host-a" } }, { markedPids: async () => { throw new Error("ps failed"); } }],
    ["a listing that does not cover the job", { owner: { pid: DEAD, host_id: "host-a" } }, { markedPids: async () => new Map() }],
    ["a terminal record", { owner: { pid: DEAD, host_id: "host-a" }, status: "completed" }, {}],
    // M15: a record written before owners were recorded proves nothing on a shared store, however old it is.
    ["a legacy record without owner, however old", { pid: DEAD, created_at: new Date(Date.now() - 30 * DAY_MS).toISOString() }, {}],
  ])("never touches %s", async (_label, patch, probeOverrides) => {
    await seed(persisted("live", patch));
    const before = await meta("live");
    await expect(store.reconcileOrphanedJobs({ probe: probe(probeOverrides), force: true })).resolves.toEqual([]);
    expect(await meta("live")).toEqual(before);
  });

  it("lists the process table ONCE for every candidate of a pass, asynchronously (M14)", async () => {
    for (const jobId of ["o-1", "o-2", "o-3"]) await seed(persisted(jobId, { owner: { pid: DEAD, host_id: "host-a" } }));
    await seed(persisted("alive", { owner: { pid: LIVE, host_id: "host-a" } }));
    const markedPids = vi.fn(noMarkers);
    await expect(store.reconcileOrphanedJobs({ probe: probe({ markedPids }), force: true }).then((ids) => ids.sort()))
      .resolves.toEqual(["o-1", "o-2", "o-3"]);
    // One batched listing for the pass (the live job is no candidate), then one re-check per job under its lock.
    expect(markedPids.mock.calls[0][0]).toEqual(expect.arrayContaining(["o-1", "o-2", "o-3"]));
    expect(markedPids.mock.calls[0][0]).toHaveLength(3);
    expect(markedPids).toHaveBeenCalledTimes(4);
  });

  it("skips jobs the caller owns and a job held by a live reconciler's lock", async () => {
    await seed(persisted("mine", { owner: { pid: DEAD, host_id: "host-a" } }));
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true, skipJobIds: new Set(["mine"]) })).resolves.toEqual([]);
    await writeFile(lockOf("mine"), JSON.stringify({ pid: LIVE, host_id: "host-a", token: "x" }));
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true })).resolves.toEqual([]);
    expect((await meta("mine")).status).toBe("running");
  });

  it("takes over a lock only when its owner is proven dead on this host, never by age (M16)", async () => {
    await seed(persisted("locked", { owner: { pid: DEAD, host_id: "host-a" } }));
    const old = new Date(Date.now() - DAY_MS);
    // A lock of a dead owner on ANOTHER host proves nothing here, however old: the job is left alone.
    await writeFile(lockOf("locked"), JSON.stringify({ pid: DEAD, host_id: "host-b", token: "other-host" }));
    await utimes(lockOf("locked"), old, old);
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true })).resolves.toEqual([]);
    // A fresh lock whose owner cannot be read (a crash between create and write) is not stale yet.
    await writeFile(lockOf("locked"), "");
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true })).resolves.toEqual([]);
    expect((await meta("locked")).status).toBe("running");
    // A lock of a dead reconciler on this host is taken over (renamed aside and identity-checked) and released afterwards.
    await writeFile(lockOf("locked"), JSON.stringify({ pid: DEAD, host_id: "host-a", token: "dead" }));
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true })).resolves.toEqual(["locked"]);
    expect((await meta("locked")).status).toBe("failed");
    expect(await readdir(store.getJobDir("locked"))).not.toContain("reconcile.lock");
  });

  it("withOwnedLockFile never deletes a lock another holder created, and runs work only while holding it (M16)", async () => {
    const dir = join(root, "locks");
    await mkdir(dir);
    const path = join(dir, "lease.lock");
    const held = await withOwnedLockFile(path, dir, probe(), async () => {
      // A nested contender sees a live holder (this process is never stale) and runs nothing.
      await expect(withOwnedLockFile(path, dir, probe(), async () => "nested")).resolves.toBeUndefined();
      // Someone replaces the lock meanwhile: the release must leave the replacement in place.
      await rm(path, { recursive: true });
      await writeFile(path, JSON.stringify({ pid: LIVE, host_id: "host-a", token: "replacement" }));
      return "ran";
    });
    expect(held).toBe("ran");
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ token: "replacement" });
  });

  it("lets exactly one of three contenders take over a stale lock, round after round, in both lock formats (M16)", async () => {
    const dir = join(root, "locks");
    await mkdir(dir);
    const path = join(dir, "contended.lock");
    for (let round = 0; round < 30; round++) {
      // A dead reconciler left either a legacy file lock or a directory lock behind.
      if (round % 2 === 0) {
        await writeFile(path, JSON.stringify({ pid: DEAD, host_id: "host-a", token: `legacy-${round}` }));
      } else {
        await mkdir(path);
        await writeFile(join(path, `owner-${randomUUID()}.json`), JSON.stringify({ pid: DEAD, host_id: "host-a" }));
      }
      let inside = 0;
      let maxInside = 0;
      let ran = 0;
      const contender = () => withOwnedLockFile(path, dir, probe(), async () => {
        inside += 1;
        ran += 1;
        maxInside = Math.max(maxInside, inside);
        await new Promise((resolveWork) => setTimeout(resolveWork, 2));
        inside -= 1;
        return true;
      });
      await Promise.all([contender(), contender(), contender()]);
      expect(maxInside).toBe(1);
      expect(ran).toBeGreaterThanOrEqual(1);
      // Every holder released its lock, and no staging directory was left behind.
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it("never removes a live lock that replaced a stale one after a contender judged it stale (M16)", async () => {
    const dir = join(root, "locks");
    await mkdir(dir);
    const path = join(dir, "late.lock");
    const liveRecord = `owner-${randomUUID()}.json`;
    for (const format of ["file", "dir"] as const) {
      if (format === "file") {
        await writeFile(path, JSON.stringify({ pid: DEAD, host_id: "host-a", token: "stale" }));
      } else {
        await mkdir(path);
        await writeFile(join(path, `owner-${randomUUID()}.json`), JSON.stringify({ pid: DEAD, host_id: "host-a" }));
      }
      let swapped = false;
      // The liveness answer for the stale owner arrives late: by then another contender took the lock over.
      const lateProbe = probe({
        isProcessAlive: (pid) => {
          if (pid === DEAD && !swapped) {
            swapped = true;
            rmSync(path, { recursive: true, force: true });
            mkdirSync(path);
            writeFileSync(join(path, liveRecord), JSON.stringify({ pid: LIVE, host_id: "host-a" }));
          }
          return pid !== DEAD;
        },
      });
      await expect(withOwnedLockFile(path, dir, lateProbe, async () => "stolen")).resolves.toBeUndefined();
      expect(swapped).toBe(true);
      expect(await readdir(path)).toEqual([liveRecord]);
      await rm(path, { recursive: true });
    }
  });

  it("treats a hidden process as unknown unless its session or its start time rules it out (M14)", () => {
    const created = 1_700_000_000_000;
    const fresh = () => new Map<string, number[]>([["with-cli", []], ["no-cli", []]]);
    const cliPids = new Map([["with-cli", 500]]);
    const createdAt = new Map([["with-cli", created], ["no-cli", created]]);
    // In the session of a job's CLI: that job's own process, and nothing about the other job.
    let marked = fresh();
    attributeHiddenProcesses(marked, [{ pid: 501, session: 500, startedAtMs: created + 10_000 }], cliPids, createdAt);
    expect(marked).toEqual(new Map([["with-cli", [501]], ["no-cli", []]]));
    // Started well before both jobs (the user's systemd or an old ssh): no job's descendant.
    marked = fresh();
    attributeHiddenProcesses(marked, [{ pid: 77, session: 77, startedAtMs: created - 60_000 }], cliPids, createdAt);
    expect(marked).toEqual(fresh());
    // A descendant that left the session (`setsid ssh ...`), started after the jobs: unknown for both, so neither is proven.
    marked = fresh();
    attributeHiddenProcesses(marked, [{ pid: 88, session: 88, startedAtMs: created + 5_000 }], cliPids, createdAt);
    expect(marked.size).toBe(0);
    // An unknown start time, or a job without a known creation time, proves nothing either.
    marked = fresh();
    attributeHiddenProcesses(marked, [{ pid: 89, session: 1 }], cliPids, createdAt);
    expect(marked.size).toBe(0);
    marked = fresh();
    attributeHiddenProcesses(marked, [{ pid: 90, session: 1, startedAtMs: 0 }], cliPids, undefined);
    expect(marked.size).toBe(0);
  });

  it("retries a failed plan-node follow-up on later passes until the ledger converges (M18)", async () => {
    const ledger = new PlanLedger(join(root, "plans"));
    const config = new ConfigManager({ userPath: join(root, "__none__.toml") }).load();
    const plan = buildPersistedPlanRecord(
      buildPlanPreview({ config, subtasks: [{ id: "work", title: "Work", task_type: "review" }] }),
      { expires_at: new Date(Date.now() + DAY_MS).toISOString() },
    );
    await ledger.savePlan(plan);
    await ledger.updateNode(plan.plan_id, "work", { latest_job_id: "pending-job", job_ids: ["pending-job"], status: "running" });
    await seed(persisted("pending-job", { owner: { pid: DEAD, host_id: "host-a" }, plan_id: plan.plan_id, subtask_id: "work" }));
    let failuresLeft = 1;
    const onReconciled = vi.fn(async (record: JobRecord) => {
      if (failuresLeft-- > 0) throw new Error("ledger unavailable");
      return ledger.reconcileInterruptedJob(record);
    });
    const nodeStatus = async () => (await ledger.loadPlan(plan.plan_id))?.nodes.work.state.status;
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true, onReconciled })).resolves.toEqual(["pending-job"]);
    expect((await meta("pending-job")).status).toBe("failed");
    expect(await nodeStatus()).toBe("running");
    expect(await readdir(store.getJobDir("pending-job"))).toContain("plan-reconcile.pending");
    // Byte-cap / age pruning between a failed follow-up and its retry must protect the pending-reconcile job (M18).
    await writeFile(join(store.getJobDir("pending-job"), "stdout.log"), "x".repeat(64 * 1024));
    await store.pruneOldRuns({ retentionDays: 1, maxTotalBytes: 1024, now: Date.now() + 10 * DAY_MS });
    expect(existsSync(store.getJobDir("pending-job"))).toBe(true);
    expect(await readdir(store.getJobDir("pending-job"))).toContain("plan-reconcile.pending");
    // The next pass finds the job already failed, retries only its follow-up, and the plan node converges.
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true, onReconciled })).resolves.toEqual([]);
    expect(await nodeStatus()).toBe("failed");
    expect(await readdir(store.getJobDir("pending-job"))).not.toContain("plan-reconcile.pending");
    expect(onReconciled).toHaveBeenCalledTimes(2);
    // Converged: a later pass has nothing left to retry.
    await store.reconcileOrphanedJobs({ probe: probe(), force: true, onReconciled });
    expect(onReconciled).toHaveBeenCalledTimes(2);
  });

  it("runs the plan-node callback for each reconciled job, and a failing callback never undoes the rewrite (M18)", async () => {
    await seed(persisted("cb-1", { owner: { pid: DEAD, host_id: "host-a" } }));
    await seed(persisted("cb-2", { owner: { pid: DEAD, host_id: "host-a" } }));
    const seen: string[] = [];
    const onReconciled = async (record: JobRecord) => {
      seen.push(record.job_id);
      if (record.job_id === "cb-1") throw new Error("ledger unavailable");
    };
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true, onReconciled }).then((ids) => ids.sort())).resolves.toEqual(["cb-1", "cb-2"]);
    expect(seen.sort()).toEqual(["cb-1", "cb-2"]);
    expect((await meta("cb-1")).status).toBe("failed");
    // A second pass finds nothing left to do.
    await expect(store.reconcileOrphanedJobs({ probe: probe(), force: true, onReconciled })).resolves.toEqual([]);
  });

  it("keeps every queued or running record when pruning, so only reconciliation settles an old active job (M17)", async () => {
    const old = new Date(Date.now() - 30 * DAY_MS).toISOString();
    await seed(persisted("old-running", { owner: { pid: LIVE, host_id: "host-a" }, created_at: old }));
    await seed(persisted("old-queued", { status: "queued", created_at: old }));
    await seed(persisted("old-done", { status: "completed", created_at: old, finished_at: old }));
    const stale = new Date(Date.now() - 30 * DAY_MS);
    for (const jobId of ["old-running", "old-queued", "old-done"]) {
      for (const name of ["meta.json", "stdout.log"]) await utimes(join(store.getJobDir(jobId), name), stale, stale);
      await utimes(store.getJobDir(jobId), stale, stale);
    }
    await expect(store.pruneOldRuns({ retentionDays: 7, maxTotalBytes: 1 })).resolves.toMatchObject({ removed: 1 });
    expect((await readdir(join(root, "runs"))).sort()).toEqual(["old-queued", "old-running"]);
  });

  it("scans ALL stored jobs for active contexts and reports an incomplete scan (M19)", async () => {
    const now = Date.now();
    const old = new Date(now - 30 * DAY_MS).toISOString();
    for (let index = 0; index < 120; index++) {
      await seed(persisted(`done-${String(index).padStart(3, "0")}`, {
        status: "completed", context_id: "idle-ctx", created_at: old, finished_at: old,
      }));
    }
    await seed(persisted("old-but-running", { context_id: "running-ctx", created_at: old }));
    await seed(persisted("recent", { status: "completed", context_id: "recent-ctx", finished_at: new Date(now - 1_000).toISOString() }));
    const scan = await store.collectActiveContexts({ now, windowMs: DAY_MS });
    expect(scan).toEqual({ contextIds: new Set(["running-ctx", "recent-ctx"]), complete: true });
    // One unreadable record makes the answer incomplete: the caller then prunes no context's plan as expired.
    await mkdir(store.getJobDir("broken"), { recursive: true });
    await writeFile(join(store.getJobDir("broken"), "meta.json"), "{not json");
    await expect(store.collectActiveContexts({ now, windowMs: DAY_MS })).resolves.toMatchObject({ complete: false });
    const aborted = new AbortController();
    aborted.abort();
    await expect(store.collectActiveContexts({ now, windowMs: DAY_MS, signal: aborted.signal })).resolves.toMatchObject({ complete: false });
  });

  it.runIf(process.platform === "linux")("finds a live process carrying the job marker with the real probe, so such a job is never reconciled", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore", env: { ...process.env, ORCH_JOB_ID: "marked-job" } });
    try {
      await once(child, "spawn");
      // The production scan: hidden processes of this user (systemd --user, ssh) that started before the jobs prove nothing about
      // them, so both jobs keep a definite answer (M14).
      const createdAt = Date.now();
      const marked = await DEFAULT_ORPHAN_PROBE.markedPids(
        ["marked-job", "unmarked-job"], new Map(), new Map([["marked-job", createdAt], ["unmarked-job", createdAt]]),
      );
      expect(marked?.get("marked-job")).toContain(child.pid);
      expect(marked?.get("unmarked-job")).toEqual([]);
      await seed(persisted("marked-job", { owner: { pid: await deadProcessId(), host_id: currentHostId() } }));
      await expect(store.reconcileOrphanedJobs({ force: true })).resolves.toEqual([]);
    } finally {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  });

  it("is reconciled by a telemetry read with the real process probe", async () => {
    await seed(persisted("telemetry-orphan", { owner: { pid: await deadProcessId(), host_id: currentHostId() } }));
    await collectRuns({ runsDir: join(root, "runs") });
    expect((await meta("telemetry-orphan")).status).toBe(process.platform === "win32" ? "running" : "failed");
  });
});

describe("PlanLedger: plans of active contexts and interrupted nodes", () => {
  let root: string;
  let ledger: PlanLedger;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-p1a-plans-"));
    ledger = new PlanLedger(join(root, "plans"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function savePlan(contextId: string | undefined, expiresAt = new Date(Date.now() - 1).toISOString()) {
    const config = new ConfigManager({ userPath: join(root, "__none__.toml") }).load();
    const record = buildPersistedPlanRecord(
      buildPlanPreview({ config, subtasks: [{ id: "work", title: "Work", task_type: "review" }] }),
      { ...(contextId !== undefined ? { context_id: contextId } : {}), expires_at: expiresAt },
    );
    await ledger.savePlan(record);
    return record;
  }

  it("keeps an expired plan whose context_id still has recent jobs, and prunes it once the context is idle", async () => {
    await savePlan("ctx-1");
    const prune = (activeContextIds?: ReadonlySet<string>) =>
      ledger.pruneOldPlans({ retentionDays: 7, maxTotalBytes: 0, contextScanComplete: true, ...(activeContextIds ? { activeContextIds } : {}) });
    await expect(prune(new Set(["ctx-1"]))).resolves.toMatchObject({ removed: 0 });
    await expect(prune(new Set(["other"]))).resolves.toMatchObject({ removed: 1 });
  });

  it("never judges a context idle on an incomplete scan, but still prunes an expired plan without context (M19)", async () => {
    await savePlan("ctx-unknown");
    await savePlan(undefined);
    const prune = (contextScanComplete: boolean) =>
      ledger.pruneOldPlans({ retentionDays: 7, maxTotalBytes: 0, activeContextIds: new Set(), contextScanComplete });
    await expect(prune(false)).resolves.toMatchObject({ removed: 1 });
    expect((await ledger.listPlans()).map((plan) => plan.context_id)).toEqual(["ctx-unknown"]);
    await expect(prune(true)).resolves.toMatchObject({ removed: 1 });
  });

  it("marks the node of an interrupted job failed once, and never overwrites a newer attempt (M18)", async () => {
    const plan = await savePlan("ctx");
    await ledger.updateNode(plan.plan_id, "work", { latest_job_id: "job-1", job_ids: ["job-1"], status: "running" });
    const interrupted = { job_id: "job-1", status: "failed" as const, plan_id: plan.plan_id, subtask_id: "work", finished_at: new Date().toISOString() };
    await expect(ledger.reconcileInterruptedJob(interrupted)).resolves.toBe(true);
    expect((await ledger.loadPlan(plan.plan_id))?.nodes.work.state.status).toBe("failed");
    await expect(ledger.reconcileInterruptedJob(interrupted)).resolves.toBe(false); // idempotent
    // A retry started meanwhile: the old attempt's reconciliation never touches it.
    await ledger.updateNode(plan.plan_id, "work", { latest_job_id: "job-2", job_ids: ["job-1", "job-2"], status: "running" });
    await expect(ledger.reconcileInterruptedJob(interrupted)).resolves.toBe(false);
    expect((await ledger.loadPlan(plan.plan_id))?.nodes.work.state).toMatchObject({ latest_job_id: "job-2", status: "running" });
    // Unknown plans, subtasks and non-failed records are ignored.
    await expect(ledger.reconcileInterruptedJob({ ...interrupted, plan_id: "missing" })).resolves.toBe(false);
    await expect(ledger.reconcileInterruptedJob({ ...interrupted, subtask_id: "nope" })).resolves.toBe(false);
    await expect(ledger.reconcileInterruptedJob({ ...interrupted, job_id: "job-2", status: "running" })).resolves.toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A1: owned-file manifest outside Git
// ---------------------------------------------------------------------------------------------------------------------

describe("non-git owned-file manifest", () => {
  let root: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-p1a-manifest-")));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("takes argument and redirection words of every command, never the executable, options, URLs, variables or globs (M3)", () => {
    expect(pathCandidatesOf("Bash", "bash -lc 'sed -i s/a/b/ src/a.ts && cat > out/report.md'")).toEqual(["s/a/b/", "src/a.ts", "out/report.md"]);
    expect(pathCandidatesOf("Bash", "curl https://example.invalid/x.json -o --flag $HOME/x .. ./ *.ts ~/x")).toEqual([]);
    expect(pathCandidatesOf("Edit", "notes.txt")).toEqual(["notes.txt"]);
    expect(pathCandidatesOf("Bash", undefined)).toEqual([]);
  });

  it("keeps dotless names and quoted paths, and resolves relative words against the leading cd (M3)", () => {
    expect(pathCandidatesOf("Bash", "echo > README && touch Makefile LICENSE")).toEqual(["README", "Makefile", "LICENSE"]);
    expect(pathCandidatesOf("Bash", "cd sub && cat > 'my notes.txt'")).toEqual([join("sub", "my notes.txt")]);
    expect(pathCandidatesOf("Bash", "bash -lc 'cd pkg && cd lib && echo > index'")).toEqual([join("pkg", "lib", "index")]);
    expect(pathCandidatesOf("Bash", "cd /abs/dir && echo > out")).toEqual([join("/abs/dir", "out")]);
    // An unknowable cd target keeps only absolute words: a relative word could name any file.
    expect(pathCandidatesOf("Bash", "cd $WORK && echo > out /tmp/abs.txt")).toEqual(["/tmp/abs.txt"]);
  });

  it("follows a cd anywhere in the command list, undoes a subshell's cd, and drops what it cannot know (M3)", () => {
    expect(pathCandidatesOf("Bash", "pwd; cd sub && printf x > README")).toEqual([join("sub", "x"), join("sub", "README")]);
    expect(pathCandidatesOf("Bash", "echo > top; cd a; echo > mid && cd ../b && echo > low"))
      .toEqual(["top", join("a", "mid"), join("b", "low")]);
    expect(pathCandidatesOf("Bash", "(cd sub && echo > inner) && echo > outer")).toEqual([join("sub", "inner"), "outer"]);
    // A cd operand is never a candidate itself.
    expect(pathCandidatesOf("Bash", "ls; cd -P sub && touch a")).toEqual([join("sub", "a")]);
    // Conditional, loop, and case directory changes leave the subsequent base directory uncertain, so relative words are omitted (M3/M7).
    expect(pathCandidatesOf("Bash", "if true; then cd src; fi; printf x > README")).toEqual([]);
    expect(pathCandidatesOf("Bash", "case done in (a) :;; (other) cd src; :;; esac; touch README /abs/x")).toEqual(["/abs/x"]);
    expect(pathCandidatesOf("Bash", "for done in a b; do cd src; done; touch README /abs/x")).toEqual(["/abs/x"]);
    expect(pathCandidatesOf("Bash", "for x in do done; do cd src; done; touch README /abs/x")).toEqual(["/abs/x"]);
    expect(pathCandidatesOf("Bash", "while false; do cd src; done; touch README /abs/x")).toEqual(["/abs/x"]);
    // A cd whose effect is unknown afterwards (`||`, a pipe, background, pushd, an unknown target) keeps only absolute words.
    for (const command of [
      "ls; cd sub || exit 1; echo > f /abs/x", "ls; cd sub | cat; echo > f /abs/x", "ls; pushd sub; echo > f /abs/x",
      "ls; cd \"$DIR\"; echo > f /abs/x", "ls; cd ~/x; echo > f /abs/x", "ls; cd; echo > f /abs/x",
    ]) {
      expect(pathCandidatesOf("Bash", command)).toEqual(["/abs/x"]);
    }
  });

  it("returns no evidence once the pinned cwd was replaced by another ordinary directory of the same name (M1)", async () => {
    const cwd = join(root, "work");
    await mkdir(cwd);
    await writeFile(join(cwd, "a.txt"), "a");
    const pinned = await directoryIdentity(cwd);
    expect(pinned).toBeDefined();
    await expect(ownedManifestStates(cwd, ["a.txt"], undefined, pinned).then((states) => states?.size)).resolves.toBe(1);
    await rename(cwd, join(root, "moved"));
    await mkdir(cwd);
    await writeFile(join(cwd, "a.txt"), "replacement");
    await expect(ownedManifestStates(cwd, ["a.txt"], undefined, pinned)).resolves.toBeUndefined();
    // Negative control: by its path alone the replacement is indistinguishable.
    await expect(ownedManifestStates(cwd, ["a.txt"]).then((states) => states?.size)).resolves.toBe(1);
    await expect(directoryIdentity(join(root, "missing"))).resolves.toBeUndefined();
  });

  it("applies the declared scope to a candidate before any file is read, and keys it relative to the pinned root (M3)", () => {
    expect(ownedPathKey(root, "src/a.ts", ["src/**"])).toBe("src/a.ts");
    expect(ownedPathKey(root, join(root, "src", "b.ts"), ["src/**"])).toBe("src/b.ts");
    expect(ownedPathKey(root, "docs/x.md", ["src/**"])).toBeUndefined();
    expect(ownedPathKey(root, "../escape.txt")).toBeUndefined();
    expect(ownedPathKey(root, root)).toBeUndefined();
    expect(ownedPathKey(root, "/etc/passwd")).toBeUndefined();
  });

  it("keeps only files strictly inside the pinned cwd, never through links, and records a missing path as absent (M1)", async () => {
    const cwd = join(root, "work");
    const outside = join(root, "outside");
    await mkdir(join(cwd, "sub"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(cwd, "sub", "a.txt"), "a");
    await writeFile(join(outside, "secret.txt"), "s");
    await symlink(outside, join(cwd, "linked"));
    const states = await ownedManifestStates(cwd, ["sub/a.txt", "../outside/secret.txt", join(outside, "secret.txt"), "linked/secret.txt", "missing.txt", "sub"]);
    expect(states).toBeDefined();
    expect([...states!.keys()].sort()).toEqual(["missing.txt", "sub/a.txt"]);
    expect(states!.get("missing.txt")).toEqual({ signature: "absent" });
  });

  it("returns no evidence at all once the pinned root itself was swapped for a link (M1)", async () => {
    const cwd = join(root, "work");
    const decoy = join(root, "decoy");
    await mkdir(cwd);
    await mkdir(decoy);
    await writeFile(join(cwd, "a.txt"), "a");
    await writeFile(join(decoy, "a.txt"), "decoy content");
    await expect(ownedManifestStates(cwd, ["a.txt"]).then((states) => states?.size)).resolves.toBe(1);
    await rename(cwd, join(root, "moved"));
    await symlink(decoy, cwd);
    await expect(ownedManifestStates(cwd, ["a.txt"])).resolves.toBeUndefined();
  });

  it("identifies a file swapped for a link by the link itself, never by the target's content (M1)", async () => {
    const cwd = join(root, "work");
    await mkdir(cwd);
    await writeFile(join(cwd, "a.txt"), "same");
    await writeFile(join(root, "target.txt"), "same");
    const before = (await ownedManifestStates(cwd, ["a.txt"]))!.get("a.txt")!;
    await rm(join(cwd, "a.txt"));
    await symlink(join(root, "target.txt"), join(cwd, "a.txt"));
    const after = (await ownedManifestStates(cwd, ["a.txt"]))!.get("a.txt")!;
    expect(after.signature).not.toBe(before.signature);
  });

  it("bounds the manifest", async () => {
    await writeFile(join(root, "f.txt"), "x");
    const many = Array.from({ length: 1_000 }, (_unused, index) => (index === 999 ? "f.txt" : `missing-${index}.txt`));
    const states = await ownedManifestStates(root, many);
    expect(states!.size).toBe(256);
    expect(states!.has("f.txt")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Runner: probes, stall veto, polling watchdog, role, owner, overload
// ---------------------------------------------------------------------------------------------------------------------

const IDLE_SCRIPT = "setInterval(() => {}, 1_000)";
const OK_SCRIPT = 'console.log(JSON.stringify("done"))';
const TOOL_THEN_IDLE = 'console.log(JSON.stringify("TOOL")); setInterval(() => {}, 1_000)';
const OVERLOAD_SCRIPT = 'setTimeout(() => { process.stderr.write("Error: 529 overloaded\\n"); process.exit(1); }, 600)';
/** A prompt containing this marker is run as a buffered CLI (its parser sees nothing until the end). */
const BUFFERED_MARKER = "/*BUFFERED*/";
const GIT_IDENTITY = ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT_IDENTITY, ...args], { cwd, encoding: "utf8" });
}

type ToolLifecycleState = { seen: number; open: Map<number, { tool: string; target?: string }>; events: number };

type RunnerInternals = {
  noteAction(state: unknown, event: NormalizedActionEvent): void;
  handleStall(state: unknown, signal: StuckSignalResult, mode: string, reported: Set<string>, warnings: string[]): void;
  extensionVetoed(state: unknown, now: number, warnings: string[]): boolean;
  clearJobTimers(state: unknown): void;
  probeWriteProgress(state: unknown, worktree: () => undefined, cwd: () => string, gitTopLevel: string | undefined, epoch: number): Promise<void>;
  observeToolLifecycle(state: unknown, parser: AdapterStreamParser): void;
  seedObservedPaths(state: unknown): void;
  notePathCandidates(state: unknown, tool: string, target: string | undefined): void;
  overloadSiblingSafeToReroute(state: unknown, job: JobRecord, error: StructuredError): Promise<boolean>;
  isPreExecution(state: unknown): boolean;
  admitUnderWorktreeGcLease(state: unknown, worktreePath: string): Promise<void>;
  releaseOverloadHold(key: string): void;
  overloadHolds: Map<string, number>;
  startupReconcile: Promise<string[]>;
};

type FakeState = {
  record: JobRecord;
  changeSeq: number;
  outputBytes: number;
  abort: AbortController;
  deadline?: { canProbeForExtension(): boolean };
  writeProbe?: () => Promise<void>;
  lastProductiveAt?: number;
  activeStall?: { at: number; okActionsSince: number };
  polling?: { openCalls?: Map<number, number>; openCall?: number; openSince?: number; reported: boolean };
  pollingTimer?: ReturnType<typeof setTimeout>;
  shellProbeTimer?: ReturnType<typeof setTimeout>;
  observedPaths?: Set<string>;
  progressFiles?: Map<string, unknown>;
  progressProbedAt?: number;
  probeEpoch?: number;
  pinnedRealCwd?: string;
  stuckDetection?: "off" | "warn" | "terminate";
  toolLifecycle?: ToolLifecycleState;
  commandTimings?: CommandTimingCollector;
  stop?: unknown;
};

/** A streaming parser whose live counters and bounded tool trail the test drives directly. */
function scriptedParser(options: { drainsActions?: boolean } = {}) {
  const trail: ProgressToolStep[] = [];
  let events = 0;
  const parser: AdapterStreamParser = {
    pushLine() {},
    finish: () => ({ ok: true, summary: "done" }),
    liveProgress: () => ({ turns: 0, tool_calls: trail.length, ...(trail.length ? { last_tool: trail[trail.length - 1] } : {}) }),
    progressEvents: () => events,
    checkpoint: () => ({ tool_trail: trail.slice(-40), turns: 0 }),
    ...(options.drainsActions ? { drainActionEvents: () => [] } : {}),
  };
  return {
    parser,
    /** One parser line that started these calls. */
    start(...steps: Array<Pick<ProgressToolStep, "tool" | "target">>) {
      for (const step of steps) trail.push({ ...step, status: "started" });
      events += 1;
    },
    /** One parser line that ended the call with this 1-based ordinal. */
    end(ordinal: number, status: "ok" | "error" = "ok") {
      trail[ordinal - 1] = { ...trail[ordinal - 1], status };
      events += 1;
    },
  };
}

describe("runner runtime fixes", () => {
  let root: string;
  let runner: OrchestratorRunner;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-p1a-runner-")));
    const configPath = join(root, "override.toml");
    await writeFile(configPath, "[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 20\ndefault_harness_concurrency = 2\nmax_queue_size = 1\n");
    const stock = new ClaudeAdapter();
    // M24: the fixture declares the stock adapter's envelopes, so it satisfies the full CliAdapter contract.
    const adapter: CliAdapter = {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      executionEnvelopes: stock.executionEnvelopes,
      ecosystemEnvelopes: stock.ecosystemEnvelopes,
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        const outputMode = input.prompt.includes(BUFFERED_MARKER) ? "buffered" as const : "streaming" as const;
        return { command: process.execPath, args: ["-e", input.prompt], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode };
      },
      createStreamParser() {
        let tools = 0;
        return {
          pushLine(line) { if (line.includes("TOOL")) tools += 1; },
          finish(input) {
            if (input.exitCode) return classifiedFailure("Mock", input, undefined, "NON_ZERO_EXIT");
            return { ok: true, summary: "done" };
          },
          checkpoint: () => ({ tool_trail: Array.from({ length: tools }, () => ({ tool: "Bash", status: "started" as const })), turns: 0 }),
          liveProgress: () => ({ turns: 0, tool_calls: tools, ...(tools > 0 ? { last_tool: { tool: "Bash", status: "started" as const } } : {}) }),
        };
      },
    };
    runner = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: { get: () => adapter, async probeHarness() { throw new Error("No live probe expected"); } },
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"),
      allowedCwdRoots: [root],
      env: {},
      terminateGraceMs: 80,
      cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
  });

  afterEach(async () => {
    try {
      await runner.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const internals = () => runner as unknown as RunnerInternals;
  const base = (): RunJobRequest => ({ cwd: root, prompt: OK_SCRIPT, model: "claude-sonnet", mode: "readonly" });
  const canProbe = { canProbeForExtension: () => true };

  function fakeState(patch: Partial<FakeState> = {}): FakeState {
    return {
      record: persisted("fake-job", { mode: "write", status: "running", version: 1, warnings: [] }),
      changeSeq: 0, outputBytes: 0, abort: new AbortController(), deadline: canProbe, ...patch,
    };
  }

  async function waitFor(jobId: string, done: (job: JobRecord) => boolean, timeoutMs = 8_000): Promise<JobRecord> {
    const deadline = performance.now() + timeoutMs;
    let current = runner.getJob(jobId)!;
    while (!done(current)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`Job ${jobId} stayed ${current.status}`);
      [current] = await runner.waitForStatus({ jobIds: [jobId], sinceVersion: current.version, waitMs: remaining });
    }
    return current;
  }

  const ok = (tool: string, target?: string): NormalizedActionEvent => ({ tool, ...(target ? { target } : {}), outcomeStatus: "ok" });

  // ----- shell probes and their gating (M5) -----

  it("runs one shell-triggered write probe at once and coalesces a burst into one deferred probe", () => {
    const writeProbe = vi.fn(async () => undefined);
    const state = fakeState({ writeProbe });
    internals().noteAction(state, ok("Bash", "sed -i s/a/b/ a.txt"));
    expect(writeProbe).toHaveBeenCalledTimes(1);
    internals().noteAction(state, ok("Bash", "npm test"));
    internals().noteAction(state, ok("Bash", "npm run build"));
    expect(writeProbe).toHaveBeenCalledTimes(1);
    expect(state.shellProbeTimer).toBeDefined();
    // A failed shell command or a non-shell tool never probes.
    internals().noteAction(state, { tool: "Bash", target: "false", outcomeStatus: "error" });
    internals().noteAction(state, ok("Read", "a.txt"));
    expect(writeProbe).toHaveBeenCalledTimes(1);
    internals().clearJobTimers(state);
    expect(state.shellProbeTimer).toBeUndefined();
  });

  it("runs no shell-triggered probe once no probe could earn an extension (M5)", () => {
    const writeProbe = vi.fn(async () => undefined);
    const state = fakeState({ writeProbe, deadline: { canProbeForExtension: () => false } });
    internals().noteAction(state, ok("Bash", "sed -i s/a/b/ a.txt"));
    expect(writeProbe).not.toHaveBeenCalled();
    expect(state.shellProbeTimer).toBeUndefined();
  });

  it("discards a probe of a retired generation, so a late baseline never lands after the CLI edited files (M5)", async () => {
    const cwd = join(root, "plain");
    await mkdir(cwd);
    await writeFile(join(cwd, "a.txt"), "before");
    const state = fakeState({ pinnedRealCwd: cwd, observedPaths: new Set(["a.txt"]), probeEpoch: 1 });
    await internals().probeWriteProgress(state, () => undefined, () => cwd, undefined, 0);
    expect(state.progressFiles).toBeUndefined();
    await internals().probeWriteProgress(state, () => undefined, () => cwd, undefined, 1);
    expect(state.progressFiles?.has("a.txt")).toBe(true);
  });

  // ----- non-git manifest probes (M1, M2, M3) -----

  it("credits outside Git only a path whose baseline was established before the change (M2)", async () => {
    const cwd = join(root, "plain");
    await mkdir(cwd);
    await writeFile(join(cwd, "old.txt"), "old");
    const past = new Date(Date.now() - DAY_MS);
    await utimes(join(cwd, "old.txt"), past, past);
    const state = fakeState({ pinnedRealCwd: cwd, observedPaths: new Set(["old.txt"]) });
    const probe = () => internals().probeWriteProgress(state, () => undefined, () => cwd, undefined, 0);
    await probe(); // the baseline
    expect(state.lastProductiveAt).toBeUndefined();
    // A file the job wrote BEFORE the manifest knew it has no baseline: its fresh mtime proves nothing about when it changed.
    await writeFile(join(cwd, "unseen.txt"), "fresh");
    state.observedPaths!.add("unseen.txt");
    await probe();
    expect(state.lastProductiveAt).toBeUndefined();
    // Once known, a real change of it is progress; an unchanged probe is not.
    await writeFile(join(cwd, "unseen.txt"), "changed");
    await probe();
    expect(state.lastProductiveAt).toBeDefined();
    const first = state.lastProductiveAt!;
    await probe();
    expect(state.lastProductiveAt).toBe(first);
    // An edit of a tracked path is progress as well.
    await writeFile(join(cwd, "old.txt"), "changed");
    await probe();
    expect(state.lastProductiveAt!).toBeGreaterThanOrEqual(first);
  });

  it("credits creating a declared scope path, whose absence was the baseline (M2, M3)", async () => {
    const cwd = join(root, "plain");
    await mkdir(cwd);
    const record = persisted("scoped", { mode: "write", status: "running", version: 1, warnings: [], scope: ["out/report.md", "src/**"] });
    const state = fakeState({ record, pinnedRealCwd: cwd });
    internals().seedObservedPaths(state);
    expect([...state.observedPaths!]).toEqual(["out/report.md"]); // globs are no literal path
    const probe = () => internals().probeWriteProgress(state, () => undefined, () => cwd, undefined, 0);
    await probe();
    expect(state.progressFiles?.get("out/report.md")).toEqual({ signature: "absent" });
    await mkdir(join(cwd, "out"));
    await writeFile(join(cwd, "out", "report.md"), "# Report\n");
    await probe();
    expect(state.lastProductiveAt).toBeDefined();
  });

  it("drops out-of-scope candidates before they take a manifest slot (M3)", () => {
    const record = persisted("scoped", { mode: "write", status: "running", version: 1, warnings: [], scope: ["src/**"] });
    const state = fakeState({ record, pinnedRealCwd: root });
    internals().notePathCandidates(state, "Bash", "cd src && echo > a.ts && echo > ../docs/b.md && touch /etc/hosts");
    expect([...state.observedPaths!]).toEqual(["src/a.ts"]);
    // A readonly job or a job without a pinned root keeps no manifest at all.
    const readonlyState = fakeState({ record: persisted("ro", { mode: "readonly" }), pinnedRealCwd: root });
    internals().notePathCandidates(readonlyState, "Bash", "echo > a.ts");
    expect(readonlyState.observedPaths).toBeUndefined();
  });

  it("reads the manifest from the pinned root, never from a cwd re-derived later, and finds nothing once the root was swapped (M1)", async () => {
    const cwd = join(root, "plain");
    const decoy = join(root, "decoy");
    await mkdir(cwd);
    await mkdir(decoy);
    await writeFile(join(cwd, "a.txt"), "a");
    await writeFile(join(decoy, "a.txt"), "decoy");
    const state = fakeState({ pinnedRealCwd: cwd, observedPaths: new Set(["a.txt"]) });
    await internals().probeWriteProgress(state, () => undefined, () => decoy, undefined, 0);
    const baseline = state.progressFiles;
    expect(baseline?.has("a.txt")).toBe(true);
    await rename(cwd, join(root, "moved"));
    await symlink(decoy, cwd);
    await internals().probeWriteProgress(state, () => undefined, () => cwd, undefined, 0);
    expect(state.progressFiles).toBe(baseline);
    expect(state.lastProductiveAt).toBeUndefined();
  });

  // ----- adapter-agnostic tool lifecycle (M6, M10, M11) -----

  it("pairs every start of one parser line with its own end, and times each call from its own start (M10)", () => {
    const scripted = scriptedParser();
    const timings = new CommandTimingCollector(performance.now(), identity);
    const state = fakeState({ record: persisted("lifecycle", { mode: "readonly" }), commandTimings: timings });
    scripted.start({ tool: "Bash", target: "npm test" }, { tool: "Bash", target: "npm test" }, { tool: "Read", target: "a.ts" });
    internals().observeToolLifecycle(state, scripted.parser);
    expect([...state.toolLifecycle!.open.keys()]).toEqual([1, 2, 3]);
    scripted.end(2);
    internals().observeToolLifecycle(state, scripted.parser);
    expect([...state.toolLifecycle!.open.keys()]).toEqual([1, 3]);
    scripted.end(1, "error");
    scripted.end(3);
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.toolLifecycle!.open.size).toBe(0);
    expect(timings.snapshot()).toMatchObject({ "npm test": { count: 2 }, Read: { count: 1 } });
  });

  it("forgets a call that left the bounded trail instead of guessing its end", () => {
    const scripted = scriptedParser();
    const state = fakeState({ record: persisted("lifecycle", { mode: "readonly" }) });
    scripted.start({ tool: "Bash", target: "sleep 600" });
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.polling?.openCall).toBe(1);
    for (let index = 0; index < 45; index++) scripted.start({ tool: "Read", target: `f${index}.ts` });
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.toolLifecycle!.open.has(1)).toBe(false);
    expect(state.polling?.openCall).toBeUndefined();
    internals().clearJobTimers(state);
  });

  it("clears the polling diagnostic when a short sleep completes, so it never reports a stall later (M6)", () => {
    const scripted = scriptedParser();
    const state = fakeState({ record: persisted("poll", { mode: "readonly", status: "running", version: 1, warnings: [] }) });
    scripted.start({ tool: "Bash", target: "bash -lc 'sleep 1'" });
    internals().observeToolLifecycle(state, scripted.parser);
    const since = state.polling!.openSince!;
    expect(state.pollingTimer).toBeDefined();
    expect(internals().extensionVetoed(state, since + 121_000, [])).toBe(true);
    scripted.end(1);
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.polling?.openCall).toBeUndefined();
    expect(state.pollingTimer).toBeUndefined();
    expect(internals().extensionVetoed(state, since + 500_000, [])).toBe(false);
  });

  it("ends the polling veto when real work starts, even while the sleep is still open (M6)", () => {
    const scripted = scriptedParser();
    const state = fakeState();
    scripted.start({ tool: "Bash", target: "sleep 300" });
    internals().observeToolLifecycle(state, scripted.parser);
    const since = state.polling!.openSince!;
    scripted.start({ tool: "Bash", target: "cargo test" });
    internals().observeToolLifecycle(state, scripted.parser);
    expect(internals().extensionVetoed(state, since + 500_000, [])).toBe(false);
    internals().clearJobTimers(state);
  });

  it("keeps the polling veto while a longer polling call is still open after a shorter overlapping one ended (M6)", () => {
    const scripted = scriptedParser();
    const state = fakeState({ record: persisted("overlap", { mode: "readonly", status: "running", version: 1, warnings: [] }) });
    scripted.start({ tool: "Bash", target: "sleep 600" });
    internals().observeToolLifecycle(state, scripted.parser);
    const since = state.polling!.openSince!;
    scripted.start({ tool: "Bash", target: "sleep 1" });
    internals().observeToolLifecycle(state, scripted.parser);
    // The diagnostic follows the earliest open polling call, not the latest one.
    expect(state.polling).toMatchObject({ openCall: 1, openSince: since });
    scripted.end(2);
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.polling).toMatchObject({ openCall: 1, openSince: since });
    expect(state.pollingTimer).toBeDefined();
    expect(internals().extensionVetoed(state, since + 121_000, [])).toBe(true);
    // Only once the long sleep ends too is the job no longer polling.
    scripted.end(1);
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.polling?.openCall).toBeUndefined();
    expect(state.pollingTimer).toBeUndefined();
    expect(internals().extensionVetoed(state, since + 500_000, [])).toBe(false);
  });

  it("moves the polling diagnostic to the remaining call when the earlier one ends first (M6)", () => {
    const scripted = scriptedParser();
    const state = fakeState({ record: persisted("overlap-2", { mode: "readonly", status: "running", version: 1, warnings: [] }) });
    scripted.start({ tool: "Bash", target: "sleep 1" });
    internals().observeToolLifecycle(state, scripted.parser);
    scripted.start({ tool: "Bash", target: "sleep 600" });
    internals().observeToolLifecycle(state, scripted.parser);
    const secondSince = state.polling!.openCalls!.get(2)!;
    scripted.end(1);
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.polling).toMatchObject({ openCall: 2, openSince: secondSince });
    internals().clearJobTimers(state);
  });

  it("times a call first seen already finished by the inter-event fallback, never as 0 ms (M10)", () => {
    const scripted = scriptedParser();
    const timings = new CommandTimingCollector(performance.now() - 5_000, identity);
    const writeProbe = vi.fn(async () => undefined);
    const state = fakeState({ commandTimings: timings, writeProbe });
    scripted.start({ tool: "Bash", target: "npm test" });
    scripted.end(1); // The parser line that reported it carried only its completion.
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.toolLifecycle!.open.size).toBe(0);
    const entry = timings.snapshot()?.["npm test"];
    expect(entry?.count).toBe(1);
    expect(entry!.total_ms).toBeGreaterThan(0);
    // It is still a finished shell command of a write job: the checkout is probed.
    expect(writeProbe).toHaveBeenCalledTimes(1);
    internals().clearJobTimers(state);
  });

  it("credits an edit tool from the lifecycle only for an adapter that reports no finished actions (M11)", () => {
    for (const drainsActions of [false, true]) {
      const scripted = scriptedParser({ drainsActions });
      const writeProbe = vi.fn(async () => undefined);
      const state = fakeState({ writeProbe });
      scripted.start({ tool: "Edit", target: "a.ts" }, { tool: "Bash", target: "sed -i s/a/b/ b.ts" });
      internals().observeToolLifecycle(state, scripted.parser);
      expect(state.lastProductiveAt).toBeUndefined(); // a start alone is no edit
      scripted.end(1);
      scripted.end(2);
      internals().observeToolLifecycle(state, scripted.parser);
      expect(state.lastProductiveAt !== undefined).toBe(!drainsActions);
      // A finished shell command schedules a checkout probe for both kinds of adapter.
      expect(writeProbe).toHaveBeenCalledTimes(1);
      internals().clearJobTimers(state);
    }
  });

  it("lets the lifecycle own timings and shell probes, so a reported action never counts twice (M10, M11)", () => {
    const scripted = scriptedParser({ drainsActions: true });
    const timings = new CommandTimingCollector(performance.now(), identity);
    const writeProbe = vi.fn(async () => undefined);
    const state = fakeState({ writeProbe, commandTimings: timings });
    scripted.start({ tool: "Bash", target: "npm test" });
    internals().observeToolLifecycle(state, scripted.parser);
    scripted.end(1);
    internals().observeToolLifecycle(state, scripted.parser);
    internals().noteAction(state, ok("Bash", "npm test"));
    expect(timings.snapshot()).toMatchObject({ "npm test": { count: 1 } });
    expect(writeProbe).toHaveBeenCalledTimes(1);
    internals().clearJobTimers(state);
  });

  // ----- stall veto, polling watchdog, stuck_detection = "off" (M6, M8) -----

  it("vetoes extensions on a high-confidence stall until verified progress or clean actions clear it", () => {
    const state = fakeState();
    const warnings: string[] = [];
    const signal: StuckSignalResult = { pattern: "repeated_action_outcome", count: 4, summary: "loop", highConfidence: true, detectedAt: new Date().toISOString() };
    internals().handleStall(state, signal, "warn", new Set(), warnings);
    expect(state.stop).toBeUndefined(); // warn mode never kills
    expect(internals().extensionVetoed(state, performance.now(), warnings)).toBe(true);
    internals().noteAction(state, ok("Read", "a.ts"));
    internals().noteAction(state, ok("Read", "b.ts"));
    expect(internals().extensionVetoed(state, performance.now(), warnings)).toBe(true);
    internals().noteAction(state, ok("Read", "c.ts"));
    expect(internals().extensionVetoed(state, performance.now(), warnings)).toBe(false);

    internals().handleStall(state, signal, "warn", new Set(), warnings);
    expect(internals().extensionVetoed(state, performance.now(), warnings)).toBe(true);
    // A write verified by a probe after the stall clears it as well.
    state.lastProductiveAt = performance.now() + 1;
    expect(internals().extensionVetoed(state, performance.now() + 2, warnings)).toBe(false);
  });

  it("does not veto on a low-confidence signal (negative control)", () => {
    const state = fakeState();
    const signal: StuckSignalResult = { pattern: "progressless_monologue", count: 5, summary: "talk", highConfidence: false, detectedAt: new Date().toISOString() };
    internals().handleStall(state, signal, "warn", new Set(), []);
    expect(internals().extensionVetoed(state, performance.now(), [])).toBe(false);
  });

  it("vetoes extensions while an open polling call ran 120s without file progress, and reports it once", () => {
    const state = fakeState({ record: persisted("fake-poll", { mode: "readonly", status: "running", version: 1, warnings: [] }) });
    const start = 10_000;
    state.polling = { openCall: 1, openSince: start, reported: false };
    const warnings: string[] = [];
    expect(internals().extensionVetoed(state, start + 119_999, warnings)).toBe(false);
    expect(internals().extensionVetoed(state, start + 120_000, warnings)).toBe(true);
    expect(internals().extensionVetoed(state, start + 130_000, warnings)).toBe(true);
    expect(warnings.filter((warning) => warning.includes("polling_wait"))).toHaveLength(1);
    expect(state.record.stall_signal).toMatchObject({ pattern: "polling_wait", action: "warn", high_confidence: false });
    // Verified file progress after the polling started lifts the veto.
    state.lastProductiveAt = start + 125_000;
    expect(internals().extensionVetoed(state, start + 130_000, warnings)).toBe(false);
  });

  it("turns every stall diagnostic off with stuck_detection = \"off\" (M8)", () => {
    const state = fakeState({ stuckDetection: "off" });
    const signal: StuckSignalResult = { pattern: "repeated_action_outcome", count: 4, summary: "loop", highConfidence: true, detectedAt: new Date().toISOString() };
    internals().handleStall(state, signal, "off", new Set(), []);
    expect(state.activeStall).toBeUndefined();
    expect(state.stop).toBeUndefined();
    const scripted = scriptedParser();
    scripted.start({ tool: "Bash", target: "sleep 600" });
    internals().observeToolLifecycle(state, scripted.parser);
    expect(state.polling).toBeUndefined();
    expect(state.pollingTimer).toBeUndefined();
    // Even a polling state left over from before can never veto.
    state.polling = { openCall: 1, openSince: 0, reported: false };
    expect(internals().extensionVetoed(state, 10_000_000, [])).toBe(false);
  });

  // ----- role, owner, override reason (M23) -----

  it("stores the canonical role, the caller's spelling and the owning process", async () => {
    const aliased = await runner.run({ ...base(), model: "claude-opus-5-5", role: "blind_judge" });
    expect(aliased).toMatchObject({ role: "judge", role_requested: "blind_judge", owner: { pid: process.pid, host_id: currentHostId() } });
    const canonical = await runner.run({ ...base(), model: "claude-opus-5-5", role: "review" });
    expect(canonical.role).toBe("review");
    expect(canonical.role_requested).toBeUndefined();
    expect(canonical.override_reason).toBeUndefined();
    expect(canonical.selection_source).toBe(aliased.selection_source);
  });

  it("names why a route differs from the plan or the parent, judged on the actual route (M23)", () => {
    const planned = { harness: "claude", model: "a" };
    const parent = persisted("parent", { harness: "claude", model: "a", override_reason: "user_override" });
    const input = {
      planned: undefined as { harness: string; model: string } | undefined, selectionSource: undefined as SelectionSource | undefined,
      inherited: false, reroute: false, parent: undefined as JobRecord | undefined, harnessId: "claude", modelId: "a", callerNamedRoute: false,
    };
    expect(overrideReasonOf(input)).toBeUndefined();
    // A route pinned in the plan (selection_source "override") that the job really runs is no mismatch.
    expect(overrideReasonOf({ ...input, planned, selectionSource: "override" })).toBeUndefined();
    expect(overrideReasonOf({ ...input, planned, selectionSource: "override", callerNamedRoute: true })).toBeUndefined();
    expect(overrideReasonOf({ ...input, planned, modelId: "b", selectionSource: "override", callerNamedRoute: true })).toBe("user_override");
    expect(overrideReasonOf({ ...input, planned, modelId: "b", selectionSource: "catalog_match" })).toBe("plan_mismatch");
    expect(overrideReasonOf({ ...input, planned, modelId: "b", selectionSource: "fallback" })).toBe("fallback_reroute");
    expect(overrideReasonOf({ ...input, planned, modelId: "b", reroute: true, selectionSource: "preset" })).toBe("fallback_reroute");
    expect(overrideReasonOf({ ...input, parent, modelId: "b", callerNamedRoute: true, selectionSource: "override" })).toBe("continuation_model_switch");
    expect(overrideReasonOf({ ...input, parent, inherited: true, selectionSource: "override" })).toBe("user_override");
    expect(overrideReasonOf({ ...input, parent: persisted("plain-parent", { harness: "claude", model: "a" }), inherited: true })).toBeUndefined();
  });

  it("records no override_reason for a plan item that pins the route the job runs on (M23)", async () => {
    const item: StoredPlanItem = {
      id: "work", harness: "claude", model: "claude-sonnet-5-5", effort: "low", mode: "readonly", isolation: "shared",
      selection_source: "override", prompt: OK_SCRIPT,
    };
    runner.savePlan({ plan_id: "pinned", cwd: root, items: [item] });
    const job = await runner.run({ plan_id: "pinned", subtask_id: "work" });
    expect(job.status).toBe("completed");
    expect(job.override_reason).toBeUndefined();
  });

  // ----- PROVIDER_OVERLOADED: streaming-only sibling abort, safe_to_reroute, held pool (M20, M21, M22) -----

  it("holds queued siblings and aborts a streaming pre-execution sibling after a definitive PROVIDER_OVERLOADED (M20, M21)", async () => {
    const sibling = await runner.run({ ...base(), prompt: IDLE_SCRIPT, async: true });
    await waitFor(sibling.job_id, (job) => job.pid !== undefined);
    const overloaded = await runner.run({ ...base(), prompt: OVERLOAD_SCRIPT, async: true });
    const queued = await runner.run({ ...base(), prompt: OK_SCRIPT, async: true });
    expect(runner.getJob(queued.job_id)?.status).toBe("queued");

    expect(await waitFor(overloaded.job_id, (job) => job.status !== "queued" && job.status !== "running"))
      .toMatchObject({ status: "failed", error: { code: "PROVIDER_OVERLOADED" } });
    const aborted = await waitFor(sibling.job_id, (job) => job.status !== "running");
    expect(aborted).toMatchObject({
      status: "failed",
      error: {
        code: "PROVIDER_OVERLOADED", retryable: true, safe_to_reroute: true,
        details: { overload_sibling_abort: true, overloaded_job_id: overloaded.job_id },
      },
    });
    // Both slots are free, but the pool is held: the queue explains why (M22).
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(runner.getJob(queued.job_id)?.status).toBe("queued");
    expect(runner.explainQueue().get(queued.job_id)).toMatchObject({ blocked_by: "provider_overloaded" });
    internals().releaseOverloadHold(JSON.stringify([queued.harness, queued.model]));
    expect(await waitFor(queued.job_id, (job) => job.status === "completed")).toMatchObject({ status: "completed" });
  });

  it("never aborts a buffered sibling, whose parser cannot prove it is still before execution (M20)", async () => {
    const buffered = await runner.run({ ...base(), prompt: `${BUFFERED_MARKER}${IDLE_SCRIPT}`, async: true });
    await waitFor(buffered.job_id, (job) => job.pid !== undefined);
    const overloaded = await runner.run({ ...base(), prompt: OVERLOAD_SCRIPT, async: true });
    await waitFor(overloaded.job_id, (job) => job.status === "failed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(runner.getJob(buffered.job_id)?.status).toBe("running");
    await runner.cancelJob(buffered.job_id);
  });

  it("keeps a sibling that already executed a tool running (negative control)", async () => {
    const busy = await runner.run({ ...base(), prompt: TOOL_THEN_IDLE, async: true });
    await waitFor(busy.job_id, (job) => job.pid !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 200)); // Let the parser see the tool line.
    const overloaded = await runner.run({ ...base(), prompt: OVERLOAD_SCRIPT, async: true });
    await waitFor(overloaded.job_id, (job) => job.status === "failed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(runner.getJob(busy.job_id)?.status).toBe("running");
    await runner.cancelJob(busy.job_id);
  });

  it("never counts a sibling that exited, is finalizing, or whose parser missed a line or failed as before execution (M20)", () => {
    const { parser } = scriptedParser();
    const ready = {
      record: persisted("pre"), child: { exitCode: null, signalCode: null }, outputMode: "streaming", liveParser: parser, livePhase: "executing",
    };
    expect(internals().isPreExecution(ready)).toBe(true);
    expect(internals().isPreExecution({ ...ready, child: { exitCode: 0, signalCode: null } })).toBe(false);
    expect(internals().isPreExecution({ ...ready, child: { exitCode: null, signalCode: "SIGTERM" } })).toBe(false);
    expect(internals().isPreExecution({ ...ready, livePhase: "finalizing" })).toBe(false);
    expect(internals().isPreExecution({ ...ready, parserIncomplete: true })).toBe(false);
  });

  it("persists safe_to_reroute = false for a streaming sibling that runs a tool while it is being stopped (M24)", async () => {
    const lateTool = 'process.on("SIGTERM", () => { console.log(JSON.stringify("TOOL")); process.exit(0); }); setInterval(() => {}, 1_000)';
    const sibling = await runner.run({ ...base(), prompt: lateTool, async: true });
    await waitFor(sibling.job_id, (job) => job.pid !== undefined);
    const overloaded = await runner.run({ ...base(), prompt: OVERLOAD_SCRIPT, async: true });
    await waitFor(overloaded.job_id, (job) => job.status === "failed");
    const stopped = await waitFor(sibling.job_id, (job) => job.status !== "running" && job.status !== "queued");
    expect(stopped).toMatchObject({
      status: "failed", error: { code: "PROVIDER_OVERLOADED", safe_to_reroute: false, details: { overload_sibling_abort: true } },
    });
    const store = new JobStore(join(root, "runs"));
    const deadline = performance.now() + 5_000;
    let stored = await store.readStoredJobMeta(sibling.job_id);
    while (stored?.status !== "failed" && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      stored = await store.readStoredJobMeta(sibling.job_id);
    }
    expect(stored).toMatchObject({ status: "failed", error: { code: "PROVIDER_OVERLOADED", safe_to_reroute: false } });
  });

  it("allows a stopped sibling to reroute only with a confirmed tree end, fully drained output and zero tool calls (M21)", async () => {
    const error = { code: "PROVIDER_OVERLOADED", message: "overloaded", retryable: true } as StructuredError;
    const job = persisted("sibling", { status: "failed" });
    const proven = { termination: Promise.resolve(), treeTerminated: true, drainedToolCalls: 0, record: job };
    const judge = (patch: Record<string, unknown>, record: JobRecord = job) =>
      internals().overloadSiblingSafeToReroute({ ...proven, ...patch }, record, error);
    await expect(judge({})).resolves.toBe(true);
    await expect(judge({ treeTerminated: undefined })).resolves.toBe(false);
    await expect(judge({ terminationError: "EPERM" })).resolves.toBe(false);
    await expect(judge({ drainedToolCalls: undefined })).resolves.toBe(false); // output was cut or not fully parsed
    await expect(judge({ drainedToolCalls: 1 })).resolves.toBe(false);
    await expect(judge({ lastProductiveAt: 1 })).resolves.toBe(false);
    await expect(judge({}, { ...job, progress: { tool_calls: 1 } } as JobRecord)).resolves.toBe(false);
  });

  it("applies the held-pool rule in admission, the queue explanation and the pump alike, and a cleared cooldown releases it (M22)", async () => {
    const overloaded = await runner.run({ ...base(), prompt: OVERLOAD_SCRIPT });
    expect(overloaded).toMatchObject({ status: "failed", error: { code: "PROVIDER_OVERLOADED" } });
    expect(internals().overloadHolds.size).toBe(1);
    // Every slot is free, yet the held job only waits: it counts against max_queue_size = 1, so the next one is refused.
    const held = await runner.run({ ...base(), async: true });
    expect(runner.getJob(held.job_id)?.status).toBe("queued");
    expect(runner.explainQueue().get(held.job_id)).toEqual({ position: 1, blocked_by: "provider_overloaded" });
    await expect(runner.run({ ...base(), async: true })).rejects.toMatchObject({ code: "QUEUE_FULL" });
    // Clearing the harness cooldown clears the hold too, and the pump starts the job at once.
    runner.clearRuntimeDegradations("claude");
    expect(internals().overloadHolds.size).toBe(0);
    expect(await waitFor(held.job_id, (job) => job.status === "completed")).toMatchObject({ status: "completed" });
  });

  // ----- orphan reconciliation at startup and worktree GC (M12, M13, M17) -----

  it("reconciles a job a dead orchestrator left running at startup", async () => {
    const store = new JobStore(join(root, "runs"));
    const record = persisted("left-running", { owner: { pid: await deadProcessId(), host_id: currentHostId() } });
    await mkdir(store.getJobDir(record.job_id), { recursive: true });
    await store.persistJobMeta(record);
    const fresh = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: join(root, "override.toml") }),
      adapterRegistry: { get: () => { throw new Error("unused"); }, async probeHarness() { throw new Error("unused"); } },
      runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"), allowedCwdRoots: [root], env: {},
    });
    try {
      const reconciled = await (fresh as unknown as RunnerInternals).startupReconcile;
      expect(reconciled).toEqual(process.platform === "win32" ? [] : ["left-running"]);
    } finally {
      await fresh.shutdown();
    }
  });

  it("reconciles an old orphan before pruning, and never prunes an old job a live owner still runs (M17)", async () => {
    const store = new JobStore(join(root, "runs"));
    const old = new Date(Date.now() - 30 * DAY_MS);
    const seedOld = async (record: JobRecord) => {
      await mkdir(store.getJobDir(record.job_id), { recursive: true });
      await store.persistJobMeta(record);
      await utimes(join(store.getJobDir(record.job_id), "meta.json"), old, old);
      await utimes(store.getJobDir(record.job_id), old, old);
    };
    // Old on disk, but created recently: a hidden (non-dumpable) process of this user that started after a job was created could be
    // its descendant, so with such a process on the machine a job created 30 days ago would rightly stay unknown (M14).
    await seedOld(persisted("old-orphan", { owner: { pid: await deadProcessId(), host_id: currentHostId() }, created_at: new Date().toISOString() }));
    await seedOld(persisted("old-live", { owner: { pid: process.ppid, host_id: currentHostId() }, created_at: old.toISOString() }));
    await runner.pruneDiskRuns();
    const entries = await readdir(join(root, "runs"));
    expect(entries).toContain("old-live");
    if (process.platform !== "win32") {
      // Marked failed (and stamped finished now) on this pass, so its logs survive for inspection instead of vanishing with it.
      expect(entries).toContain("old-orphan");
      expect((await store.readStoredJobMeta("old-orphan"))?.status).toBe("failed");
    }
  });

  it("collects an inactive worktree only when every job that used it is old, the store scan is complete and no other collector holds the lease (M12, M13)", async () => {
    const repo = join(root, "source");
    await mkdir(repo);
    git(repo, "init", "-q");
    await writeFile(join(repo, "file.txt"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    const worktreesDir = join(root, "worktrees");
    const locksDir = join(root, "locks");
    const { worktree } = await createWorktree({ ...await validateCwd(repo, []), jobId: "gc-owner", mode: "readonly", worktreesDir, locksDir });
    const store = new JobStore(join(root, "runs"));
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
    const addJob = async (jobId: string, daysAgo: number, cwd: string, patch: Partial<JobRecord> = {}) => {
      await store.initialize(jobId);
      await store.persistJobMeta(persisted(jobId, {
        status: "completed", created_at: at(daysAgo), finished_at: at(daysAgo), cwd, effective_cwd: cwd, ...patch,
      }));
    };
    await addJob("gc-owner", 30, worktree.path, { isolation: "worktree", worktree });
    // A reader that worked inside the checkout yesterday keeps it, although its owner finished 30 days ago.
    await addJob("gc-reader", 1, worktree.path);
    await runner.pruneDiskRuns(now);
    expect(existsSync(worktree.path)).toBe(true);
    // A job directory whose metadata cannot be read might have used it: its last use is unknown, so it is kept (M13).
    await rm(store.getJobDir("gc-reader"), { recursive: true });
    await mkdir(store.getJobDir("gc-unknown"), { recursive: true });
    await writeFile(join(store.getJobDir("gc-unknown"), "meta.json"), "{not json");
    await runner.pruneDiskRuns(now);
    expect(existsSync(worktree.path)).toBe(true);
    // Another live collector holds the lease: this pass removes nothing.
    await rm(store.getJobDir("gc-unknown"), { recursive: true });
    await mkdir(locksDir, { recursive: true });
    const lease = join(await realpath(locksDir), "worktree-gc.lock");
    await writeFile(lease, JSON.stringify({ pid: process.ppid, host_id: currentHostId(), token: "other-collector" }));
    await runner.pruneDiskRuns(now);
    expect(existsSync(worktree.path)).toBe(true);
    // Lease free, only old users left: the clean checkout is collected.
    await rm(lease);
    await runner.pruneDiskRuns(now);
    expect(existsSync(worktree.path)).toBe(false);
  }, 30_000);

  /** A clean worktree of a fresh repository, owned by job `ownerId`. */
  async function cleanWorktree(ownerId: string) {
    const repo = join(root, `source-${ownerId}`);
    await mkdir(repo);
    git(repo, "init", "-q");
    await writeFile(join(repo, "file.txt"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    const { worktree } = await createWorktree({
      ...await validateCwd(repo, []), jobId: ownerId, mode: "readonly", worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"),
    });
    return worktree;
  }

  it("keeps a worktree whose recent reader's record the size cap prunes in the same pass (M12)", async () => {
    const worktree = await cleanWorktree("cap-owner");
    const store = new JobStore(join(root, "runs"));
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
    await store.initialize("cap-owner");
    await store.persistJobMeta(persisted("cap-owner", {
      status: "completed", created_at: at(30), finished_at: at(30), cwd: worktree.path, effective_cwd: worktree.path, isolation: "worktree", worktree,
    }));
    // The owner's run is kept while its checkout exists, and alone it is over the 1 MB cap.
    await writeFile(join(store.getJobDir("cap-owner"), "stdout.log"), "x".repeat(1_536 * 1024));
    await store.initialize("cap-reader");
    await store.persistJobMeta(persisted("cap-reader", {
      status: "completed", created_at: at(1), finished_at: at(1), cwd: worktree.path, effective_cwd: worktree.path,
    }));
    const configPath = join(root, "cap.toml");
    await writeFile(configPath, "[defaults]\nmax_runs_total_mb = 1\nrun_retention_days = 7\n");
    const capped = new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: { get: () => { throw new Error("unused"); }, async probeHarness() { throw new Error("unused"); } },
      runsDir: join(root, "runs"), worktreesDir: join(root, "worktrees"), locksDir: join(root, "locks"), allowedCwdRoots: [root], env: {},
    });
    try {
      await capped.pruneDiskRuns(now);
      // The cap removed the reader's record, yet its use yesterday, read before pruning, keeps the checkout.
      expect(existsSync(store.getJobDir("cap-reader"))).toBe(false);
      expect(existsSync(worktree.path)).toBe(true);
      // A second prune pass at the same clock time must still preserve the checkout via the persisted last-use watermark (M12).
      await capped.pruneDiskRuns(now);
      expect(existsSync(worktree.path)).toBe(true);
    } finally {
      await capped.shutdown();
    }
  }, 30_000);

  it("writes no worktree watermark when a prune removes unrelated runs or the post-prune scan is unavailable (M12)", async () => {
    const worktree = await cleanWorktree("unchanged-owner");
    const store = new JobStore(join(root, "runs"));
    const now = Date.now();
    const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
    await store.initialize("unchanged-owner");
    await store.persistJobMeta(persisted("unchanged-owner", {
      status: "completed", created_at: at(30), finished_at: at(30), cwd: worktree.path, effective_cwd: worktree.path, isolation: "worktree", worktree,
    }));
    await store.initialize("unchanged-reader");
    await store.persistJobMeta(persisted("unchanged-reader", {
      status: "completed", created_at: at(1), finished_at: at(1), cwd: worktree.path, effective_cwd: worktree.path,
    }));
    // An unrelated expired run that pruneOldRuns will remove without touching unchanged-reader.
    await store.initialize("unrelated-expired");
    await store.persistJobMeta(persisted("unrelated-expired", {
      status: "completed", created_at: at(30), finished_at: at(30), cwd: root, effective_cwd: root,
    }));
    const oldDate = new Date(now - 30 * DAY_MS);
    await utimes(join(store.getJobDir("unrelated-expired"), "meta.json"), oldDate, oldDate);
    await utimes(store.getJobDir("unrelated-expired"), oldDate, oldDate);

    const watermark = join(store.getJobDir("unchanged-owner"), "worktree-last-used.json");
    // Pass 1: unrelated-expired is removed, unchanged-reader stays -> watermark must NOT be written.
    await runner.pruneDiskRuns(now);
    expect(existsSync(store.getJobDir("unrelated-expired"))).toBe(false);
    expect(existsSync(watermark)).toBe(false);

    // Pass 2: another unrelated run is pruned, but the post-prune scan returns undefined -> watermark must still NOT be written.
    await store.initialize("unrelated-expired-2");
    await store.persistJobMeta(persisted("unrelated-expired-2", {
      status: "completed", created_at: at(30), finished_at: at(30), cwd: root, effective_cwd: root,
    }));
    await utimes(join(store.getJobDir("unrelated-expired-2"), "meta.json"), oldDate, oldDate);
    await utimes(store.getJobDir("unrelated-expired-2"), oldDate, oldDate);
    const spy = vi.spyOn(runner as unknown as { worktreeLastUse: (days: number, ts: number) => Promise<ReadonlyMap<string, number> | undefined> }, "worktreeLastUse");
    let calls = 0;
    const orig = spy.getMockImplementation();
    spy.mockImplementation(async (days: number, ts: number) => {
      calls += 1;
      if (calls === 2) return undefined;
      return orig ? orig(days, ts) : new Map([["unchanged-owner", now - DAY_MS]]);
    });
    try {
      await runner.pruneDiskRuns(now);
      expect(existsSync(watermark)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it("admits a job into an existing checkout only under the collector's lease, and refuses it once the collector removed it (M13)", async () => {
    const locksDir = join(root, "locks");
    await mkdir(locksDir, { recursive: true });
    const canonicalLocks = await realpath(locksDir);
    const lease = join(canonicalLocks, "worktree-gc.lock");
    const checkout = join(root, "checkout-a");
    await mkdir(checkout);
    const reader = fakeState({ record: persisted("reader-a", { status: "queued", cwd: checkout, effective_cwd: checkout }) });
    let settled = false;
    let admission: Promise<void> | undefined;
    // Another process's collector holds the lease and removes the checkout while this runner tries to admit a reader into it.
    await withOwnedLockFile(lease, canonicalLocks, DEFAULT_ORPHAN_PROBE, async () => {
      admission = internals().admitUnderWorktreeGcLease(reader, checkout).finally(() => { settled = true; });
      admission.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      expect(existsSync(join(root, "runs", "reader-a", "meta.json"))).toBe(false);
      await rm(checkout, { recursive: true });
      return true;
    });
    await expect(admission).rejects.toMatchObject({ code: "WORKTREE_ERROR" });
    expect(existsSync(join(root, "runs", "reader-a", "meta.json"))).toBe(false);
  });

  it("lets a collector that runs after an admission see the admitted reader and keep the checkout (M13)", async () => {
    const worktree = await cleanWorktree("lease-owner");
    const store = new JobStore(join(root, "runs"));
    const now = Date.now();
    const old = new Date(now - 30 * DAY_MS).toISOString();
    await store.initialize("lease-owner");
    await store.persistJobMeta(persisted("lease-owner", {
      status: "completed", created_at: old, finished_at: old, cwd: worktree.path, effective_cwd: worktree.path, isolation: "worktree", worktree,
    }));
    const reader = fakeState({ record: persisted("lease-reader", { status: "queued", cwd: worktree.path, effective_cwd: worktree.path }) });
    await internals().admitUnderWorktreeGcLease(reader, worktree.path);
    expect((await store.readStoredJobMeta("lease-reader"))?.status).toBe("queued");
    await runner.pruneDiskRuns(now);
    expect(existsSync(worktree.path)).toBe(true);
  }, 30_000);
});
