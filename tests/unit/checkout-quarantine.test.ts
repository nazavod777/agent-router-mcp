import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import type { CliAdapter } from "../../src/adapters/types.js";
import { runCli, runQuarantineCommand } from "../../src/cli/main.js";
import { ConfigManager } from "../../src/config/resolver.js";
import * as quarantineStore from "../../src/runtime/checkout-quarantine.js";
import {
  acquireCheckoutLease, checkoutKeysConflict, CheckoutLeaseConflictError, CheckoutQuarantineCapacityError, CheckoutQuarantineConflictError,
  CheckoutQuarantineStoreError, clearCheckoutQuarantine, findConflictingQuarantine, listCheckoutLeases, listCheckoutQuarantines,
  MAX_CHECKOUT_LEASES, MAX_QUARANTINE_ENTRIES, noteCheckoutLeaseWriter, promoteLeaseToQuarantine,
  QUARANTINE_FILE_NAME, readSettledCheckoutState, recordCheckoutQuarantine, releaseCheckoutLease, withCheckoutGuard, type CheckoutLease,
} from "../../src/runtime/checkout-quarantine.js";
import * as integration from "../../src/runtime/integrate.js";
import { currentHostId } from "../../src/runtime/job-store.js";
import * as processTree from "../../src/runtime/process-tree.js";
import { OrchestratorRunner, type RunJobRequest } from "../../src/runtime/runner.js";
import type { JobRecord } from "../../src/types.js";

const SCRIPT_MARKER = "SCRIPT:";
const script = (code: string) => `${SCRIPT_MARKER}${code}`;
const say = (text: string) => `require("node:fs").writeSync(1, JSON.stringify(${JSON.stringify(text)}) + "\\n");`;
const writeFileCode = (file: string, content: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)});`;
/** Outlives the 1 s job timeout, then exits by itself: the "escaped" process never has to be killed by the test. */
const EXITS_AFTER_TIMEOUT = "setTimeout(() => {}, 1_300)";
const QUARANTINED = { code: "CHECKOUT_QUARANTINED", retryable: false, safe_to_reroute: false } as const;
const SLOW_TEST_MS = 20_000;
/** How long an operation is watched to prove it waits for the holder of a checkout (the wait is retried every few milliseconds). */
const LOCK_WAIT_PROBE_MS = 300;
/**
 * A runner process that is proven gone: an earlier process that had this test process's PID (same host and thread, another start
 * time). It stands for a runner that crashed after it took a writer lease.
 */
const deadRunner = () => ({ pid: process.pid, host_id: currentHostId(), thread_id: threadId, process_origin: 1 });
/** Prints the writer leases in the store at `stateDir`, as seen by the job's own CLI process once its PID is noted on its lease. */
const printLeasesCode = (stateDir: string) => `
  const fs = require("node:fs");
  const file = ${JSON.stringify(join(stateDir, QUARANTINE_FILE_NAME))};
  const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")).leases ?? []; } catch { return []; } };
  const deadline = Date.now() + 3000;
  const report = () => {
    const leases = read();
    if (leases.some((lease) => lease.writer_pid === process.pid) || Date.now() > deadline) {
      fs.writeSync(1, JSON.stringify(JSON.stringify({ pid: process.pid, leases })) + "\\n");
    } else {
      setTimeout(report, 20);
    }
  };
  report();`;
/** Prints the writer leases once, without waiting: for a job that is expected to hold none. */
const printLeasesNowCode = (stateDir: string) => `
  const fs = require("node:fs");
  let leases = [];
  try { leases = JSON.parse(fs.readFileSync(${JSON.stringify(join(stateDir, QUARANTINE_FILE_NAME))}, "utf8")).leases ?? []; } catch {}
  fs.writeSync(1, JSON.stringify(JSON.stringify({ pid: process.pid, leases })) + "\\n");`;
const leasesSeenBy = (job: JobRecord) =>
  JSON.parse(job.result?.summary ?? "null") as { pid: number; leases: CheckoutLease[] } | null;

describe("durable checkout quarantine", () => {
  let root: string;

  beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "orch-quarantine-"))); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  describe("store", () => {
    const entry = (key: string, extra: Partial<{ git: boolean; job_id: string; pid: number }> = {}) =>
      ({ key, git: true, job_id: "job-a", reason: "process still running", ...extra });
    /** The claim of an integration apply into the Git checkout `key`. */
    const applyOf = (key: string, integrationId = "integration-1") =>
      ({ key, git: true, job_id: integrationId, purpose: "apply" as const });
    const storeFile = () => join(root, QUARANTINE_FILE_NAME);
    /** A store as an earlier run left it on disk, written without going through the store's own checks. */
    const writeStoreFile = (entries: unknown[], leases: unknown[] = []) =>
      writeFile(storeFile(), JSON.stringify({ version: 1, entries, leases }));
    const storedEntry = (index: number, key = `/w/repo-${index}`) =>
      ({ key, git: true, job_id: `job-${index}`, quarantined_at: "2026-01-01T00:00:00.000Z", reason: "process still running" });
    /** Most entries and leases the store grows to, counted together. */
    const STORE_CAPACITY = MAX_QUARANTINE_ENTRIES + MAX_CHECKOUT_LEASES;
    /** The store's size limit, and the size of a store in the format the store itself writes. */
    const STORE_BYTES = 1024 * 1024;
    const storeBytes = (entries: unknown[], leases: unknown[]) =>
      Buffer.byteLength(JSON.stringify({ version: 1, entries, leases }, null, 2) + "\n");
    /** Entries with long checkout paths that, next to what is `beside` them, leave exactly `free` bytes of the size limit. */
    function entriesLeaving(free: number, beside: { entries: unknown[]; leases: unknown[] } = { entries: [], leases: [] }) {
      const entries: ReturnType<typeof storedEntry>[] = [];
      const room = () => STORE_BYTES - free - storeBytes([...beside.entries, ...entries], beside.leases);
      for (let index = 1; room() > 2600; index += 1) entries.push(storedEntry(index, `/w/${"k".repeat(2000)}-${index}`));
      const padding = storedEntry(0, "/w/padding-");
      entries.unshift(padding);
      padding.key += "p".repeat(room());
      return entries;
    }

    it("persists entries privately, atomically and idempotently per job and checkout", async () => {
      const first = await recordCheckoutQuarantine(root, entry("/work/repo", { pid: 4242 }));
      expect(first).toMatchObject({ key: "/work/repo", git: true, job_id: "job-a", pid: 4242, reason: "process still running" });
      expect(Number.isNaN(Date.parse(first.quarantined_at))).toBe(false);
      // The same job and checkout again keeps the first observation; another job of that checkout is a second entry.
      expect(await recordCheckoutQuarantine(root, { ...entry("/work/repo"), quarantined_at: "2001-01-01T00:00:00.000Z" })).toEqual(first);
      await recordCheckoutQuarantine(root, entry("/work/repo", { job_id: "job-b" }));

      const file = join(root, QUARANTINE_FILE_NAME);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ version: 1, entries: [{ job_id: "job-a" }, { job_id: "job-b" }] });
      expect((await listCheckoutQuarantines(root)).map((stored) => stored.job_id)).toEqual(["job-a", "job-b"]);
      // No temporary or lock file is left behind by a finished write.
      expect(await readdir(root)).toEqual([QUARANTINE_FILE_NAME]);
    });

    it("matches checkouts with the lock rules of shared writes: git top levels exactly, plain directories by nesting", async () => {
      expect(checkoutKeysConflict("/w/repo", { git: true }, "/w/repo", { git: true })).toBe(true);
      expect(checkoutKeysConflict("/w/repo", { git: true }, "/w/repo/nested", { git: true })).toBe(false);
      expect(checkoutKeysConflict("/w/dir", { git: false }, "/w/dir/nested", { git: true })).toBe(true);
      expect(checkoutKeysConflict("/w/repo", { git: true }, "/w", { git: false })).toBe(true);
      expect(checkoutKeysConflict("/w/dir", { git: false }, "/w/dir-other", { git: false })).toBe(false);

      await recordCheckoutQuarantine(root, entry("/w/repo"));
      await recordCheckoutQuarantine(root, entry("/w/plain", { git: false, job_id: "job-plain" }));
      expect(await findConflictingQuarantine(root, "/w/repo", { git: true })).toMatchObject({ job_id: "job-a" });
      expect(await findConflictingQuarantine(root, "/w/plain/inner", { git: true })).toMatchObject({ job_id: "job-plain" });
      expect(await findConflictingQuarantine(root, "/w/other", { git: true })).toBeUndefined();
      expect(await findConflictingQuarantine(join(root, "empty-state"), "/w/repo", { git: true })).toBeUndefined();
    });

    it.each([
      ["malformed JSON", "{ not json"],
      ["an unknown shape", JSON.stringify({ version: 1, entries: [{ key: "/w/repo" }] })],
      ["another version", JSON.stringify({ version: 2, entries: [] })],
    ])("fails closed on a store holding %s and never overwrites it", async (_name, content) => {
      const file = join(root, QUARANTINE_FILE_NAME);
      await writeFile(file, content);
      await expect(listCheckoutQuarantines(root)).rejects.toBeInstanceOf(CheckoutQuarantineStoreError);
      await expect(findConflictingQuarantine(root, "/w/repo", { git: true })).rejects.toBeInstanceOf(CheckoutQuarantineStoreError);
      await expect(recordCheckoutQuarantine(root, entry("/w/repo"))).rejects.toBeInstanceOf(CheckoutQuarantineStoreError);
      await expect(clearCheckoutQuarantine(root, { key: "/w/repo", force: true })).rejects.toBeInstanceOf(CheckoutQuarantineStoreError);
      expect(await readFile(file, "utf8")).toBe(content);
    });

    it("clears the matching entry, and refuses while its process is alive unless forced", async () => {
      // This test process is certainly alive; the other entry's liveness is answered by the injected probe.
      await recordCheckoutQuarantine(root, entry("/w/repo", { pid: process.pid }));
      await recordCheckoutQuarantine(root, entry("/w/other", { job_id: "job-other", pid: 1 }));

      const refused = await clearCheckoutQuarantine(root, { key: "/w/repo" });
      expect(refused).toMatchObject({ cleared: [], refused: [{ reason: "process_alive", entry: { job_id: "job-a" } }], remaining: [{ job_id: "job-a" }] });
      expect(await listCheckoutQuarantines(root)).toHaveLength(2);

      // --expect-job of another job clears nothing, even when forced.
      const mismatch = await clearCheckoutQuarantine(root, { key: "/w/repo", expectJobId: "job-zzz", force: true });
      expect(mismatch).toMatchObject({ cleared: [], refused: [], remaining: [{ job_id: "job-a" }] });

      const forced = await clearCheckoutQuarantine(root, { key: "/w/repo", expectJobId: "job-a", force: true });
      expect(forced).toMatchObject({ cleared: [{ key: "/w/repo", job_id: "job-a" }], refused: [], remaining: [] });
      expect((await listCheckoutQuarantines(root)).map((stored) => stored.key)).toEqual(["/w/other"]);

      // A process that is gone is cleared without force.
      const gone = await clearCheckoutQuarantine(root, { key: "/w/other", isProcessAlive: () => false });
      expect(gone.cleared).toHaveLength(1);
      expect(await listCheckoutQuarantines(root)).toEqual([]);
    });

    it("keeps a writer lease durably in the quarantine file until it is released, and refuses one for a quarantined checkout", async () => {
      const lease = await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-a" });
      expect(lease).toMatchObject({ key: "/w/repo", git: true, job_id: "job-a", pid: process.pid, host_id: currentHostId() });
      // Taking it again keeps the first one; another job in another checkout holds its own.
      expect(await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-a" })).toEqual(lease);
      await acquireCheckoutLease(root, { key: "/w/repo-b", git: true, job_id: "job-b" });
      await noteCheckoutLeaseWriter(root, "/w/repo", "job-a", 4242);

      // One file, under one lock: the leases sit next to the entries, and nothing else is left behind.
      expect(await readdir(root)).toEqual([QUARANTINE_FILE_NAME]);
      expect(JSON.parse(await readFile(join(root, QUARANTINE_FILE_NAME), "utf8"))).toMatchObject({
        version: 1, entries: [], leases: [{ job_id: "job-a", writer_pid: 4242 }, { job_id: "job-b" }],
      });
      // A lease of a live runner is a claim, not a quarantine.
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      expect(await releaseCheckoutLease(root, "/w/repo", "job-a")).toBe(true);
      expect(await releaseCheckoutLease(root, "/w/repo", "job-a")).toBe(false);
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-b"]);

      // A quarantined checkout gives no lease: by the stored entry, or by whatever the caller's inspector knows.
      await recordCheckoutQuarantine(root, entry("/w/plain", { git: false, job_id: "job-escaped" }));
      const refused = await acquireCheckoutLease(root, { key: "/w/plain/inner", git: true, job_id: "job-c" }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CheckoutQuarantineConflictError);
      expect(refused).toMatchObject({ entry: { key: "/w/plain", job_id: "job-escaped" } });
      await expect(acquireCheckoutLease(root, { key: "/w/free", git: true, job_id: "job-d" }, {
        inspect: (quarantines) => { throw new Error(`fixture: refused with ${quarantines.length} stored`); },
      })).rejects.toThrow("fixture: refused with 1 stored");
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-b"]);
    });

    it("turns a lease into a quarantine entry in one write when the process tree was not confirmed stopped", async () => {
      await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-a" });
      await acquireCheckoutLease(root, { key: "/w/repo-b", git: true, job_id: "job-b" });
      const promoted = await promoteLeaseToQuarantine(root, entry("/w/repo", { pid: 4242 }));
      expect(promoted).toMatchObject({ key: "/w/repo", job_id: "job-a", pid: 4242, reason: "process still running" });
      expect(JSON.parse(await readFile(join(root, QUARANTINE_FILE_NAME), "utf8"))).toMatchObject({
        entries: [{ job_id: "job-a" }], leases: [{ job_id: "job-b" }],
      });
      // Idempotent, and it records the entry even when no lease was held.
      expect(await promoteLeaseToQuarantine(root, entry("/w/repo"))).toEqual(promoted);
      await promoteLeaseToQuarantine(root, entry("/w/unleased", { job_id: "job-c" }));
      expect((await listCheckoutQuarantines(root)).map((stored) => stored.job_id)).toEqual(["job-a", "job-c"]);
    });

    it("reads the lease of a runner that is proven dead as a quarantine, durably, and leaves every other lease alone", async () => {
      // A runner crashed between taking its lease and proving its writer stopped; the writer's PID was already noted.
      const crashed = { key: "/w/repo", git: true, job_id: "job-crashed", ...deadRunner(), writer_pid: 4242, acquired_at: "2001-01-01T00:00:00.000Z" };
      // Not provable from here, so never a quarantine: a live runner (this process), and a runner on another host.
      const live = { key: "/w/live", git: true, job_id: "job-live", ...deadRunner(), process_origin: performance.timeOrigin, acquired_at: crashed.acquired_at };
      const remote = { key: "/w/remote", git: true, job_id: "job-remote", ...deadRunner(), host_id: "another-host", acquired_at: crashed.acquired_at };
      const file = join(root, QUARANTINE_FILE_NAME);
      await writeFile(file, JSON.stringify({ version: 1, entries: [], leases: [crashed, live, remote] }));

      const expected = {
        key: "/w/repo", git: true, job_id: "job-crashed", pid: 4242, reason: expect.stringContaining("exited before it confirmed"),
      };
      expect(await listCheckoutQuarantines(root)).toEqual([expect.objectContaining(expected)]);
      // The reading made it a durable entry, so it stays a quarantine even if that PID is reused by a live process later.
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        entries: [{ job_id: "job-crashed" }], leases: [{ job_id: "job-live" }, { job_id: "job-remote" }],
      });
      expect(await findConflictingQuarantine(root, "/w/repo", { git: true })).toMatchObject({ job_id: "job-crashed" });

      // It refuses a new lease and a guarded write of that checkout, without running the write.
      await expect(acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-next" })).rejects.toBeInstanceOf(CheckoutQuarantineConflictError);
      const write = vi.fn(async () => "written");
      await expect(withCheckoutGuard(root, applyOf("/w/repo"), write)).rejects.toBeInstanceOf(CheckoutQuarantineConflictError);
      expect(write).not.toHaveBeenCalled();
      // Neither a live runner's lease nor another host's (not provably dead) is a quarantine, but both still hold their checkout:
      // a second writer or a guarded write there is refused as a lease conflict, never run.
      await expect(withCheckoutGuard(root, applyOf("/w/live"), write)).rejects.toMatchObject({ lease: { job_id: "job-live" } });
      await expect(acquireCheckoutLease(root, { key: "/w/remote", git: true, job_id: "job-next" })).rejects.toMatchObject({ lease: { job_id: "job-remote" } });
      expect(write).not.toHaveBeenCalled();
      // Negative control: a checkout nobody holds takes both.
      expect(await withCheckoutGuard(root, applyOf("/w/free"), write)).toBe("written");

      // Only the operator lifts it; then the checkout is leased again.
      expect(await clearCheckoutQuarantine(root, { key: "/w/repo", expectJobId: "job-crashed", isProcessAlive: () => false }))
        .toMatchObject({ cleared: [{ job_id: "job-crashed" }], remaining: [] });
      await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-next" });
    });

    it("reads the entries and the leases of ONE settled snapshot: a dead runner's lease is an entry and no longer a lease", async () => {
      const acquired_at = "2001-01-01T00:00:00.000Z";
      const crashed = { key: "/w/repo", git: true, job_id: "job-crashed", ...deadRunner(), writer_pid: 4242, acquired_at };
      const live = { key: "/w/live", git: true, job_id: "job-live", ...deadRunner(), process_origin: performance.timeOrigin, acquired_at };
      const file = join(root, QUARANTINE_FILE_NAME);
      await writeFile(file, JSON.stringify({ version: 1, entries: [], leases: [crashed, live] }));

      const settled = await readSettledCheckoutState(root);
      expect(settled.entries).toEqual([expect.objectContaining({ key: "/w/repo", job_id: "job-crashed", pid: 4242 })]);
      expect(settled.leases.map((lease) => lease.job_id)).toEqual(["job-live"]);
      // Persisted, so the very next snapshot agrees with the first one.
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ entries: [{ job_id: "job-crashed" }], leases: [{ job_id: "job-live" }] });
      expect(await readSettledCheckoutState(root)).toEqual(settled);
      // The list of quarantines is the entries half of that same snapshot.
      expect(await listCheckoutQuarantines(root)).toEqual(settled.entries);
      // Negative control: a store without a dead owner is returned as it is.
      await writeFile(file, JSON.stringify({ version: 1, entries: [], leases: [live] }));
      expect(await readSettledCheckoutState(root)).toEqual({ entries: [], leases: [expect.objectContaining({ job_id: "job-live" })] });
    });

    it("a dead runner's lease that was never read before is quarantined by the very operation that would use the checkout", async () => {
      await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-crashed" }, { owner: deadRunner() });
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-crashed"]);
      await expect(acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-next" })).rejects.toMatchObject({
        entry: { key: "/w/repo", job_id: "job-crashed" },
      });
      expect(await listCheckoutLeases(root)).toEqual([]);
      // The operator's clear finds it too, without a prior list.
      await acquireCheckoutLease(root, { key: "/w/other", git: true, job_id: "job-crashed-2" }, { owner: deadRunner() });
      expect(await clearCheckoutQuarantine(root, { key: "/w/other" })).toMatchObject({ cleared: [{ job_id: "job-crashed-2" }] });
    });

    it("holds a durable lease over guarded work instead of the store lock, and settles the lease when the work ends", async () => {
      let heldDuringWork: CheckoutLease[] = [];
      const result = await withCheckoutGuard(root, applyOf("/w/repo"), async () => {
        // The claim is a lease on disk, owned by this runner, from before the work looks at the checkout.
        heldDuringWork = await listCheckoutLeases(root);
        // The store lock is free while the work runs: another checkout is leased and a quarantine recorded without waiting.
        await acquireCheckoutLease(root, { key: "/w/other", git: true, job_id: "job-b" });
        await recordCheckoutQuarantine(root, entry("/w/third"));
        // Whoever asks for THIS checkout is refused by the lease: a writer whose wait is over, a second apply, a cleanup, and
        // even a second call for the same integration.
        await expect(acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-late" }, { transientWaitMs: 0 }))
          .rejects.toMatchObject({ lease: { job_id: "integration-1", purpose: "apply" } });
        for (const claim of [applyOf("/w/repo", "integration-2"), { ...applyOf("/w/repo", "job-x"), purpose: "cleanup" as const }, applyOf("/w/repo")]) {
          await expect(withCheckoutGuard(root, claim, async () => "raced")).rejects.toBeInstanceOf(CheckoutLeaseConflictError);
        }
        return "done";
      });
      expect(result).toBe("done");
      expect(heldDuringWork).toEqual([expect.objectContaining({
        key: "/w/repo", git: true, job_id: "integration-1", purpose: "apply", pid: process.pid, host_id: currentHostId(),
      })]);
      // Work that ended gives the lease back, and so does work that failed: its own error is what the caller sees.
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-b"]);
      await expect(withCheckoutGuard(root, applyOf("/w/free"), async () => { throw new Error("fixture: git failed"); }))
        .rejects.toThrow("fixture: git failed");
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-b"]);
      expect(await findConflictingQuarantine(root, "/w/free", { git: true })).toBeUndefined();
      // Work that could not confirm its Git child ended: the lease becomes the quarantine of the checkout, in one write.
      await expect(withCheckoutGuard(root, applyOf("/w/killed", "integration-3"), async (guard) => {
        guard.unconfirmed("fixture: git apply was killed");
        throw new Error("fixture: apply failed");
      })).rejects.toThrow("fixture: apply failed");
      expect(await findConflictingQuarantine(root, "/w/killed", { git: true }))
        .toMatchObject({ job_id: "integration-3", reason: "fixture: git apply was killed" });
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-b"]);
      // The lease taken during the work is still held (the guard of its checkout refuses) until it is released.
      await expect(withCheckoutGuard(root, applyOf("/w/other"), async () => "x")).rejects.toBeInstanceOf(CheckoutLeaseConflictError);
      expect(await releaseCheckoutLease(root, "/w/other", "job-b")).toBe(true);
    });

    it("reads the apply or cleanup lease of a runner that died as a quarantine of the checkout it was changing", async () => {
      const acquired_at = "2001-01-01T00:00:00.000Z";
      await writeStoreFile([], [
        { ...applyOf("/w/target", "integration-crashed"), ...deadRunner(), acquired_at },
        { key: "/w/worktree", git: true, job_id: "job-removed", purpose: "cleanup", ...deadRunner(), acquired_at },
        // Negative control: the same lease of a runner that is alive (this process) is no quarantine and still holds its checkout.
        { ...applyOf("/w/live", "integration-live"), ...deadRunner(), process_origin: performance.timeOrigin, acquired_at },
      ]);
      expect(await listCheckoutQuarantines(root)).toEqual([
        expect.objectContaining({ key: "/w/target", job_id: "integration-crashed", reason: expect.stringContaining("applying this integration") }),
        expect.objectContaining({ key: "/w/worktree", job_id: "job-removed", reason: expect.stringContaining("removing this worktree") }),
      ]);
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["integration-live"]);
      // A writer and a new apply are both refused in the checkout the dead runner was applying into; only the operator lifts it.
      await expect(acquireCheckoutLease(root, { key: "/w/target", git: true, job_id: "job-next" })).rejects.toBeInstanceOf(CheckoutQuarantineConflictError);
      await expect(withCheckoutGuard(root, applyOf("/w/target"), async () => "applied")).rejects.toBeInstanceOf(CheckoutQuarantineConflictError);
      expect(await clearCheckoutQuarantine(root, { key: "/w/target", expectJobId: "integration-crashed" })).toMatchObject({ cleared: [{ job_id: "integration-crashed" }] });
      expect(await withCheckoutGuard(root, applyOf("/w/target"), async () => "applied")).toBe("applied");
      // A lease kind this code does not know is not guessed at: the store is refused as a whole.
      await writeStoreFile([], [{ ...applyOf("/w/x"), purpose: "rebase", ...deadRunner(), acquired_at }]);
      await expect(listCheckoutQuarantines(root)).rejects.toBeInstanceOf(CheckoutQuarantineStoreError);
    });

    it("grants a lease only while its own quarantine entry still has a place, so a full store stays readable", async () => {
      // One slot short of what the store may grow to (entries and leases together).
      await writeStoreFile(Array.from({ length: STORE_CAPACITY - 1 }, (_, index) => storedEntry(index)));
      await acquireCheckoutLease(root, { key: "/w/last", git: true, job_id: "job-last" });
      // The store is full now: one more lease would have no place left for its entry, and a direct entry has none either.
      const stored = await readFile(storeFile(), "utf8");
      await expect(acquireCheckoutLease(root, { key: "/w/over", git: true, job_id: "job-over" })).rejects.toBeInstanceOf(CheckoutQuarantineCapacityError);
      await expect(recordCheckoutQuarantine(root, entry("/w/direct"))).rejects.toBeInstanceOf(CheckoutQuarantineCapacityError);
      expect(await readFile(storeFile(), "utf8")).toBe(stored);

      // The lease that was granted still becomes its quarantine, and the store at its limit is read by everyone.
      await promoteLeaseToQuarantine(root, { key: "/w/last", git: true, job_id: "job-last", reason: "process still running" });
      const full = await listCheckoutQuarantines(root);
      expect(full).toHaveLength(STORE_CAPACITY);
      expect(full.at(-1)).toMatchObject({ key: "/w/last", job_id: "job-last" });
      expect(await listCheckoutLeases(root)).toEqual([]);
      await expect(acquireCheckoutLease(root, { key: "/w/over", git: true, job_id: "job-over" })).rejects.toBeInstanceOf(CheckoutQuarantineCapacityError);
      // The operator clears a resolved entry, and the store takes a lease again.
      expect(await clearCheckoutQuarantine(root, { key: "/w/repo-0" })).toMatchObject({ cleared: [{ job_id: "job-0" }] });
      await acquireCheckoutLease(root, { key: "/w/over", git: true, job_id: "job-over" });
    });

    it("still reads, enforces and lets the operator clear a store that already holds more than it may grow to", async () => {
      // What a runner without the reservation could leave behind: more entries than the limit, and a dead runner's lease on top.
      const crashed = { key: "/w/crashed", git: true, job_id: "job-crashed", ...deadRunner(), acquired_at: "2001-01-01T00:00:00.000Z" };
      await writeStoreFile(Array.from({ length: STORE_CAPACITY + 1 }, (_, index) => storedEntry(index)), [crashed]);

      expect(await listCheckoutQuarantines(root)).toHaveLength(STORE_CAPACITY + 2);
      expect(await findConflictingQuarantine(root, "/w/repo-7", { git: true })).toMatchObject({ job_id: "job-7" });
      expect(await findConflictingQuarantine(root, "/w/crashed", { git: true })).toMatchObject({ job_id: "job-crashed" });
      // It takes nothing new, in any checkout, until the operator made room.
      await expect(acquireCheckoutLease(root, { key: "/w/free", git: true, job_id: "job-next" })).rejects.toBeInstanceOf(CheckoutQuarantineCapacityError);
      expect(await clearCheckoutQuarantine(root, { key: "/w/repo-7" })).toMatchObject({ cleared: [{ job_id: "job-7" }], remaining: [] });
      expect(await clearCheckoutQuarantine(root, { key: "/w/crashed" })).toMatchObject({ cleared: [{ job_id: "job-crashed" }], remaining: [] });
      expect(await clearCheckoutQuarantine(root, { key: "/w/repo-8" })).toMatchObject({ cleared: [{ job_id: "job-8" }], remaining: [] });
      expect(await listCheckoutQuarantines(root)).toHaveLength(STORE_CAPACITY - 1);
      await acquireCheckoutLease(root, { key: "/w/free", git: true, job_id: "job-next" });
    });

    it("refuses a lease whose quarantine entry would not fit the size limit, and never leaves a store the operator cannot clear", async () => {
      // A store with less room left than the entry a lease may become (its key, a PID and a full-length reason).
      const nearlyFull = entriesLeaving(800);
      await writeStoreFile(nearlyFull);
      await expect(acquireCheckoutLease(root, { key: "/w/new", git: true, job_id: "job-new" })).rejects.toBeInstanceOf(CheckoutQuarantineCapacityError);
      expect(await listCheckoutLeases(root)).toEqual([]);
      // Negative control: with room for that entry the same lease is granted, and it becomes a quarantine with its longest reason.
      expect(await clearCheckoutQuarantine(root, { key: nearlyFull[1].key })).toMatchObject({ cleared: [{ job_id: "job-1" }] });
      await acquireCheckoutLease(root, { key: "/w/new", git: true, job_id: "job-new" });
      await promoteLeaseToQuarantine(root, { key: "/w/new", git: true, job_id: "job-new", pid: 4242, reason: "\u0000".repeat(5000) });
      expect(await findConflictingQuarantine(root, "/w/new", { git: true })).toMatchObject({ job_id: "job-new", pid: 4242 });

      // A store filled before leases kept that room free: dead runners' leases whose entries no longer fit the file.
      const acquired_at = "2001-01-01T00:00:00.000Z";
      const crashed = Array.from({ length: 40 }, (_, index) =>
        ({ key: `/w/crashed-${index}`, git: true, job_id: `job-crashed-${index}`, ...deadRunner(), acquired_at }));
      const tiny = storedEntry(9000, "/w/tiny");
      await writeStoreFile([tiny, ...entriesLeaving(20, { entries: [tiny], leases: crashed })], crashed);
      // Everything it names still holds, and nothing new starts (fail closed) ...
      expect(await findConflictingQuarantine(root, "/w/crashed-3", { git: true })).toMatchObject({ job_id: "job-crashed-3" });
      await expect(acquireCheckoutLease(root, { key: "/w/free", git: true, job_id: "job-next" })).rejects.toBeInstanceOf(CheckoutQuarantineCapacityError);
      // ... but the operator can always clear: an entry, and the quarantine a dead lease stands for. The other leases stay on disk.
      expect(await clearCheckoutQuarantine(root, { key: "/w/tiny" })).toMatchObject({ cleared: [{ job_id: "job-9000" }] });
      expect(await clearCheckoutQuarantine(root, { key: "/w/crashed-3" })).toMatchObject({ cleared: [{ job_id: "job-crashed-3" }], remaining: [] });
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).not.toContain("job-crashed-3");
      expect(await listCheckoutLeases(root)).toHaveLength(crashed.length - 1);
      expect(await findConflictingQuarantine(root, "/w/tiny", { git: true })).toBeUndefined();
      expect(await findConflictingQuarantine(root, "/w/crashed-3", { git: true })).toBeUndefined();
      expect(await findConflictingQuarantine(root, "/w/crashed-4", { git: true })).toMatchObject({ job_id: "job-crashed-4" });
    });

    it("refuses a second writer lease on an overlapping checkout while the first one is live, and grants it once that one is released", async () => {
      const first = await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-a" });
      // The same checkout, by another job: refused with the holder named, and nothing is stored for the refused job.
      const refused = await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-b" }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CheckoutLeaseConflictError);
      expect(refused).toMatchObject({ lease: { key: "/w/repo", job_id: "job-a", pid: process.pid } });
      expect(await listCheckoutLeases(root)).toEqual([first]);
      // A plain directory overlaps what lies inside it and what contains it; two distinct Git checkouts never overlap.
      await acquireCheckoutLease(root, { key: "/w/plain", git: false, job_id: "job-plain" });
      await expect(acquireCheckoutLease(root, { key: "/w/plain/inner", git: true, job_id: "job-inner" })).rejects.toBeInstanceOf(CheckoutLeaseConflictError);
      await expect(acquireCheckoutLease(root, { key: "/w", git: false, job_id: "job-parent" })).rejects.toBeInstanceOf(CheckoutLeaseConflictError);
      await acquireCheckoutLease(root, { key: "/w/repo/nested-repo", git: true, job_id: "job-nested-git" });
      // A lease of a runner on another host cannot be proven dead, so it holds its checkout as well.
      await acquireCheckoutLease(root, { key: "/w/remote", git: true, job_id: "job-remote" }, { owner: { ...deadRunner(), host_id: "another-host" } });
      await expect(acquireCheckoutLease(root, { key: "/w/remote", git: true, job_id: "job-next" })).rejects.toBeInstanceOf(CheckoutLeaseConflictError);
      // The holder asking again keeps its own lease, and a released checkout is leased again.
      expect(await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-a" })).toEqual(first);
      expect(await releaseCheckoutLease(root, "/w/repo", "job-a")).toBe(true);
      await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-b" });
    });

    it("never lets an apply and a writer lease overlap, in either order", async () => {
      // Order 1: a writer already holds its live lease, then the apply arrives. It is refused and the write never runs.
      await acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-writer" });
      const write = vi.fn(async () => "applied");
      await expect(withCheckoutGuard(root, applyOf("/w/repo"), write)).rejects.toBeInstanceOf(CheckoutLeaseConflictError);
      expect(write).not.toHaveBeenCalled();
      // Negative control: another checkout is applied, and so is this one once the writer's tree is proven stopped.
      expect(await withCheckoutGuard(root, applyOf("/w/elsewhere"), write)).toBe("applied");
      expect(await releaseCheckoutLease(root, "/w/repo", "job-writer")).toBe(true);
      expect(await withCheckoutGuard(root, applyOf("/w/repo"), write)).toBe("applied");

      // Order 2: the apply holds its lease, and a writer asks for its own lease on the same checkout meanwhile. An apply ends by
      // itself, so the writer waits for it (up to its bound) and is never spawned into a checkout that is being written.
      const order: string[] = [];
      let leasing: Promise<unknown> | undefined;
      await withCheckoutGuard(root, applyOf("/w/repo"), async () => {
        leasing = acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-late" }).then(() => order.push("leased"));
        // A writer whose wait runs out while the apply still holds the checkout is refused, with nothing stored for it.
        await expect(acquireCheckoutLease(root, { key: "/w/repo", git: true, job_id: "job-impatient" }, { transientWaitMs: LOCK_WAIT_PROBE_MS }))
          .rejects.toMatchObject({ lease: { job_id: "integration-1", purpose: "apply" } });
        expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["integration-1"]);
        order.push("written");
      });
      await leasing;
      expect(order).toEqual(["written", "leased"]);
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["job-late"]);
    });
  });

  describe("runner and operator recovery", () => {
    let repo: string;
    let runners: OrchestratorRunner[];

    function createAdapter(): CliAdapter {
      return {
        driver: "claude",
        securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
        mapEffort: (effort) => effort,
        async probe() { throw new Error("No live probe expected"); },
        async buildInvocation(input) {
          const at = input.prompt.lastIndexOf(SCRIPT_MARKER);
          const code = at >= 0 ? input.prompt.slice(at + SCRIPT_MARKER.length) : input.prompt;
          return { command: process.execPath, args: ["-e", code], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode: "buffered" };
        },
        createStreamParser() {
          const text: string[] = [];
          return {
            pushLine(line) {
              if (line) text.push(String(JSON.parse(line)));
            },
            finish(input) {
              if (input.exitCode) return classifiedFailure("Mock", input, undefined, "NON_ZERO_EXIT");
              return { ok: true, summary: text.join("\n") };
            },
            checkpoint: () => ({ tool_trail: [], turns: 0 }),
          };
        },
      };
    }

    /** A runner on the shared state directory `<root>` (runs in `<root>/runs`): a second one stands for a restart or a peer process. */
    async function makeRunner(): Promise<OrchestratorRunner> {
      const configPath = join(root, "override.toml");
      await writeFile(configPath, "[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 6\n");
      const adapter = createAdapter();
      const created = new OrchestratorRunner({
        configManager: new ConfigManager({ userPath: configPath }),
        adapterRegistry: {
          get: () => adapter,
          async probeHarness() { throw new Error("No live probe expected"); },
          getCachedHealth: (id, harness) => ({
            harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
            security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
          }),
        },
        runsDir: join(root, "runs"),
        worktreesDir: join(root, "worktrees"),
        locksDir: join(root, "locks"),
        allowedCwdRoots: [root],
        env: {},
        terminateGraceMs: 80,
        cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
      });
      runners.push(created);
      return created;
    }

    function git(cwd: string, ...args: string[]): string {
      return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
    }

    async function createRepo(name: string): Promise<string> {
      const cwd = join(root, name);
      await mkdir(cwd);
      git(cwd, "init", "-q");
      await writeFile(join(cwd, "tracked.txt"), "one\n");
      git(cwd, "add", ".");
      git(cwd, "commit", "-qm", "Initial");
      return cwd;
    }

    const sharedWrite = (cwd: string, extra: Partial<RunJobRequest> = {}): RunJobRequest =>
      ({ cwd, model: "claude-sonnet", mode: "write", isolation: "shared", prompt: script(say("ok")), ...extra });

    /** A write in a worktree of `repo`; by default it adds `feature.txt`. */
    const worktreeWrite = (extra: Partial<RunJobRequest> = {}): RunJobRequest => ({
      cwd: repo, model: "claude-sonnet", mode: "write", isolation: "worktree",
      prompt: script(writeFileCode("feature.txt", "integrated\n") + say("ok")), ...extra,
    });

    /** A shared write whose process tree could not be confirmed stopped after its timeout. */
    async function escapeFrom(runner: OrchestratorRunner, cwd: string): Promise<JobRecord> {
      const terminate = vi.spyOn(processTree, "terminateProcessTree").mockRejectedValueOnce(new Error("fixture: cannot kill"));
      try {
        const job = await runner.run(sharedWrite(cwd, { prompt: script(EXITS_AFTER_TIMEOUT), timeout_sec: 1 }));
        expect(job).toMatchObject({ status: "timed_out", error: { code: "TIMEOUT" } });
        return job;
      } finally {
        terminate.mockRestore();
      }
    }

    /** Runs the operator CLI against the test state directory and captures what it printed. */
    async function cli(...args: string[]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runQuarantineCommand(args, {
        stateDir: root, stdout: (text) => out.push(text), stderr: (text) => err.push(text), isProcessAlive: () => false,
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    }

    beforeEach(async () => {
      runners = [];
      repo = await createRepo("repo");
    });

    afterEach(async () => {
      for (const created of runners) await created.shutdown();
    });

    it("records the quarantine before the lock is released and refuses fresh and continued shared writes", async () => {
      const runner = await makeRunner();
      // While the lease is being turned into the durable record the job still holds its in-memory lock (and its lease), so no
      // writer can slip in between.
      const promote = quarantineStore.promoteLeaseToQuarantine;
      let duringRecord: unknown;
      let leasesDuringRecord: CheckoutLease[] = [];
      vi.spyOn(quarantineStore, "promoteLeaseToQuarantine").mockImplementationOnce(async (stateDir, entry) => {
        leasesDuringRecord = await listCheckoutLeases(root);
        duringRecord = await runner.run(sharedWrite(repo)).catch((error: unknown) => error);
        return promote(stateDir, entry);
      });
      const escaped = await escapeFrom(runner, repo);
      expect(duringRecord).toMatchObject({ code: "CONCURRENCY_LIMIT", message: expect.stringContaining("already queued or running") });
      expect(leasesDuringRecord).toEqual([expect.objectContaining({ key: repo, job_id: escaped.job_id, pid: process.pid, writer_pid: escaped.pid })]);

      const stored = await listCheckoutQuarantines(root);
      expect(stored).toEqual([expect.objectContaining({
        key: repo, git: true, job_id: escaped.job_id, pid: escaped.pid, reason: expect.stringContaining("fixture: cannot kill"),
      })]);
      // The lease was not released: it became the quarantine entry.
      expect(await listCheckoutLeases(root)).toEqual([]);
      expect(Date.parse(stored[0].quarantined_at)).toBeLessThanOrEqual(Date.now());
      expect(escaped.error).not.toHaveProperty("resume");

      const expected = {
        ...QUARANTINED, message: expect.stringContaining("worktrees quarantine clear"),
        details: { quarantined_job_id: escaped.job_id, checkout_key: repo, quarantined_at: expect.any(String) },
      };
      await expect(runner.run(sharedWrite(repo))).rejects.toMatchObject(expected);
      await expect(runner.run(sharedWrite(repo, { continue_from_job_id: escaped.job_id }))).rejects.toMatchObject(expected);
      // A nested directory of the same checkout is the same checkout.
      await mkdir(join(repo, "nested"));
      await expect(runner.run(sharedWrite(join(repo, "nested")))).rejects.toMatchObject(QUARANTINED);
      // No run was admitted: nothing wrote into the checkout and no job record was created for the refused calls.
      expect(runner.listJobs().map((job) => job.job_id)).toEqual([escaped.job_id]);
    }, SLOW_TEST_MS);

    it("keeps the quarantine across a brand-new runner and never lifts it by `fresh`, while an unrelated checkout still runs", async () => {
      const escaped = await escapeFrom(await makeRunner(), repo);
      for (const created of runners.splice(0)) await created.shutdown();

      // A restart (or a concurrent runner of another MCP client): no in-memory poison, only the durable record.
      const restarted = await makeRunner();
      const peer = await makeRunner();
      for (const runner of [restarted, peer]) {
        await expect(runner.run(sharedWrite(repo))).rejects.toMatchObject({ ...QUARANTINED, details: { quarantined_job_id: escaped.job_id } });
        await expect(runner.run(sharedWrite(repo, { fresh: true }))).rejects.toMatchObject(QUARANTINED);
        // A new process never continues a job of an earlier one (its session is gone), quarantined checkout or not.
        await expect(runner.run(sharedWrite(repo, { continue_from_job_id: escaped.job_id }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("one\n");

      // Positive controls: another checkout takes shared writes, and the quarantined one still serves readonly work.
      const other = await createRepo("other");
      const unrelated = await restarted.run(sharedWrite(other, { prompt: script(writeFileCode("tracked.txt", "two\n") + say("ok")) }));
      expect(unrelated).toMatchObject({ status: "completed" });
      expect(await readFile(join(other, "tracked.txt"), "utf8")).toBe("two\n");
      expect(await restarted.run({ cwd: repo, model: "claude-sonnet", mode: "readonly", prompt: script(say("ok")) })).toMatchObject({ status: "completed" });
      expect(await listCheckoutQuarantines(root)).toHaveLength(1);
    }, SLOW_TEST_MS);

    it("refuses every shared write while the quarantine store is unreadable", async () => {
      const runner = await makeRunner();
      await writeFile(join(root, QUARANTINE_FILE_NAME), "{ not json");
      await expect(runner.run(sharedWrite(repo))).rejects.toMatchObject({
        ...QUARANTINED, details: { checkout_key: repo, quarantine_store_unreadable: true },
      });
      expect(await runner.run({ cwd: repo, model: "claude-sonnet", mode: "readonly", prompt: script(say("ok")) })).toMatchObject({ status: "completed" });
    });

    it("refuses to apply an integration into a quarantined target and applies it once the operator cleared it", async () => {
      const runner = await makeRunner();
      const job = await runner.run({
        cwd: repo, model: "claude-sonnet", mode: "write", isolation: "worktree",
        prompt: script(writeFileCode("feature.txt", "integrated\n") + say("ok")),
      });
      expect(job).toMatchObject({ status: "completed" });
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });
      await recordCheckoutQuarantine(root, { key: repo, git: true, job_id: "escaped-job", pid: process.pid, reason: "process still running" });

      await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({
        ...QUARANTINED, message: expect.stringContaining("integration apply"),
        details: { quarantined_job_id: "escaped-job", checkout_key: repo },
      });
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });

      expect(await clearCheckoutQuarantine(root, { key: repo, expectJobId: "escaped-job", force: true })).toMatchObject({ cleared: [{ job_id: "escaped-job" }] });
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("integrated\n");
    }, SLOW_TEST_MS);

    it("judges the quarantine again under the repository lock, so one recorded while the apply waited still refuses it", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });

      // The runner's own check has passed and the apply is on its way to the repository lock when another runner quarantines the target.
      const apply = integration.applyIntegration;
      const lateQuarantine = vi.spyOn(integration, "applyIntegration").mockImplementationOnce(async (options) => {
        await recordCheckoutQuarantine(root, { key: repo, git: true, job_id: "escaped-job", pid: process.pid, reason: "process still running" });
        return apply(options);
      });
      await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({
        ...QUARANTINED, message: expect.stringContaining("integration apply"),
        details: { quarantined_job_id: "escaped-job", checkout_key: repo },
      });
      expect(lateQuarantine).toHaveBeenCalledTimes(1);
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });

      // Negative control: the same staged integration applies through the same path once the operator cleared the quarantine.
      expect(await clearCheckoutQuarantine(root, { key: repo, expectJobId: "escaped-job", force: true })).toMatchObject({ cleared: [{ job_id: "escaped-job" }] });
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("integrated\n");
    }, SLOW_TEST_MS);

    it("never moves a continuation back into a worktree the durable quarantine names, and never integrates that worktree's result", async () => {
      const runner = await makeRunner();
      const parent = await runner.run(worktreeWrite());
      const parentPath = parent.worktree!.path;
      // Negative control: a worktree nobody quarantined is reused by its continuation.
      const reused = await runner.run(worktreeWrite({ continue_from_job_id: parent.job_id }));
      expect(reused).toMatchObject({ status: "completed", worktree: { path: parentPath } });

      // Another runner (or this one before a restart) quarantined the worktree: only the store knows, under its canonical path.
      const worktreeKey = await realpath(parentPath);
      await recordCheckoutQuarantine(root, { key: worktreeKey, git: true, job_id: "escaped-job", reason: "process still running" });
      const moved = await runner.run(worktreeWrite({ continue_from_job_id: reused.job_id }));
      expect(moved).toMatchObject({ status: "completed", warnings: expect.arrayContaining([expect.stringContaining("checkout quarantine names it")]) });
      expect(moved.worktree?.path).not.toBe(parentPath);
      await expect(runner.integrate({ action: "check", job_ids: [reused.job_id] })).rejects.toMatchObject({
        ...QUARANTINED, message: expect.stringContaining("integration of a worktree result"),
        details: { quarantined_job_id: "escaped-job", checkout_key: worktreeKey },
      });
      // The quarantine names that worktree only: the repository it belongs to still takes a shared write.
      expect(await runner.run(sharedWrite(repo))).toMatchObject({ status: "completed" });

      // A store that cannot be read is never an empty one: the worktree is not reused either.
      const storeFile = join(root, QUARANTINE_FILE_NAME);
      const stored = await readFile(storeFile, "utf8");
      await writeFile(storeFile, "{ not json");
      const unknown = await runner.run(worktreeWrite({ continue_from_job_id: reused.job_id }));
      expect(unknown.worktree?.path).not.toBe(parentPath);
      await writeFile(storeFile, stored);

      // Cleared by the operator, the worktree is reused again without a restart.
      expect(await clearCheckoutQuarantine(root, { key: worktreeKey, force: true })).toMatchObject({ cleared: [{ job_id: "escaped-job" }] });
      expect(await runner.run(worktreeWrite({ continue_from_job_id: reused.job_id }))).toMatchObject({ status: "completed", worktree: { path: parentPath } });
    }, SLOW_TEST_MS);

    it("quarantines the worktree an escaped job ran in durably, so a restarted runner still refuses a result captured there", async () => {
      const runner = await makeRunner();
      const parent = await runner.run(worktreeWrite());
      const worktreeKey = await realpath(parent.worktree!.path);
      const terminate = vi.spyOn(processTree, "terminateProcessTree").mockRejectedValueOnce(new Error("fixture: cannot kill"));
      const escaped = await runner.run(worktreeWrite({ continue_from_job_id: parent.job_id, prompt: script(EXITS_AFTER_TIMEOUT), timeout_sec: 1 }));
      terminate.mockRestore();
      expect(escaped).toMatchObject({ status: "timed_out", error: { code: "TIMEOUT" } });
      expect(await listCheckoutQuarantines(root)).toEqual([
        expect.objectContaining({ key: worktreeKey, git: true, job_id: escaped.job_id, reason: expect.stringContaining("fixture: cannot kill") }),
      ]);
      // The continuation's lease on the reused worktree was not released: it became that entry.
      expect(await listCheckoutLeases(root)).toEqual([]);

      // After a restart nothing in memory remembers the escaped process tree; the store does.
      for (const created of runners.splice(0)) await created.shutdown();
      const restarted = await makeRunner();
      await expect(restarted.integrate({ action: "check", job_ids: [parent.job_id] })).rejects.toMatchObject({
        ...QUARANTINED, details: { quarantined_job_id: escaped.job_id, checkout_key: worktreeKey },
      });
      // Negative control: once the operator confirmed the processes are gone, the captured result is a candidate again.
      expect(await clearCheckoutQuarantine(root, { key: worktreeKey, expectJobId: escaped.job_id, force: true })).toMatchObject({ cleared: [{ job_id: escaped.job_id }] });
      expect(await restarted.integrate({ action: "check", job_ids: [parent.job_id] })).toMatchObject({ check: { ok: true } });
    }, SLOW_TEST_MS);

    it("keeps the quarantine in this process when the store cannot be written, for shared writes and applies alike", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });

      const promote = vi.spyOn(quarantineStore, "promoteLeaseToQuarantine").mockRejectedValue(new Error("fixture: disk full"));
      const escaped = await escapeFrom(runner, repo);
      expect(promote).toHaveBeenCalled();
      promote.mockRestore();
      expect(await listCheckoutQuarantines(root)).toEqual([]);
      // The lease that could not be turned into a quarantine is never released: it becomes one once this runner is gone.
      expect(await listCheckoutLeases(root)).toEqual([expect.objectContaining({ key: repo, job_id: escaped.job_id, pid: process.pid })]);

      // Nothing reached the store, so its (empty) content never lifts the poison this process still holds: asked twice, refused twice.
      const expected = { ...QUARANTINED, details: { quarantined_job_id: escaped.job_id, checkout_key: repo } };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(runner.run(sharedWrite(repo))).rejects.toMatchObject(expected);
        await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject(expected);
      }
      await expect(runner.run(sharedWrite(repo, { continue_from_job_id: escaped.job_id }))).rejects.toMatchObject(expected);
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(runner.listJobs().map((listed) => listed.job_id).sort()).toEqual([job.job_id, escaped.job_id].sort());

      // Negative control: an unrelated checkout is not affected by the in-memory quarantine.
      expect(await runner.run(sharedWrite(await createRepo("other")))).toMatchObject({ status: "completed" });
    }, SLOW_TEST_MS);

    it("lists and clears through the operator CLI, which releases the running runner without a restart", async () => {
      const runner = await makeRunner();
      expect(await cli()).toMatchObject({ code: 0, out: "No quarantined checkouts." });
      const escaped = await escapeFrom(runner, repo);

      const listed = await cli("list");
      expect(listed.code).toBe(0);
      expect(listed.out).toContain(repo);
      expect(listed.out).toContain(escaped.job_id);
      const json = JSON.parse((await cli("list", "--json")).out) as { state_dir: string; quarantined: Array<{ key: string; job_id: string }> };
      expect(json).toMatchObject({ state_dir: root, quarantined: [{ key: repo, job_id: escaped.job_id }] });
      // The real entrypoint routes `worktrees quarantine` here and leaves `worktrees list|clean` to their own command.
      const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await runCli(["worktrees", "quarantine", "list", "--json", "--state-dir", root]);
      expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toMatchObject({ quarantined: [{ job_id: escaped.job_id }] });
      expect(process.exitCode).toBe(0);
      printed.mockRestore();

      // Bad calls clear nothing: no --cwd, a job that does not hold the quarantine, a checkout that is not quarantined.
      expect(await cli("clear")).toMatchObject({ code: 1, err: expect.stringContaining("--cwd") });
      expect(await cli("clear", "--cwd", repo, "--expect-job", "someone-else")).toMatchObject({ code: 1, err: expect.stringContaining(escaped.job_id) });
      expect(await cli("clear", "--cwd", root)).toMatchObject({ code: 1, err: expect.stringContaining("no quarantine entry") });
      expect(await cli("list", "--force")).toMatchObject({ code: 1 });
      await expect(runner.run(sharedWrite(repo))).rejects.toMatchObject(QUARANTINED);

      // A directory inside the checkout names the checkout; a process that still looks alive needs --force.
      await mkdir(join(repo, "nested"));
      const alive = await runQuarantineCommand(["clear", "--cwd", join(repo, "nested"), "--state-dir", root], {
        stdout: () => undefined, stderr: () => undefined, isProcessAlive: () => true,
      });
      expect(alive).toBe(1);
      expect(await listCheckoutQuarantines(root)).toHaveLength(1);
      const cleared = await cli("clear", "--cwd", join(repo, "nested"), "--expect-job", escaped.job_id, "--json");
      expect(cleared.code).toBe(0);
      expect(JSON.parse(cleared.out)).toMatchObject({ checkout_key: repo, cleared: [{ job_id: escaped.job_id }], refused: [], remaining: [] });
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      // The same runner (it still held the poison in memory) and a new one both take shared writes again.
      expect(await runner.run(sharedWrite(repo))).toMatchObject({ status: "completed" });
      expect(await (await makeRunner()).run(sharedWrite(repo))).toMatchObject({ status: "completed" });
    }, SLOW_TEST_MS);

    it("offers no way to clear a quarantine through a run or integrate request", async () => {
      const runner = await makeRunner();
      await recordCheckoutQuarantine(root, { key: repo, git: true, job_id: "escaped-job", reason: "process still running" });
      // Arguments an MCP caller might try are not part of the contract: they change nothing.
      const attempts = [{ fresh: true }, { force: true }, { clear_quarantine: true }, { ignore_quarantine: true }] as Array<Partial<RunJobRequest>>;
      for (const extra of attempts) await expect(runner.run(sharedWrite(repo, extra))).rejects.toMatchObject(QUARANTINED);
      expect(await listCheckoutQuarantines(root)).toHaveLength(1);
    });

    it("holds a durable writer lease on the shared checkout from before the spawn until the process tree is proven stopped", async () => {
      const runner = await makeRunner();
      // The job's own CLI process reads the store: the lease is on disk while the writer runs, with that process's PID noted.
      const job = await runner.run(sharedWrite(repo, { prompt: script(printLeasesCode(root)) }));
      expect(job).toMatchObject({ status: "completed" });
      const seen = leasesSeenBy(job);
      expect(seen?.leases).toEqual([expect.objectContaining({
        key: repo, git: true, job_id: job.job_id, pid: process.pid, host_id: currentHostId(), writer_pid: seen?.pid,
      })]);
      expect(seen?.pid).toBe(job.pid);
      // Proven stopped: released, and neither a quarantine nor a refusal is left behind.
      expect(await listCheckoutLeases(root)).toEqual([]);
      expect(await listCheckoutQuarantines(root)).toEqual([]);
      expect(await runner.run(sharedWrite(repo))).toMatchObject({ status: "completed" });
    }, SLOW_TEST_MS);

    it("leases the worktree a continuation reuses and releases it afterwards, and leases a fresh worktree just the same", async () => {
      const runner = await makeRunner();
      // A fresh worktree is leased too, on its own canonical path, from before the spawn until its tree is proven stopped.
      const parent = await runner.run(worktreeWrite({ prompt: script(writeFileCode("feature.txt", "integrated\n") + printLeasesCode(root)) }));
      expect(parent).toMatchObject({ status: "completed" });
      const freshKey = await realpath(parent.worktree!.path);
      const freshSeen = leasesSeenBy(parent);
      expect(freshSeen?.leases).toEqual([expect.objectContaining({
        key: freshKey, git: true, job_id: parent.job_id, pid: process.pid, writer_pid: freshSeen?.pid,
      })]);
      expect(await listCheckoutLeases(root)).toEqual([]);
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      const worktreeKey = freshKey;
      const reused = await runner.run(worktreeWrite({ continue_from_job_id: parent.job_id, prompt: script(printLeasesCode(root)) }));
      expect(reused).toMatchObject({ status: "completed", worktree: { path: parent.worktree!.path } });
      const seen = leasesSeenBy(reused);
      expect(seen?.leases).toEqual([expect.objectContaining({
        key: worktreeKey, git: true, job_id: reused.job_id, pid: process.pid, writer_pid: seen?.pid,
      })]);
      expect(await listCheckoutLeases(root)).toEqual([]);
      expect(await listCheckoutQuarantines(root)).toEqual([]);
      // Released, the worktree is reused again and its result is still a candidate.
      expect(await runner.run(worktreeWrite({ continue_from_job_id: reused.job_id }))).toMatchObject({ status: "completed", worktree: { path: parent.worktree!.path } });
      expect(await runner.integrate({ action: "check", job_ids: [parent.job_id] })).toMatchObject({ check: { ok: true } });
    }, SLOW_TEST_MS);

    it("refuses shared writes and applies into a checkout whose writer lease belongs to a runner that died", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });
      const other = await createRepo("other");

      // Another runner took its pre-spawn lease on `repo` and crashed: it never proved its writer stopped, and wrote no quarantine.
      await acquireCheckoutLease(root, { key: repo, git: true, job_id: "crashed-job" }, { owner: deadRunner() });
      expect(JSON.parse(await readFile(join(root, QUARANTINE_FILE_NAME), "utf8"))).toMatchObject({ entries: [], leases: [{ job_id: "crashed-job" }] });
      // Negative control: a lease of a runner that is alive (this process) quarantines nothing.
      await acquireCheckoutLease(root, { key: other, git: true, job_id: "live-job" });

      const expected = { ...QUARANTINED, details: { quarantined_job_id: "crashed-job", checkout_key: repo } };
      await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({
        ...expected, message: expect.stringContaining("integration apply"),
      });
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(runner.run(sharedWrite(repo, { prompt: script(writeFileCode("tracked.txt", "two\n") + say("ok")) }))).rejects.toMatchObject(expected);
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("one\n");
      // A restarted runner sees the same thing: the lease became a durable quarantine entry.
      await expect((await makeRunner()).run(sharedWrite(repo))).rejects.toMatchObject(expected);
      expect((await listCheckoutQuarantines(root)).map((stored) => stored.job_id)).toEqual(["crashed-job"]);
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id)).toEqual(["live-job"]);
      // The live runner's lease quarantines nothing, but it holds `other`: a second writer waits for it instead of racing it.
      const waited = await runner.run(sharedWrite(other));
      expect(waited).toMatchObject({
        status: "failed",
        error: { code: "CHECKOUT_QUARANTINED", retryable: true, details: { live_writer_job_id: "live-job", checkout_key: other } },
      });
      expect(waited.pid).toBeUndefined();
      expect(await releaseCheckoutLease(root, other, "live-job")).toBe(true);
      expect(await runner.run(sharedWrite(other))).toMatchObject({ status: "completed" });

      // Only the operator lifts it; then the same staged integration applies and the checkout takes shared writes again.
      expect(await cli("clear", "--cwd", repo, "--expect-job", "crashed-job")).toMatchObject({ code: 0 });
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(await runner.run(sharedWrite(repo))).toMatchObject({ status: "completed" });
    }, SLOW_TEST_MS);

    it("judges the quarantine once more under the lease lock right before the spawn, and starts nothing in a checkout quarantined after admission", async () => {
      const runner = await makeRunner();
      await recordCheckoutQuarantine(root, { key: repo, git: true, job_id: "escaped-job", reason: "process still running" });
      // The admission check ran before the quarantine was published (the job waited in the queue meanwhile).
      const admission = vi.spyOn(quarantineStore, "listCheckoutQuarantines").mockResolvedValueOnce([]);
      const job = await runner.run(sharedWrite(repo, { prompt: script(writeFileCode("tracked.txt", "two\n") + say("ok")) }));
      expect(admission).toHaveBeenCalledTimes(1);
      admission.mockRestore();
      expect(job).toMatchObject({
        status: "failed", error: { ...QUARANTINED, details: { quarantined_job_id: "escaped-job", checkout_key: repo } },
      });
      // Nothing was spawned, and no lease is held for a writer that never started.
      expect(job.pid).toBeUndefined();
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("one\n");
      expect(await listCheckoutLeases(root)).toEqual([]);
    }, SLOW_TEST_MS);

    it("holds a durable apply lease on the target from before its state is judged until Git has written", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });

      const guard = quarantineStore.withCheckoutGuard;
      let leasesDuringWork: CheckoutLease[] = [];
      // A writer that ended right before the apply's lease was granted left a file at a staged path. Whatever the apply checked
      // about the target before it held the lease would be stale now.
      const guarded = vi.spyOn(quarantineStore, "withCheckoutGuard").mockImplementationOnce((stateDir, claim, work, options) =>
        guard(stateDir, claim, async (handle) => {
          leasesDuringWork = await listCheckoutLeases(root);
          await writeFile(join(repo, "feature.txt"), "written before the lease\n");
          return work(handle);
        }, options));
      // The target is judged under the lease, so the apply sees that write and refuses instead of writing over a stale check.
      await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({ code: "TARGET_DIRTY" });
      expect(guarded).toHaveBeenCalledTimes(1);
      expect(guarded.mock.calls[0][1]).toEqual({ key: repo, git: true, job_id: staged.integration_id, purpose: "apply" });
      expect(leasesDuringWork).toEqual([expect.objectContaining({ key: repo, job_id: staged.integration_id, purpose: "apply", pid: process.pid })]);
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("written before the lease\n");
      // A refused apply gives the lease back and quarantines nothing.
      expect(await listCheckoutLeases(root)).toEqual([]);
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      // Negative control: with the target as it was staged, the same integration applies, and the lease is gone afterwards.
      await rm(join(repo, "feature.txt"));
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("integrated\n");
      expect(await listCheckoutLeases(root)).toEqual([]);
    }, SLOW_TEST_MS);

    it("refuses a second apply while a live apply lease holds the target, and quarantines the target of an apply whose runner died", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });
      const apply = () => runner.integrate({ action: "apply", integration_id: staged.integration_id });

      // Another runner (this process stands for it) is applying into the target: a second apply is refused, retryably, with
      // nothing written and nothing quarantined.
      await withCheckoutGuard(root, { key: repo, git: true, job_id: "peer-integration", purpose: "apply" }, async () => {
        await expect(apply()).rejects.toMatchObject({
          code: "CHECKOUT_QUARANTINED", retryable: true, message: expect.stringContaining("integration apply"),
          details: { live_writer_job_id: "peer-integration", checkout_key: repo, writer_lease_held: true, lease_purpose: "apply" },
        });
        await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      });
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      // Another runner died in the middle of its apply into the target: its apply lease is all it left behind.
      await writeFile(join(root, QUARANTINE_FILE_NAME), JSON.stringify({
        version: 1, entries: [],
        leases: [{ key: repo, git: true, job_id: "crashed-integration", purpose: "apply", ...deadRunner(), acquired_at: "2001-01-01T00:00:00.000Z" }],
      }));
      const expected = { ...QUARANTINED, details: { quarantined_job_id: "crashed-integration", checkout_key: repo } };
      await expect(apply()).rejects.toMatchObject({ ...expected, message: expect.stringContaining("integration apply") });
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(runner.run(sharedWrite(repo, { prompt: script(writeFileCode("tracked.txt", "two\n") + say("ok")) }))).rejects.toMatchObject(expected);
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("one\n");
      expect(await listCheckoutQuarantines(root)).toEqual([expect.objectContaining({
        key: repo, git: true, job_id: "crashed-integration", reason: expect.stringContaining("applying this integration"),
      })]);
      expect(await listCheckoutLeases(root)).toEqual([]);

      // Only the operator lifts it; then the same staged integration applies.
      expect(await cli("clear", "--cwd", repo, "--expect-job", "crashed-integration")).toMatchObject({ code: 0 });
      expect((await apply()).apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("integrated\n");
    }, SLOW_TEST_MS);

    it("refuses to check, stage, apply or discard a worktree result while a live writer lease of another runner holds that worktree", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      expect(job).toMatchObject({ status: "completed" });
      const worktreeKey = await realpath(job.worktree!.path);
      const held = {
        code: "CHECKOUT_QUARANTINED", retryable: true, message: expect.stringContaining("integration of a worktree result"),
        details: { live_writer_job_id: "peer-continuation", checkout_key: worktreeKey, writer_lease_held: true },
      };

      // A continuation that another runner process runs in this worktree may still be changing the result the job captured.
      await acquireCheckoutLease(root, { key: worktreeKey, git: true, job_id: "peer-continuation" });
      for (const action of ["check", "stage", "discard"] as const) {
        await expect(runner.integrate({ action, job_ids: [job.job_id] })).rejects.toMatchObject(held);
      }
      expect(await readFile(join(job.worktree!.path, "feature.txt"), "utf8")).toBe("integrated\n");
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      // Once that writer's tree is proven stopped the result is staged; a lease taken again before the apply refuses the apply.
      expect(await releaseCheckoutLease(root, worktreeKey, "peer-continuation")).toBe(true);
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });
      await acquireCheckoutLease(root, { key: worktreeKey, git: true, job_id: "peer-continuation" });
      await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject(held);
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await releaseCheckoutLease(root, worktreeKey, "peer-continuation")).toBe(true);
      expect((await runner.integrate({ action: "apply", integration_id: staged.integration_id })).apply).toMatchObject({ applied: true });
    }, SLOW_TEST_MS);

    it("never removes a worktree that a live writer lease of another runner holds, on discard and on apply with cleanup", async () => {
      const runner = await makeRunner();
      const applied = await runner.run(worktreeWrite());
      const discarded = await runner.run(worktreeWrite({ prompt: script(writeFileCode("second.txt", "second\n") + say("ok")) }));
      const staged = await runner.integrate({ action: "stage", job_ids: [applied.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });
      const heldBy = (jobId: string) => expect.stringContaining(`live writer lease of job ${jobId}`);

      // In both cases the peer's writer takes the worktree after the request was admitted, right before the removal: the
      // in-memory reservation of this runner knows nothing of it, so only the durable cleanup lease can still refuse.
      const discard = integration.discardCandidates;
      vi.spyOn(integration, "discardCandidates").mockImplementationOnce(async (options) => {
        await acquireCheckoutLease(root, { key: await realpath(discarded.worktree!.path), git: true, job_id: "peer-continuation" });
        return discard(options);
      });
      expect((await runner.integrate({ action: "discard", job_ids: [discarded.job_id] })).discard?.results)
        .toEqual([{ job_id: discarded.job_id, removed: false, reason: heldBy("peer-continuation") }]);
      expect(await readFile(join(discarded.worktree!.path, "second.txt"), "utf8")).toBe("second\n");

      const apply = integration.applyIntegration;
      vi.spyOn(integration, "applyIntegration").mockImplementationOnce(async (options) => {
        await acquireCheckoutLease(root, { key: await realpath(applied.worktree!.path), git: true, job_id: "peer-writer" });
        return apply(options);
      });
      const result = await runner.integrate({ action: "apply", integration_id: staged.integration_id, cleanup: true });
      // The apply itself landed; of the two worktrees to clean up only the stage, which nobody holds, was removed.
      expect(result.apply).toMatchObject({ applied: true, cleaned_job_ids: [staged.integration_id], cleanup_warnings: [heldBy("peer-writer")] });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("integrated\n");
      expect(await readFile(join(applied.worktree!.path, "feature.txt"), "utf8")).toBe("integrated\n");
      // Every cleanup lease was given back: only the peers' writer leases are left, and nothing was quarantined.
      expect((await listCheckoutLeases(root)).map((stored) => stored.job_id).sort()).toEqual(["peer-continuation", "peer-writer"]);
      expect(await listCheckoutQuarantines(root)).toEqual([]);

      // Negative control: once the peer's writer is proven stopped the same discard removes the worktree.
      expect(await releaseCheckoutLease(root, await realpath(discarded.worktree!.path), "peer-continuation")).toBe(true);
      expect((await runner.integrate({ action: "discard", job_ids: [discarded.job_id] })).discard?.results)
        .toEqual([{ job_id: discarded.job_id, removed: true }]);
      await expect(stat(discarded.worktree!.path)).rejects.toMatchObject({ code: "ENOENT" });
    }, SLOW_TEST_MS);

    it("publishes a job's terminal record only after its checkout was settled, so a finished job is never readable ahead of its quarantine", async () => {
      const runner = await makeRunner();
      const statusOnDisk = async (jobId: string) =>
        (JSON.parse(await readFile(join(root, "runs", jobId, "meta.json"), "utf8")) as JobRecord).status;
      const settledWhile: Record<"promoted" | "released", string[]> = { promoted: [], released: [] };
      const promote = quarantineStore.promoteLeaseToQuarantine;
      vi.spyOn(quarantineStore, "promoteLeaseToQuarantine").mockImplementation(async (stateDir, entry) => {
        settledWhile.promoted.push(await statusOnDisk(entry.job_id));
        return promote(stateDir, entry);
      });
      const release = quarantineStore.releaseCheckoutLease;
      vi.spyOn(quarantineStore, "releaseCheckoutLease").mockImplementation(async (stateDir, key, jobId) => {
        settledWhile.released.push(await statusOnDisk(jobId));
        return release(stateDir, key, jobId);
      });

      // A clean exit whose process tree was never verified: the writer lease becomes a quarantine of the worktree.
      const terminate = vi.spyOn(processTree, "terminateProcessTree").mockResolvedValue({
        signalSent: "SIGTERM", terminated: false, reason: "fixture: the process table could not be read", processTableUnavailable: true,
      });
      let unverified: JobRecord;
      try {
        unverified = await runner.run(worktreeWrite());
      } finally {
        terminate.mockRestore();
      }
      expect(unverified).toMatchObject({ status: "completed", worktree: { result_commit: expect.any(String) } });
      // While the lease was turned into the quarantine, the record on disk was not terminal yet: no other runner could have read
      // the job as completed (and taken its worktree result) before the quarantine named the worktree.
      expect(settledWhile).toEqual({ promoted: ["running"], released: [] });
      expect(await statusOnDisk(unverified.job_id)).toBe("completed");
      expect((await listCheckoutQuarantines(root)).map((stored) => stored.job_id)).toEqual([unverified.job_id]);

      // The same order for a writer whose tree was proven stopped: its lease is released first, then the record is published.
      const verified = await runner.run(worktreeWrite());
      expect(verified).toMatchObject({ status: "completed" });
      expect(settledWhile).toEqual({ promoted: ["running"], released: ["running"] });
      expect(await listCheckoutLeases(root)).toEqual([]);
    }, SLOW_TEST_MS);

    it("turns the lease of a fresh worktree whose runner died into a durable quarantine of that worktree", async () => {
      const runner = await makeRunner();
      // The job's own CLI plays the crash: once its lease (with its PID noted) is on disk it rewrites the lease's owner into an
      // earlier process with this runner's PID, which is exactly what a runner that died mid-job leaves behind.
      const dieWithLease = `
        const fs = require("node:fs");
        const file = ${JSON.stringify(join(root, QUARANTINE_FILE_NAME))};
        const deadline = Date.now() + 3000;
        const kill = () => {
          const store = JSON.parse(fs.readFileSync(file, "utf8"));
          const lease = (store.leases ?? []).find((stored) => stored.writer_pid === process.pid);
          if (lease) {
            lease.process_origin = 1;
            fs.writeFileSync(file, JSON.stringify(store));
          } else if (Date.now() < deadline) {
            return setTimeout(kill, 20);
          }
          ${writeFileCode("feature.txt", "integrated\n")}
          ${say("ok")}
        };
        kill();`;
      const job = await runner.run(worktreeWrite({ prompt: script(dieWithLease) }));
      expect(job).toMatchObject({ status: "completed" });
      const worktreeKey = await realpath(job.worktree!.path);
      // The next reader of the store finds a quarantine of the fresh worktree, not a lease and not nothing.
      expect(await listCheckoutQuarantines(root)).toEqual([expect.objectContaining({
        key: worktreeKey, git: true, job_id: job.job_id, reason: expect.stringContaining("exited before it confirmed"),
      })]);
      expect(await listCheckoutLeases(root)).toEqual([]);
      await expect(runner.integrate({ action: "check", job_ids: [job.job_id] })).rejects.toMatchObject({
        ...QUARANTINED, details: { quarantined_job_id: job.job_id, checkout_key: worktreeKey },
      });
      // Only the operator lifts it.
      expect(await clearCheckoutQuarantine(root, { key: worktreeKey, force: true })).toMatchObject({ cleared: [{ job_id: job.job_id }] });
      expect(await runner.integrate({ action: "check", job_ids: [job.job_id] })).toMatchObject({ check: { ok: true } });
    }, SLOW_TEST_MS);

    it.each(["fresh worktree", "shared checkout"] as const)(
      "quarantines the %s instead of releasing its lease when a clean exit left the process tree unverified", async (kind) => {
        const runner = await makeRunner();
        const terminate = vi.spyOn(processTree, "terminateProcessTree").mockResolvedValue({
          signalSent: "SIGTERM", terminated: false, reason: "fixture: the process table could not be read", processTableUnavailable: true,
        });
        let job: JobRecord;
        try {
          job = await runner.run(kind === "shared checkout" ? sharedWrite(repo) : worktreeWrite());
        } finally {
          terminate.mockRestore();
        }
        // The job itself finished cleanly and says so; only its tree is unproven.
        expect(job).toMatchObject({ status: "completed" });
        expect(job.warnings.join(" ")).toContain("Could not verify that the process tree ended after a clean exit");
        const key = kind === "shared checkout" ? repo : await realpath(job.worktree!.path);
        expect(await listCheckoutLeases(root)).toEqual([]);
        expect(await listCheckoutQuarantines(root)).toEqual([expect.objectContaining({
          key, git: true, job_id: job.job_id, pid: job.pid, reason: expect.stringContaining("fixture: the process table could not be read"),
        })]);
        // A restarted runner is refused as well; a verified stop (negative control) releases and quarantines nothing.
        if (kind === "shared checkout") {
          await expect((await makeRunner()).run(sharedWrite(repo))).rejects.toMatchObject({ ...QUARANTINED, details: { quarantined_job_id: job.job_id } });
        }
        const control = await createRepo(`control-${kind.split(" ")[0]}`);
        expect(await runner.run(sharedWrite(control))).toMatchObject({ status: "completed" });
        expect((await listCheckoutQuarantines(root)).map((stored) => stored.key)).toEqual([key]);
        expect(await listCheckoutLeases(root)).toEqual([]);
      }, SLOW_TEST_MS);

    it("refuses an apply while another job's live writer lease holds the target, and a writer that asks for its lease during an apply waits for it", async () => {
      const runner = await makeRunner();
      const job = await runner.run(worktreeWrite());
      const staged = await runner.integrate({ action: "stage", job_ids: [job.job_id] });
      expect(staged.stage).toMatchObject({ ok: true });

      // Order 1: a writer already holds the target's live lease when the apply arrives. Nothing is written and nothing is quarantined.
      await acquireCheckoutLease(root, { key: repo, git: true, job_id: "live-writer" });
      await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({
        code: "CHECKOUT_QUARANTINED", retryable: true, message: expect.stringContaining("integration apply"),
        details: { live_writer_job_id: "live-writer", checkout_key: repo, writer_lease_held: true },
      });
      await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await listCheckoutQuarantines(root)).toEqual([]);
      // Once that writer's tree is proven stopped the same staged integration applies.
      expect(await releaseCheckoutLease(root, repo, "live-writer")).toBe(true);

      // Order 2: the apply is under way and a writer asks for its lease on the same checkout. It waits for the apply's lease, so
      // it is never spawned into a checkout that is being written.
      const guard = quarantineStore.withCheckoutGuard;
      let writer: Promise<JobRecord> | undefined;
      let writerDuringApply: string | undefined;
      let leasesDuringApply: CheckoutLease[] | undefined;
      vi.spyOn(quarantineStore, "withCheckoutGuard").mockImplementationOnce((stateDir, claim, work, options) =>
        guard(stateDir, claim, async (handle) => {
          writer = runner.run(sharedWrite(repo, { prompt: script(writeFileCode("tracked.txt", "two\n") + say("ok")) }));
          writerDuringApply = await Promise.race([writer.then(() => "finished"), sleep(LOCK_WAIT_PROBE_MS).then(() => "waiting")]);
          leasesDuringApply = await listCheckoutLeases(root);
          return work(handle);
        }, options));
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply).toMatchObject({ applied: true, changed_files: ["feature.txt"] });
      expect(writerDuringApply).toBe("waiting");
      expect(leasesDuringApply).toEqual([expect.objectContaining({ key: repo, job_id: staged.integration_id, purpose: "apply" })]);
      // After the apply the writer takes its lease, runs, and releases it.
      expect(await writer).toMatchObject({ status: "completed" });
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("integrated\n");
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("two\n");
      expect(await listCheckoutLeases(root)).toEqual([]);
    }, SLOW_TEST_MS);
  });
});
