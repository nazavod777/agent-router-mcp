import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findDescendantPidsByJobMarker, findWindowsDescendants, listDarwinProcessesAsync, parseDarwinPsSnapshot, parsePsEnvironmentListing, parseWindowsProcessListing, resolveWindowsSystemBinary,
  sampleProcessGroupCpuMs, spawnDetached, terminateProcessTree,
} from "../../src/runtime/process-tree.js";

// Spies that delegate to the real functions until a test replaces them, so the default `ps` path can be observed.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile), spawnSync: vi.fn(actual.spawnSync) };
});

interface CapturedExecFile { file: string; args: readonly string[]; options: { env?: NodeJS.ProcessEnv } & Record<string, unknown> }

/** Replaces `execFile` with a stand-in that answers with `stdout` and records how it was called. */
function stubExecFile(stdout: string): CapturedExecFile[] {
  const calls: CapturedExecFile[] = [];
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: CapturedExecFile["options"], callback: (error: Error | null, stdout: string) => void) => {
    calls.push({ file, args, options });
    callback(null, stdout);
    return {};
  }) as unknown as typeof execFile);
  return calls;
}

/** `process.kill` answer for a PID that no longer exists. */
function noSuchProcess(): NodeJS.ErrnoException {
  return Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
}

const IDLE_ARGS = ["-e", "setInterval(() => {}, 1_000)"];

/** A real process table always lists at least one process; an empty snapshot is unusable, not "no survivors". */
const unrelatedProcessTable = (): string => `4,0,${String((BigInt(Date.now()) + 11_644_473_600_000n) * 10_000n)}`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  // Back to the real child_process functions for the next test.
  vi.mocked(execFile).mockReset();
  vi.mocked(spawnSync).mockReset();
});

describe("terminateProcessTree", () => {
  const children: ReturnType<typeof spawnDetached>[] = [];

  function spawnIdle() {
    const child = spawnDetached(process.execPath, IDLE_ARGS, { cwd: process.cwd(), env: process.env });
    children.push(child);
    return child;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const child of children.splice(0)) {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  it("ends a normal process group cleanly with SIGTERM", async () => {
    const child = spawnIdle();
    const pid = child.pid!;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await expect(terminateProcessTree({ pid, jobId: randomUUID(), graceMs: 2_000 })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
    await exited;
    expect(isRunning(pid)).toBe(false);
  });

  it("throws when the group is still alive after SIGKILL instead of reporting success", async () => {
    const child = spawnIdle();
    // Every signal is swallowed, so the group survives both SIGTERM and SIGKILL.
    vi.spyOn(process, "kill").mockImplementation(() => true);
    await expect(terminateProcessTree({ pid: child.pid!, jobId: randomUUID(), graceMs: 0 }))
      .rejects.toThrow(/still alive .*after SIGKILL/);
  }, 10_000);

  describe("on macOS (asynchronous ps snapshot)", () => {
    const FAKE_PGID = 4_242_424;
    const psRow = (pid: number, stat: string, pgid: number, command: string): string => `${pid} ${stat} ${pgid} ${command}`;
    const zombieGroupRow = psRow(FAKE_PGID, "Z", FAKE_PGID, "(node)");
    const marked = (jobId: string): string => `sleep ORCH_JOB_ID=${jobId}`;
    /** A fake `ps` takes a few milliseconds, so every poll ends after the wait deadline it was started for (no early-timer races). */
    const PS_LATENCY_MS = 5;
    const psLatency = (): Promise<void> => new Promise((resolve) => globalThis.setTimeout(resolve, PS_LATENCY_MS));
    const signalCount = (kill: { mock: { calls: unknown[][] } }, pid: number, value: string): number =>
      kill.mock.calls.filter(([target, sent]) => target === pid && sent === value).length;

    it("treats a group holding only an unreaped zombie as gone even though kill(-pgid, 0) still succeeds", async () => {
      // Every signal is swallowed, so signal(-pgid, 0) keeps answering "alive", like an unreaped zombie on macOS.
      vi.spyOn(process, "kill").mockImplementation(() => true);
      const listDarwinProcesses = vi.fn(async () => psRow(FAKE_PGID, "Z+", FAKE_PGID, "(node)"));
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId: randomUUID(), graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(listDarwinProcesses).toHaveBeenCalled();
    });

    it("fails closed when ps is unavailable while the group is still alive", async () => {
      vi.spyOn(process, "kill").mockImplementation(() => true);
      const listDarwinProcesses = vi.fn(async () => undefined);
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId: randomUUID(), graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).rejects.toThrow(/still alive .*after SIGKILL/);
    }, 10_000);

    it("fails closed when the snapshot is garbled and the group is still alive", async () => {
      vi.spyOn(process, "kill").mockImplementation(() => true);
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId: randomUUID(), graceMs: 0, platform: "darwin", listDarwinProcesses: async () => "ps: illegal option",
      })).rejects.toThrow(/still alive .*after SIGKILL/);
    }, 10_000);

    it("keeps waiting while a live member remains and signals a marked escapee exactly once, even with a slow ps", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_001;
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await new Promise((resolve) => globalThis.setTimeout(resolve, 60)); // A slow, but asynchronous, ps.
        if (polls < 3) return [psRow(FAKE_PGID, "S", FAKE_PGID, "node"), psRow(ESCAPEE, "S", 1, marked(jobId))].join("\n");
        return [zombieGroupRow, psRow(ESCAPEE, "Z", 1, "(sleep)")].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 5_000, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(3);
      expect(signalCount(kill, ESCAPEE, "SIGTERM")).toBe(1);
    });

    it("gives a signal delivered on the last poll one more poll to take effect", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_002;
      vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await new Promise((resolve) => globalThis.setTimeout(resolve, 30)); // Outlasts the 0ms wait.
        return [zombieGroupRow, psRow(ESCAPEE, polls === 1 ? "S" : "Z", 1, marked(jobId))].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(2);
    });

    it("checks two successive late escapees, discovered on consecutive polls at the deadline, for exit", async () => {
      const jobId = randomUUID();
      const [FIRST, SECOND] = [777_010, 777_011];
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await psLatency();
        if (polls === 1) return [zombieGroupRow, psRow(FIRST, "S", 1, marked(jobId))].join("\n");
        if (polls === 2) return [zombieGroupRow, psRow(FIRST, "Z", 1, "(sleep)"), psRow(SECOND, "S", 1, marked(jobId))].join("\n");
        return [zombieGroupRow, psRow(FIRST, "Z", 1, "(sleep)"), psRow(SECOND, "Z", 1, "(sleep)")].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(3);
      expect(signalCount(kill, FIRST, "SIGTERM")).toBe(1);
      expect(signalCount(kill, SECOND, "SIGTERM")).toBe(1);
    });

    it("bounds the late rechecks of a phase, then escalates with every escapee still verified live by the SIGKILL-phase snapshot", async () => {
      const jobId = randomUUID();
      const escapees = [777_020, 777_021, 777_022, 777_023];
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      // A new escapee appears on each of the first four polls (all SIGTERM-phase polls: the wait is 0ms), and all of them
      // ignore SIGTERM: the fifth poll (first of SIGKILL) still sees them live and marked; from the sixth on they are zombies.
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await psLatency();
        const rows = escapees.map((pid, index) => (polls <= escapees.length + 1
          ? (index < polls ? psRow(pid, "S", 1, marked(jobId)) : undefined)
          : psRow(pid, "Z", 1, "(sleep)")));
        return [zombieGroupRow, ...rows.filter((row) => row !== undefined)].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      expect(polls).toBe(6); // Four polls in the SIGTERM phase (one plus MAX_LATE_ESCAPEE_RECHECKS), two in SIGKILL.
      for (const pid of escapees) {
        expect(signalCount(kill, pid, "SIGTERM")).toBe(1);
        expect(signalCount(kill, pid, "SIGKILL")).toBe(1);
      }
    });

    it("fails closed without an unverified SIGKILL when ps is unavailable in the SIGKILL phase, and resolves once the tracked escapee exits", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_030;
      const SURVIVING_PROBES = 2;
      let escapeeAlive = true;
      let sigkillSent = false;
      let probesAfterSigkill = 0;
      let listingsAfterSigkill = 0;
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        if (pid === -FAKE_PGID) {
          if (value === 0) throw noSuchProcess(); // The group itself is already gone.
          if (value === "SIGKILL") sigkillSent = true;
          return true;
        }
        if (pid !== ESCAPEE) return true;
        if (value === 0) {
          if (sigkillSent) probesAfterSigkill += 1;
          if (probesAfterSigkill > SURVIVING_PROBES) escapeeAlive = false; // Dies a few polls after the group SIGKILL.
          if (!escapeeAlive) throw noSuchProcess();
        }
        return true;
      }) as typeof process.kill);
      const listDarwinProcesses = async (): Promise<string | undefined> => {
        if (!sigkillSent) return psRow(ESCAPEE, "S", 1, marked(jobId)); // The escapee ignores SIGTERM.
        listingsAfterSigkill += 1;
        return undefined;
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 100, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      expect(signalCount(kill, ESCAPEE, "SIGTERM")).toBe(1);
      expect(signalCount(kill, ESCAPEE, "SIGKILL")).toBe(0); // Never signalled blindly: its identity cannot be verified without ps.
      expect(escapeeAlive).toBe(false); // It was not declared terminated while still answering signal 0.
      expect(listingsAfterSigkill).toBeGreaterThan(1); // Several unavailable listings in a row, not an early "gone".
    });

    it("keeps checking a tracked escapee that lost its job marker instead of reporting success while it is alive", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_031;
      const LIVE_POLLS = 4;
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        if (polls === 1) return [zombieGroupRow, psRow(ESCAPEE, "S", 1, marked(jobId))].join("\n");
        // Still running, but its environment no longer shows the marker (it wiped it, or ps truncated it).
        if (polls <= LIVE_POLLS) return [zombieGroupRow, psRow(ESCAPEE, "S", 1, "sleep 60")].join("\n");
        return [zombieGroupRow, psRow(ESCAPEE, "Z", 1, "(sleep)")].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 5_000, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(LIVE_POLLS + 1); // No early success while the marker-less process was still listed live.
      expect(signalCount(kill, ESCAPEE, "SIGTERM")).toBe(1);
      expect(signalCount(kill, ESCAPEE, "SIGKILL")).toBe(0);
    });

    it("fails with a SIGKILL timeout instead of reporting success while a marker-less tracked escapee stays alive", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_032;
      vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        return [zombieGroupRow, psRow(ESCAPEE, "S", 1, polls === 1 ? marked(jobId) : "sleep 60")].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).rejects.toThrow(/still alive .*after SIGKILL/);
    }, 10_000);

    it("reconciles a tracked escapee that already exited (ESRCH) out of the tracked set without signalling it", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_033;
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        if (pid === ESCAPEE) throw noSuchProcess(); // Exited between the listing and the signal.
        return true;
      }) as typeof process.kill);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        return [zombieGroupRow, psRow(ESCAPEE, "S", 1, marked(jobId))].join("\n"); // A stale row.
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 5_000, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(1);
      expect(signalCount(kill, ESCAPEE, "SIGTERM")).toBe(0);
      expect(signalCount(kill, ESCAPEE, "SIGKILL")).toBe(0);
    });

    it("reconciles a tracked escapee that exits between signal(pid, 0) and signal delivery (delivery-time ESRCH)", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_035;
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        if (pid === ESCAPEE && value !== 0) throw noSuchProcess(); // Alive during probe, gone when the signal is delivered.
        return true;
      }) as typeof process.kill);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        return [zombieGroupRow, psRow(ESCAPEE, "S", 1, marked(jobId))].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(1);
      expect(signalCount(kill, ESCAPEE, "SIGTERM")).toBe(1);
      expect(signalCount(kill, ESCAPEE, "SIGKILL")).toBe(0);
    });

    it("does not spend late-recheck budget on stale rows that fail with delivery-time ESRCH before a real late escapee", async () => {
      const jobId = randomUUID();
      const [STALE, LATE] = [777_070, 777_071];
      let polls = 0;
      let pollsAtGroupSigkill = 0;
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        // Stale PID passes the liveness probe (0) and exits right before signal delivery.
        if (pid === STALE && value !== 0) throw noSuchProcess();
        if (pid === -FAKE_PGID && value === "SIGKILL") pollsAtGroupSigkill = polls;
        return true;
      }) as typeof process.kill);
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await psLatency();
        const liveMember = psRow(FAKE_PGID, "S", FAKE_PGID, "node");
        if (polls === 1) return [liveMember, psRow(STALE, "S", 1, marked(jobId))].join("\n");
        if (polls === 2) return [liveMember, psRow(LATE, "S", 1, marked(jobId))].join("\n");
        return [zombieGroupRow, psRow(LATE, "Z", 1, "(sleep)")].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      expect(pollsAtGroupSigkill).toBe(1); // Delivery-time ESRCH consumed no late recheck.
      expect(signalCount(kill, STALE, "SIGTERM")).toBe(1);
      expect(signalCount(kill, STALE, "SIGKILL")).toBe(0);
      expect(signalCount(kill, LATE, "SIGKILL")).toBe(1);
    });

    it("never sends SIGKILL to a tracked escapee whose PID was reused by an unrelated process without the job marker", async () => {
      const jobId = randomUUID();
      const REUSED = 777_034;
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        if (polls === 1) return [zombieGroupRow, psRow(REUSED, "S", 1, marked(jobId))].join("\n"); // The real escapee, ignoring SIGTERM.
        if (polls <= 4) return [zombieGroupRow, psRow(REUSED, "S", 1, "/usr/bin/unrelated --daemon")].join("\n"); // Reused PID.
        return zombieGroupRow; // The unrelated process finally exits on its own.
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      expect(polls).toBe(5);
      expect(signalCount(kill, REUSED, "SIGTERM")).toBe(1); // Sent while the marker was verified.
      expect(signalCount(kill, REUSED, "SIGKILL")).toBe(0); // Unverified identity: never killed.
    });

    it("does not report success for a positive probe, a zombie group row and a live group row with an empty command column", async () => {
      vi.spyOn(process, "kill").mockImplementation(() => true);
      const LIVE_POLLS = 3;
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        return polls <= LIVE_POLLS ? [zombieGroupRow, `${FAKE_PGID + 1} S ${FAKE_PGID}`].join("\n") : zombieGroupRow;
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId: randomUUID(), graceMs: 5_000, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(LIVE_POLLS + 1);
    });

    it("does not let a stale-only poll at the deadline extend the phase: it escalates at once", async () => {
      const jobId = randomUUID();
      const [STALE, LATE] = [777_050, 777_051];
      let polls = 0;
      let pollsAtGroupSigkill = 0;
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        if (pid === STALE && value === 0) throw noSuchProcess();
        if (pid === -FAKE_PGID && value === "SIGKILL") pollsAtGroupSigkill = polls;
        return true;
      }) as typeof process.kill);
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await psLatency();
        const liveMember = psRow(FAKE_PGID, "S", FAKE_PGID, "node");
        if (polls === 1) return [liveMember, psRow(STALE, "S", 1, marked(jobId))].join("\n"); // Only a stale row.
        if (polls === 2) return [liveMember, psRow(LATE, "S", 1, marked(jobId))].join("\n");
        return [zombieGroupRow, psRow(LATE, "Z", 1, "(sleep)")].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      expect(pollsAtGroupSigkill).toBe(1); // The stale row consumed no recheck.
      expect(signalCount(kill, STALE, "SIGTERM")).toBe(0);
      expect(signalCount(kill, LATE, "SIGTERM")).toBe(0);
      expect(signalCount(kill, LATE, "SIGKILL")).toBe(1);
    });

    it("keeps the full late-recheck budget for real escapees when stale rows (ESRCH) precede them in the same polls", async () => {
      const jobId = randomUUID();
      const stale = [777_060, 777_061, 777_062];
      const real = [777_063, 777_064, 777_065];
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        if (stale.includes(pid) && value === 0) throw noSuchProcess();
        return true;
      }) as typeof process.kill);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        await psLatency();
        // Each stale row exists in one snapshot only: a fresh ps never lists a PID that has exited.
        const rows = stale.filter((_, index) => index + 1 === polls).map((pid) => psRow(pid, "S", 1, marked(jobId)));
        real.forEach((pid, index) => {
          if (index + 1 === polls) rows.push(psRow(pid, "S", 1, marked(jobId)));
          if (index + 1 < polls) rows.push(psRow(pid, "Z", 1, "(sleep)"));
        });
        return [zombieGroupRow, ...rows].join("\n");
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(real.length + 1); // One recheck per real late escapee, three in total (the cap), none lost to stale rows.
      for (const pid of real) expect(signalCount(kill, pid, "SIGTERM")).toBe(1);
      for (const pid of stale) expect(signalCount(kill, pid, "SIGTERM")).toBe(0);
    });

    it("keeps a vanished-looking group live when ps still shows a live member, so a freshly spawned escapee is rechecked", async () => {
      const jobId = randomUUID();
      const ESCAPEE = 777_040;
      const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, value?: string | number) => {
        if (pid === -FAKE_PGID && value === 0) throw noSuchProcess(); // kill(-pgid, 0): no such group any more.
        return true;
      }) as typeof process.kill);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        if (polls === 1) return psRow(FAKE_PGID, "S", FAKE_PGID, "node"); // Conflicts with the failed probe.
        if (polls === 2) return psRow(ESCAPEE, "S", 1, marked(jobId)); // Spawned as the group exited.
        return "  1 Ss 1 /sbin/launchd";
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId, graceMs: 5_000, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(3);
      expect(signalCount(kill, ESCAPEE, "SIGTERM")).toBe(1);
    });

    it("keeps a live unmarked group member live until it becomes a zombie", async () => {
      vi.spyOn(process, "kill").mockImplementation(() => true);
      let polls = 0;
      const listDarwinProcesses = async (): Promise<string> => {
        polls += 1;
        return polls <= 3 ? psRow(FAKE_PGID, "S", FAKE_PGID, "node") : zombieGroupRow;
      };
      await expect(terminateProcessTree({
        pid: FAKE_PGID, jobId: randomUUID(), graceMs: 5_000, platform: "darwin", listDarwinProcesses,
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      expect(polls).toBe(4);
    });

    describe("SIGKILL wait", () => {
      it("uses 2500ms on macOS and never accepts a positive probe backed only by an unrelated row and a malformed target row", async () => {
        vi.spyOn(process, "kill").mockImplementation(() => true);
        // A valid row of another process plus a target-group row that does not parse: no evidence of a zombie-only group.
        const output = ["  1 Ss 1 /sbin/launchd", `${FAKE_PGID} S not-a-pgid node`].join("\n");
        const startedAt = performance.now();
        await expect(terminateProcessTree({
          pid: FAKE_PGID, jobId: randomUUID(), graceMs: 0, platform: "darwin", listDarwinProcesses: async () => output,
        })).rejects.toThrow("Process group 4242424 is still alive 2500ms after SIGKILL.");
        expect(performance.now() - startedAt).toBeGreaterThanOrEqual(2_400);
      }, 10_000);

      it("stays at 1000ms for the POSIX (non-macOS) strategy", async () => {
        vi.spyOn(process, "kill").mockImplementation(() => true);
        const startedAt = performance.now();
        await expect(terminateProcessTree({
          pid: FAKE_PGID, jobId: randomUUID(), graceMs: 0, platform: "linux",
        })).rejects.toThrow("Process group 4242424 is still alive 1000ms after SIGKILL.");
        expect(performance.now() - startedAt).toBeGreaterThanOrEqual(950);
      }, 10_000);
    });

    describe("default ps execution", () => {
      it("terminateProcessTree lists processes through the asynchronous execFile without the job markers and never calls spawnSync", async () => {
        const jobId = randomUUID();
        vi.stubEnv("ORCH_JOB_ID", jobId);
        vi.stubEnv("ORCH_JOB_CHAIN", jobId);
        vi.spyOn(process, "kill").mockImplementation(() => true);
        const calls = stubExecFile(zombieGroupRow);
        try {
          await expect(terminateProcessTree({ pid: FAKE_PGID, jobId, graceMs: 0, platform: "darwin" }))
            .resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
        } finally {
          vi.unstubAllEnvs();
        }
        expect(calls.length).toBeGreaterThan(0);
        expect(calls[0]!.file).toBe("/bin/ps");
        expect(calls[0]!.options.env).not.toHaveProperty("ORCH_JOB_ID");
        expect(calls[0]!.options.env).not.toHaveProperty("ORCH_JOB_CHAIN");
        expect(spawnSync).not.toHaveBeenCalled();
      });
    });
  });

  describe("on Windows", () => {
    const FAKE_TASKKILL_GRACE_MS = 150;

    /** A taskkill stand-in: ends the real child with the signal the test allows, and records every call. */
    function fakeTaskkill(pid: number, endsOn: "graceful" | "forced") {
      const calls: string[][] = [];
      const run = async (args: string[]) => {
        calls.push(args);
        const forced = args.includes("/F");
        if (endsOn === "forced" && !forced) return;
        process.kill(pid, forced ? "SIGKILL" : "SIGTERM");
      };
      return { calls, run };
    }

    function negativeKillCalls(kill: { mock: { calls: unknown[][] } }): unknown[][] {
      return kill.mock.calls.filter(([pid]) => (pid as number) < 0);
    }

    it("ends the tree with taskkill /T and never signals a negative process group", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskkill = fakeTaskkill(pid, "graceful");
      const kill = vi.spyOn(process, "kill");
      await expect(terminateProcessTree({
        pid, jobId: randomUUID(), graceMs: 2_000, platform: "win32", taskkill: taskkill.run,
        spawnedAt: Date.now(), listWindowsProcesses: async () => unrelatedProcessTable(),
      })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
      await exited;
      expect(taskkill.calls).toEqual([["/PID", String(pid), "/T"]]);
      expect(negativeKillCalls(kill)).toEqual([]);
    });

    it("does not trust a graceful taskkill /T that exited 0: a descendant that outlived the root keeps the result unconfirmed", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskkill = fakeTaskkill(pid, "graceful");
      const spawnedAt = Date.now();
      const filetime = String((BigInt(spawnedAt) + 11_644_473_600_000n) * 10_000n);
      const result = await terminateProcessTree({
        pid, jobId: randomUUID(), graceMs: 2_000, platform: "win32", taskkill: async (args) => {
          // The graceful stop ends the root; a console child that ignores the close request lives on.
          if (args.includes("/F")) return;
          await taskkill.run(args);
        },
        spawnedAt, listWindowsProcesses: async () => `9001,${pid},${filetime}`,
      });
      await exited;
      expect(result).toMatchObject({ signalSent: "SIGTERM", terminated: false, reason: expect.stringContaining("9001") });
    });

    it("escalates to taskkill /T /F when the graceful stop leaves the process alive", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskkill = fakeTaskkill(pid, "forced");
      const kill = vi.spyOn(process, "kill");
      await expect(terminateProcessTree({
        pid, jobId: randomUUID(), graceMs: FAKE_TASKKILL_GRACE_MS, platform: "win32", taskkill: taskkill.run, verifyDescendants: false,
      })).resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      await exited;
      expect(taskkill.calls).toEqual([["/PID", String(pid), "/T"], ["/PID", String(pid), "/T", "/F"]]);
      expect(negativeKillCalls(kill)).toEqual([]);
    });

    it("verifies the descendants after a forced /T /F too, and reports an unreadable process table as not terminated", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskkill = fakeTaskkill(pid, "forced");
      const result = await terminateProcessTree({
        pid, jobId: randomUUID(), graceMs: 0, platform: "win32", taskkill: taskkill.run, spawnedAt: Date.now(),
        listWindowsProcesses: async () => undefined,
      });
      await exited;
      expect(result).toMatchObject({ signalSent: "SIGKILL", terminated: false, reason: expect.stringContaining("process table could not be read") });
    });

    it("falls back to signalling the process itself when taskkill is not installed", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const missing = Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" });
      const kill = vi.spyOn(process, "kill");
      await expect(terminateProcessTree({
        pid, jobId: randomUUID(), graceMs: 2_000, platform: "win32", taskkill: () => Promise.reject(missing),
      })).resolves.toMatchObject({
        signalSent: "SIGTERM", terminated: false, reason: expect.stringContaining("taskkill is not available"),
      });
      await exited;
      expect(kill).toHaveBeenCalledWith(pid, "SIGTERM");
      expect(negativeKillCalls(kill)).toEqual([]);
    });

    it("does not claim success when taskkill /T fails and only the parent PID disappeared", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const denied = Object.assign(new Error("taskkill: access denied"), { code: 1 });
      // The parent exits on its own while every tree kill fails: children may still be running.
      const failing = async () => {
        process.kill(pid, "SIGTERM");
        await exited;
        throw denied;
      };
      const result = await terminateProcessTree({ pid, jobId: randomUUID(), graceMs: 2_000, platform: "win32", taskkill: failing });
      expect(result).toMatchObject({ signalSent: "SIGTERM", terminated: false, reason: expect.stringContaining("access denied") });
    });

    it("escalates to /T /F at once, without waiting the grace period, when the graceful taskkill is refused", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const calls: string[][] = [];
      // A headless console program: `taskkill /T` without /F fails immediately (exit code 1).
      const refusing = async (args: string[]) => {
        calls.push(args);
        if (!args.includes("/F")) throw Object.assign(new Error("taskkill: terminate only forcefully"), { code: 1 });
        process.kill(pid, "SIGKILL");
      };
      const started = performance.now();
      await expect(terminateProcessTree({ pid, jobId: randomUUID(), graceMs: 30_000, platform: "win32", taskkill: refusing, verifyDescendants: false }))
        .resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      await exited;
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(calls).toEqual([["/PID", String(pid), "/T"], ["/PID", String(pid), "/T", "/F"]]);
    });

    it("goes straight to taskkill /T /F when the grace period is zero", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskkill = fakeTaskkill(pid, "forced");
      await expect(terminateProcessTree({ pid, jobId: randomUUID(), graceMs: 0, platform: "win32", taskkill: taskkill.run, verifyDescendants: false }))
        .resolves.toEqual({ signalSent: "SIGKILL", terminated: true });
      await exited;
      expect(taskkill.calls).toEqual([["/PID", String(pid), "/T", "/F"]]);
    });

    it("treats exit code 128 (root not found) as an already-gone root and verifies the descendants instead of failing", async () => {
      const child = spawnIdle();
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const notFound = async () => {
        process.kill(pid, "SIGKILL");
        await exited;
        throw Object.assign(new Error("ERROR: The process was not found."), { code: 128 });
      };
      const list = vi.fn(async () => unrelatedProcessTable());
      await expect(terminateProcessTree({
        pid, jobId: randomUUID(), graceMs: 0, platform: "win32", taskkill: notFound, spawnedAt: Date.now(), listWindowsProcesses: list,
      })).resolves.toMatchObject({ terminated: true });
      expect(list).toHaveBeenCalledOnce();
    });

    describe("a root that already exited (a job that finished normally)", () => {
      /** A PID that belonged to a child which has exited and been reaped. */
      async function deadPid(): Promise<number> {
        const child = spawnIdle();
        const exited = new Promise((resolve) => child.once("exit", resolve));
        process.kill(child.pid!, "SIGKILL");
        await exited;
        return child.pid!;
      }

      const FILETIME_NOW = (ms: number) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n);
      const listing = (pid: number, rows: Array<[number, number]>, createdMs: number) =>
        rows.map(([child, parent]) => `${child},${parent},${FILETIME_NOW(createdMs)}`).concat(`${pid + 100000},4,${FILETIME_NOW(createdMs)}`).join("\n");

      it("is terminated: true without running taskkill when no descendant survives", async () => {
        const pid = await deadPid();
        const taskkill = vi.fn(async () => undefined);
        const spawnedAt = Date.now();
        const list = vi.fn(async () => listing(pid, [], spawnedAt));
        await expect(terminateProcessTree({
          pid, jobId: randomUUID(), graceMs: 5_000, platform: "win32", taskkill, spawnedAt, listWindowsProcesses: list,
        })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
        expect(taskkill).not.toHaveBeenCalled();
        expect(list).toHaveBeenCalledOnce();
      });

      it("ends surviving descendants with one taskkill /F /T call, re-checks, and then reports success", async () => {
        const pid = await deadPid();
        const spawnedAt = Date.now();
        const taskkill = vi.fn(async () => undefined);
        const snapshots = [listing(pid, [[9001, pid], [9002, 9001]], spawnedAt), listing(pid, [], spawnedAt)];
        const list = vi.fn(async () => snapshots.shift());
        await expect(terminateProcessTree({
          pid, jobId: randomUUID(), platform: "win32", taskkill, spawnedAt, listWindowsProcesses: list,
        })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
        expect(taskkill).toHaveBeenCalledExactlyOnceWith(["/F", "/T", "/PID", "9001", "/PID", "9002"]);
        expect(list).toHaveBeenCalledTimes(2);
      });

      it("stays fail-closed, naming the survivors, when a descendant outlives taskkill", async () => {
        const pid = await deadPid();
        const spawnedAt = Date.now();
        const stubborn = vi.fn(async () => listing(pid, [[9001, pid]], spawnedAt));
        const result = await terminateProcessTree({
          pid, jobId: randomUUID(), platform: "win32", taskkill: async () => { throw Object.assign(new Error("denied"), { code: 5 }); },
          spawnedAt, listWindowsProcesses: stubborn,
        });
        expect(result).toMatchObject({ terminated: false, reason: expect.stringContaining("9001") });
      });

      it("stays fail-closed when the process table cannot be read", async () => {
        const pid = await deadPid();
        const result = await terminateProcessTree({
          pid, jobId: randomUUID(), platform: "win32", taskkill: vi.fn(), spawnedAt: Date.now(), listWindowsProcesses: async () => undefined,
        });
        expect(result).toMatchObject({ terminated: false, reason: expect.stringContaining("process table could not be read") });
      });

      it("stays fail-closed when the spawn time is unknown, because PID reuse could not be excluded", async () => {
        const pid = await deadPid();
        const list = vi.fn(async () => "");
        const result = await terminateProcessTree({ pid, jobId: randomUUID(), platform: "win32", taskkill: vi.fn(), listWindowsProcesses: list });
        expect(result).toMatchObject({ terminated: false });
        expect(list).not.toHaveBeenCalled();
      });

      it("reports success without any process-table query when verifyDescendants is false (probes)", async () => {
        const pid = await deadPid();
        const taskkill = vi.fn();
        const list = vi.fn(async () => "");
        await expect(terminateProcessTree({
          pid, jobId: randomUUID(), platform: "win32", taskkill, listWindowsProcesses: list, verifyDescendants: false,
        })).resolves.toEqual({ signalSent: "SIGTERM", terminated: true });
        expect(taskkill).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
      });
    });

    it("throws, naming the taskkill failure, when the process survives a forced taskkill", async () => {
      const child = spawnIdle();
      const failure = Object.assign(new Error("taskkill: access denied"), { code: 1 });
      await expect(terminateProcessTree({
        pid: child.pid!, jobId: randomUUID(), graceMs: 0, platform: "win32", taskkill: () => Promise.reject(failure),
      })).rejects.toThrow(/still alive 1000ms after a forced taskkill.*access denied/);
    }, 10_000);
  });

  describe.skipIf(process.platform !== "linux")("job markers", () => {
    function spawnMarked(env: Record<string, string>) {
      const child = spawnDetached(process.execPath, IDLE_ARGS, { cwd: process.cwd(), env: { ...process.env, ...env } });
      children.push(child);
      return child.pid!;
    }

    it("matches a process by ORCH_JOB_ID or by a whole token of ORCH_JOB_CHAIN, never by a substring", () => {
      const outer = `outer-${randomUUID()}`;
      const own = spawnMarked({ ORCH_JOB_ID: outer });
      const nested = spawnMarked({ ORCH_JOB_ID: "inner-a", ORCH_JOB_CHAIN: `${outer},inner-a` });
      const lookalike = spawnMarked({ ORCH_JOB_ID: "inner-b", ORCH_JOB_CHAIN: `${outer}-2,${outer}x,inner-b` });
      const unrelated = spawnMarked({ ORCH_JOB_ID: "inner-c", ORCH_JOB_CHAIN: "other,inner-c" });
      const found = findDescendantPidsByJobMarker(outer);
      expect(found).toEqual(expect.arrayContaining([own, nested]));
      expect(found).not.toContain(lookalike);
      expect(found).not.toContain(unrelated);
      expect(findDescendantPidsByJobMarker("inner-a")).toContain(nested);
    });

    it("reaps an escaped process of a nested orchestrator that only carries the outer job in its chain", async () => {
      const outer = `outer-${randomUUID()}`;
      const root = spawnIdle();
      const escaped = spawnMarked({ ORCH_JOB_ID: "nested-job", ORCH_JOB_CHAIN: `${outer},nested-job` });
      const escapedExit = new Promise((resolve) => children.at(-1)!.once("exit", resolve));
      await terminateProcessTree({ pid: root.pid!, jobId: outer, graceMs: 2_000 });
      await escapedExit;
      expect(isRunning(escaped)).toBe(false);
    });
  });
});

describe("parsePsEnvironmentListing (macOS `ps -eww -o pid=,command=` output)", () => {
  const job = "job-123";
  const listing = [
    `  501 /usr/bin/node -e setTimeout(()=>{},60000) HOME=/Users/me ORCH_JOB_ID=${job} PATH=/usr/bin:/bin`,
    "  502 /usr/bin/node worker.js HOME=/Users/me ORCH_JOB_ID=job-1234 PATH=/usr/bin",
    `  503 /bin/sh -c sleep 60 ORCH_JOB_ID=inner ORCH_JOB_CHAIN=outer,${job},inner`,
    `  504 /bin/sh -c sleep 60 ORCH_JOB_CHAIN=outer,${job}x,inner-${job}`,
    `  505 /usr/bin/grep XORCH_JOB_ID=${job}`,
    `  506 ORCH_JOB_ID=${job}`,
    `\t507 /usr/bin/true ORCH_JOB_ID=${job}`,
    "  not-a-pid ORCH_JOB_ID=job-123",
    "",
  ].join("\n");

  it("returns PIDs whose environment holds the job marker or lists the job in its chain, as whole tokens", () => {
    expect(parsePsEnvironmentListing(listing, job)).toEqual([501, 503, 506, 507]);
  });

  it("skips excluded PIDs and this process", () => {
    const withSelf = `${listing}\n  ${process.pid} node ORCH_JOB_ID=${job}`;
    expect(parsePsEnvironmentListing(withSelf, job, new Set([501, 506]))).toEqual([503, 507]);
  });

  it("returns nothing for empty output or an unknown job", () => {
    expect(parsePsEnvironmentListing("", job)).toEqual([]);
    expect(parsePsEnvironmentListing(listing, "other-job")).toEqual([]);
  });
});

describe("parseDarwinPsSnapshot (macOS `ps -axEww -o pid=,stat=,pgid=,command=` output)", () => {
  const job = "job-123";
  const GROUP = 600;

  it("reports a live member of the process group", () => {
    const output = [`  600 S 600 /usr/bin/node idle.js ORCH_JOB_ID=${job}`, "  1 Ss 1 /sbin/launchd"].join("\n");
    expect(parseDarwinPsSnapshot(output, GROUP, job)).toEqual({
      groupHasLiveMembers: true, groupHasZombieMembers: false, livePids: new Set([600, 1]), markedLivePids: [600],
    });
  });

  it.each(["Z", "Z+", "Zs"])("does not count a zombie (%s) as a live member of the group, but reports it as a zombie member", (stat) => {
    const output = [`  600 ${stat} 600 (node)`, "  1 Ss 1 /sbin/launchd"].join("\n");
    expect(parseDarwinPsSnapshot(output, GROUP, job)).toEqual({
      groupHasLiveMembers: false, groupHasZombieMembers: true, livePids: new Set([1]), markedLivePids: [],
    });
  });

  it("reports live and zombie members of the group side by side, and ignores a zombie of another group", () => {
    const mixed = ["  600 S 600 node", "  601 Z 600 (sleep)"].join("\n");
    expect(parseDarwinPsSnapshot(mixed, GROUP, job)).toEqual({
      groupHasLiveMembers: true, groupHasZombieMembers: true, livePids: new Set([600]), markedLivePids: [],
    });
    expect(parseDarwinPsSnapshot("  700 Z 1 (sleep)", GROUP, job)).toEqual({
      groupHasLiveMembers: false, groupHasZombieMembers: false, livePids: new Set(), markedLivePids: [],
    });
  });

  it("gives no zombie evidence for an unrelated row combined with a malformed row of the group", () => {
    const output = ["  1 Ss 1 /sbin/launchd", `  ${GROUP} Z not-a-pgid (node)`].join("\n");
    expect(parseDarwinPsSnapshot(output, GROUP, job)).toEqual({
      groupHasLiveMembers: false, groupHasZombieMembers: false, livePids: new Set([1]), markedLivePids: [],
    });
  });

  it("counts a live row of the group whose command column is empty or missing", () => {
    for (const output of ["  601 S 600", "  601 S 600 "]) {
      expect(parseDarwinPsSnapshot(output, GROUP, job)).toEqual({
        groupHasLiveMembers: true, groupHasZombieMembers: false, livePids: new Set([601]), markedLivePids: [],
      });
    }
  });

  it("lists live escaped grandchildren that carry ORCH_JOB_ID or the job in ORCH_JOB_CHAIN", () => {
    const output = [
      `  700 S 1 /bin/sleep 60 HOME=/Users/me ORCH_JOB_ID=${job}`,
      `  701 Ss 1 /bin/sh -c sleep ORCH_JOB_ID=inner ORCH_JOB_CHAIN=outer,${job},inner`,
      `  702 S 1 /bin/sleep 60 ORCH_JOB_ID=${job}x`,
      `  703 S 1 /bin/sleep 60 ORCH_JOB_CHAIN=outer,${job}x`,
    ].join("\n");
    expect(parseDarwinPsSnapshot(output, GROUP, job)).toEqual({
      groupHasLiveMembers: false, groupHasZombieMembers: false, livePids: new Set([700, 701, 702, 703]), markedLivePids: [700, 701],
    });
  });

  it("ignores zombie escapees, excluded PIDs and this process", () => {
    const output = [
      `  700 Z 1 (sleep) ORCH_JOB_ID=${job}`,
      `  701 S 1 /bin/sleep ORCH_JOB_ID=${job}`,
      `  702 S 1 /bin/sleep ORCH_JOB_ID=${job}`,
      `  ${process.pid} S 1 node ORCH_JOB_ID=${job}`,
    ].join("\n");
    expect(parseDarwinPsSnapshot(output, GROUP, job, new Set([701]))).toEqual({
      groupHasLiveMembers: false, groupHasZombieMembers: false, livePids: new Set([701, 702, process.pid]), markedLivePids: [702],
    });
  });

  it("returns undefined for empty or garbled output instead of reading it as no live processes", () => {
    expect(parseDarwinPsSnapshot("", GROUP, job)).toBeUndefined();
    expect(parseDarwinPsSnapshot("ps: illegal option -- Q\nusage: ps [-AaCcEefhjlMmrSTvwXx]", GROUP, job)).toBeUndefined();
    expect(parseDarwinPsSnapshot("not-a-pid S 600 cmd\n600 S not-a-pgid cmd", GROUP, job)).toBeUndefined();
  });
});

describe("listDarwinProcessesAsync", () => {
  it("runs ps through the injected asynchronous runner with bounded options and returns its output", async () => {
    const runner = vi.fn(async () => "  1 Ss 1 /sbin/launchd\n");
    await expect(listDarwinProcessesAsync(runner)).resolves.toBe("  1 Ss 1 /sbin/launchd\n");
    expect(runner).toHaveBeenCalledWith("/bin/ps", ["-axEww", "-o", "pid=,stat=,pgid=,command="], expect.objectContaining({
      encoding: "utf8", windowsHide: true, timeout: expect.any(Number), maxBuffer: expect.any(Number),
    }));
  });

  it("does not hand the job markers to ps and resolves undefined when ps fails", async () => {
    vi.stubEnv("ORCH_JOB_ID", "leaky");
    vi.stubEnv("ORCH_JOB_CHAIN", "leaky");
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let result: string | undefined = "not-run";
    try {
      // The runner only records and rejects: assertions on what it captured run after the await, where a failure cannot be swallowed.
      const runner = vi.fn(async (_file: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        capturedEnv = options.env;
        throw new Error("spawn ps ENOENT");
      });
      result = await listDarwinProcessesAsync(runner);
      expect(runner).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(result).toBeUndefined();
    expect(capturedEnv).toBeDefined();
    expect(capturedEnv).not.toHaveProperty("ORCH_JOB_ID");
    expect(capturedEnv).not.toHaveProperty("ORCH_JOB_CHAIN");
  });

  it("uses the asynchronous execFile by default, with the ps arguments and bounded options, and never spawnSync", async () => {
    const stdout = "  1 Ss 1 /sbin/launchd\n";
    const calls = stubExecFile(stdout);
    await expect(listDarwinProcessesAsync()).resolves.toBe(stdout);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe("/bin/ps");
    expect(calls[0]!.args).toEqual(["-axEww", "-o", "pid=,stat=,pgid=,command="]);
    expect(calls[0]!.options).toMatchObject({ encoding: "utf8", windowsHide: true, timeout: expect.any(Number), maxBuffer: expect.any(Number) });
    expect(spawnSync).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== "linux")("sampleProcessGroupCpuMs", () => {
  const BUSY_ARGS = ["-e", "for (;;) {}"];

  it("grows while a process of the group burns CPU and stays flat for an idle group", async () => {
    const busy = spawnDetached(process.execPath, BUSY_ARGS, { cwd: process.cwd(), env: process.env });
    const idle = spawnDetached(process.execPath, IDLE_ARGS, { cwd: process.cwd(), env: process.env });
    try {
      const [busyBefore, idleBefore] = [await sampleProcessGroupCpuMs(busy.pid!), await sampleProcessGroupCpuMs(idle.pid!)];
      await new Promise((resolve) => setTimeout(resolve, 600));
      const [busyAfter, idleAfter] = [await sampleProcessGroupCpuMs(busy.pid!), await sampleProcessGroupCpuMs(idle.pid!)];
      expect(busyAfter! - busyBefore!).toBeGreaterThanOrEqual(300);
      expect(idleAfter! - idleBefore!).toBeLessThan(300);
    } finally {
      for (const child of [busy, idle]) process.kill(-child.pid!, "SIGKILL");
    }
  });

  it("counts CPU of children the group member already waited for", async () => {
    const script = "require('node:child_process').execFileSync(process.execPath, ['-e', 'const end = Date.now() + 600; while (Date.now() < end) {}']);"
      + "console.log('reaped'); setInterval(() => {}, 1_000);";
    const parent = spawnDetached(process.execPath, ["-e", script], { cwd: process.cwd(), env: process.env });
    try {
      await new Promise<void>((resolve) => parent.stdout!.once("data", () => resolve()));
      // The busy child is gone; only the parent's cutime still remembers its CPU.
      expect(await sampleProcessGroupCpuMs(parent.pid!)).toBeGreaterThanOrEqual(400);
    } finally {
      process.kill(-parent.pid!, "SIGKILL");
    }
  });

  it("returns undefined for a group without members and for invalid ids", async () => {
    expect(await sampleProcessGroupCpuMs(0x3fffffff)).toBeUndefined();
    expect(await sampleProcessGroupCpuMs(1)).toBeUndefined();
    expect(await sampleProcessGroupCpuMs(Number.NaN)).toBeUndefined();
  });
});


describe("parseWindowsProcessListing (PowerShell `pid,parentPid,FILETIME` output)", () => {
  const ROOT = 4000;
  const SPAWNED_AT = Date.parse("2026-06-15T12:00:00Z");
  const fileTime = (ms: number) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n);
  const row = (pid: number, parent: number, createdMs = SPAWNED_AT + 500) => `${pid},${parent},${fileTime(createdMs)}`;

  it("walks parent-PID chains from the root, including orphans that kept the dead root as their parent", () => {
    const output = [
      row(4100, ROOT), row(4200, 4100), row(4300, 4200), // child -> grandchild -> great-grandchild
      row(4400, ROOT), // second child
      row(5000, 1), row(5100, 5000), // unrelated tree
    ].join("\r\n");
    expect(parseWindowsProcessListing(output, ROOT, SPAWNED_AT).sort()).toEqual([4100, 4200, 4300, 4400]);
  });

  it("ignores processes created before the spawn (a reused PID's old children), with 50 ms of clock tolerance", () => {
    const output = [
      row(4100, ROOT, SPAWNED_AT - 50), // exactly at the tolerance: kept
      row(4200, ROOT, SPAWNED_AT - 51), // older than the process we spawned: another process's child
      row(4300, 4200, SPAWNED_AT + 10),
    ].join("\n");
    expect(parseWindowsProcessListing(output, ROOT, SPAWNED_AT)).toEqual([4100]);
  });

  it("never returns the root itself or this process, tolerates malformed lines and cycles", () => {
    const output = [
      row(process.pid, ROOT), row(4100, ROOT), row(4100, 4100), row(4200, 4100), row(4100, 4200),
      "", "not,a,row", "1,2", `7,8,notaticket`,
    ].join("\n");
    expect(parseWindowsProcessListing(output, ROOT, SPAWNED_AT).sort()).toEqual([4100, 4200]);
  });

  it("does not adopt the children of an unrelated live process that reused the root's PID, but keeps the real root's older orphans", () => {
    const output = [
      row(ROOT, 4, SPAWNED_AT + 60_000), // The root exited; a stranger now holds its PID.
      row(7000, ROOT, SPAWNED_AT + 61_000), // The stranger's own child.
      row(7100, 7000, SPAWNED_AT + 62_000), // And its grandchild.
      row(4100, ROOT, SPAWNED_AT + 1_000), // Created before the stranger: an orphan of the real root.
      row(4200, 4100, SPAWNED_AT + 2_000),
    ].join("\n");
    expect(parseWindowsProcessListing(output, ROOT, SPAWNED_AT).sort()).toEqual([4100, 4200]);
  });

  it("does not adopt a child that is older than the live process now holding its parent PID (a stale parent link)", () => {
    const output = [
      row(4100, ROOT, SPAWNED_AT + 1_000),
      row(4200, 4100, SPAWNED_AT + 2_000), // Created after its parent: genuine.
      row(4300, 4100, SPAWNED_AT + 500), // Older than the process that holds PID 4100 now: its parent was someone else.
    ].join("\n");
    expect(parseWindowsProcessListing(output, ROOT, SPAWNED_AT).sort()).toEqual([4100, 4200]);
  });

  it("returns nothing for an empty table", () => {
    expect(parseWindowsProcessListing("", ROOT, SPAWNED_AT)).toEqual([]);
  });

  it("findWindowsDescendants parses the injected listing and reports undefined when it is unavailable or throws", async () => {
    expect(await findWindowsDescendants(ROOT, SPAWNED_AT, async () => row(4100, ROOT))).toEqual([4100]);
    expect(await findWindowsDescendants(ROOT, SPAWNED_AT, async () => undefined)).toBeUndefined();
    expect(await findWindowsDescendants(ROOT, SPAWNED_AT, async () => { throw new Error("powershell missing"); })).toBeUndefined();
  });
});

describe("resolveWindowsSystemBinary", () => {
  const exists = (...present: string[]) => (path: string) => present.includes(path);

  it("builds the path under %SystemRoot%\\System32, matching the variable name case-insensitively and falling back to %windir%", () => {
    const taskkill = "C:\\Windows\\System32\\taskkill.exe";
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { SystemRoot: "C:\\Windows" }, exists(taskkill))).toBe(taskkill);
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { SYSTEMROOT: "C:\\Windows" }, exists(taskkill))).toBe(taskkill);
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { windir: "C:\\Windows" }, exists(taskkill))).toBe(taskkill);
    expect(resolveWindowsSystemBinary(["WindowsPowerShell", "v1.0", "powershell.exe"], { SystemRoot: "D:/Win" },
      exists("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"))).toBe("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("returns undefined for a relative or missing Windows directory, or a file that does not exist; it never uses PATH", () => {
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { SystemRoot: "Windows" }, () => true)).toBeUndefined();
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { SystemRoot: "\\Windows" }, () => true)).toBeUndefined();
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { PATH: "C:\\Windows\\System32" }, () => true)).toBeUndefined();
    expect(resolveWindowsSystemBinary(["taskkill.exe"], { SystemRoot: "C:\\Windows" }, () => false)).toBeUndefined();
  });
});
