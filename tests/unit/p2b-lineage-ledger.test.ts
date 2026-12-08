import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalBlocker, MustFixItem, VerdictContract } from "../../src/runtime/contracts.js";
import { JobStore, currentHostId } from "../../src/runtime/job-store.js";
import type { JobRecord, ReviewExhaustedDetails } from "../../src/types.js";
import {
  CONFIRMATION_INELIGIBLE_REASONS, LineageCapacityError, LineageIntegrationClaimedError, LineageLedger, MAX_LINEAGES_PER_REPO, MAX_REVIEW_CEILING,
  MAX_WORKTREE_PATHS_PER_LINEAGE, SCOPED_FINGERPRINT_PREFIX,
  buildRepairBrief, computeReviewBudget, computeScopedFingerprint, deriveLineageId, deriveRepoKey, evaluateConfirmationEligibility,
  fingerprintsMatch, isLineageOwnerAlive, isScopedFingerprint, mergeRoundVerdicts, mintLineageOwner, normalizePathSet,
  previousCompletedReviewTree, retireLineageOwner, surfacesIntersect, unattestedPriorIdsForOutcome,
  type LineageEntry, type LineageOwner, type LineageRound, type RecordReviewOutcomeInput, type ReserveReviewRoundInput,
  type ReserveReviewRoundResult,
} from "../../src/runtime/lineage-ledger.js";
import { LINEAGE_DIR_NAME, PlanLedger, type PersistedPlanRecord } from "../../src/runtime/plan-ledger.js";

/** Fault injection: opening `deniedDirectory` as a directory (the fsync path) fails with EACCES; everything else is the real fs. */
const fsFaults = vi.hoisted(() => ({ deniedDirectory: undefined as string | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { constants } = await import("node:fs");
  const open = (async (path: Parameters<typeof actual.open>[0], flags?: Parameters<typeof actual.open>[1], mode?: Parameters<typeof actual.open>[2]) => {
    const directoryOpen = typeof flags === "number" && constants.O_DIRECTORY !== undefined && (flags & constants.O_DIRECTORY) !== 0;
    if (directoryOpen && fsFaults.deniedDirectory !== undefined && String(path) === fsFaults.deniedDirectory) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${String(path)}'`), { code: "EACCES" });
    }
    return actual.open(path, flags, mode);
  }) as typeof actual.open;
  return { ...actual, open, default: { ...actual, open } };
});

const DAY_MS = 86_400_000;
const REPO_KEY = "git_0123456789abcdef01234567";

const item = (id: string, severity: MustFixItem["severity"] = "medium", extra: Partial<MustFixItem> = {}): MustFixItem => ({
  finding_id: id, file: `src/${id.toLowerCase()}.ts`, description: `Handle the ${id} edge case in the parser module`, severity, ...extra,
});
const reject = (items: MustFixItem[], fields: Partial<VerdictContract> = {}): VerdictContract =>
  ({ decision: "request_changes", reasons: ["changes needed"], must_fix: items, ...fields });
const approve = (fields: Partial<VerdictContract> = {}): VerdictContract => ({ decision: "approve", reasons: ["looks good"], must_fix: [], ...fields });
const canonical = (id: string, severity: CanonicalBlocker["severity"] = "medium", extra: Partial<CanonicalBlocker> = {}): CanonicalBlocker =>
  ({ finding_id: id, severity, description: `Defect ${id} in the parser`, grounded: true, ...extra });

type Reviewer = { key: string; verdict?: VerdictContract; contract?: "valid" | "invalid" | "missing" };

function expectOk(result: ReserveReviewRoundResult): Extract<ReserveReviewRoundResult, { ok: true }> {
  if (!result.ok) throw new Error(`reservation refused: ${JSON.stringify(result)}`);
  return result;
}

describe("computeReviewBudget", () => {
  it.each([
    [{}, 3, 4],
    [{ tier: "standard" as const, repairAllowance: 2 }, 3, 4],
    [{ tier: "high_stakes" as const, repairAllowance: 2 }, 3, 4],
    [{ tier: "fast" as const }, 2, 2],
    [{ tier: "fast" as const, repairAllowance: 1 }, 2, 2],
    [{ tier: "fast" as const, maxReviewRounds: 5 }, 2, 2],
    [{ maxReviewRounds: 1 }, 1, 1],
    [{ maxReviewRounds: 2 }, 2, 2],
    [{ maxReviewRounds: 2, tier: "standard" as const }, 2, 2],
    [{ maxReviewRounds: 5 }, 3, 4],
    [{ maxReviewRounds: 9, repairAllowance: 7 }, 4, 4],
    [{ maxReviewRounds: Number.NaN }, 3, 4],
    // M12: the fast tier is a hard cap whatever repair allowance is passed.
    [{ tier: "fast" as const, repairAllowance: 3, maxReviewRounds: 4 }, 2, 2],
    [{ tier: "fast" as const, repairAllowance: 9 }, 2, 2],
    [{ tier: "fast" as const, maxReviewRounds: 1, repairAllowance: 3 }, 1, 1],
  ])("budget for %j is base %i, ceiling %i", (input, base, ceiling) => {
    expect(computeReviewBudget(input)).toEqual({ base_rounds: base, ceiling });
    expect(computeReviewBudget(input).ceiling).toBeLessThanOrEqual(MAX_REVIEW_CEILING);
  });
});

describe("identity", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "orch-lineage-id-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("shares one repo key across the main checkout and its git worktrees", async () => {
    const repo = join(root, "repo");
    await mkdir(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", [
      "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = join(root, "wt");
    git(repo, "worktree", "add", "-q", "--detach", worktree);
    const mainKey = await deriveRepoKey({ cwd: repo, gitCommonDir: git(repo, "rev-parse", "--git-common-dir") });
    const worktreeKey = await deriveRepoKey({ cwd: worktree, gitCommonDir: git(worktree, "rev-parse", "--git-common-dir") });
    expect(mainKey).toMatch(/^git_[a-f0-9]{24}$/);
    expect(worktreeKey).toBe(mainKey);
    expect(await deriveRepoKey({ cwd: worktree })).not.toBe(mainKey);
  });

  it("keys a non-git directory on its real path, so a symlink resolves to the same key", async () => {
    const dir = join(root, "plain");
    await mkdir(dir);
    await symlink(dir, join(root, "alias"));
    const key = await deriveRepoKey({ cwd: dir });
    expect(key).toMatch(/^dir_[a-f0-9]{24}$/);
    expect(await deriveRepoKey({ cwd: join(root, "alias") })).toBe(key);
  });

  it("derives a plan-independent lineage ID from normalized paths, base commit and artifact key", () => {
    const base = { repoKey: REPO_KEY, baseCommit: "abc123" };
    const id = deriveLineageId({ ...base, touchedPaths: ["./src/b.ts", "src//a.ts", "src/./b.ts"] });
    expect(id).toMatch(/^lin_[a-f0-9]{24}$/);
    expect(deriveLineageId({ ...base, touchedPaths: ["src/a.ts", "src/b.ts"] })).toBe(id);
    expect(deriveLineageId({ ...base, touchedPaths: ["src\\a.ts", "src/b.ts"], contextId: "other-plan" })).toBe(id);
    expect(deriveLineageId({ ...base, baseCommit: "def456", touchedPaths: ["src/a.ts", "src/b.ts"] })).not.toBe(id);
    expect(deriveLineageId({ ...base, touchedPaths: ["src/a.ts", "src/b.ts"], artifactKey: "a" }))
      .not.toBe(deriveLineageId({ ...base, touchedPaths: ["src/a.ts", "src/b.ts"], artifactKey: "b" }));
    // Touched paths win over scope; scope wins over artifact/context.
    expect(deriveLineageId({ ...base, touchedPaths: ["src/a.ts", "src/b.ts"], scope: ["lib"] })).toBe(id);
    expect(deriveLineageId({ ...base, scope: ["lib"] })).toBe(deriveLineageId({ ...base, scope: ["./lib", "lib"], contextId: "x" }));
    expect(deriveLineageId({ ...base, contextId: "c1" })).not.toBe(deriveLineageId({ ...base, contextId: "c2" }));
    expect(deriveLineageId({ repoKey: REPO_KEY })).toBe(deriveLineageId({ repoKey: REPO_KEY, touchedPaths: [], scope: [] }));
  });

  it("normalizes path sets", () => {
    expect(normalizePathSet(["./b", "a//c", "a/./c/", "", "  ", "b"])).toEqual(["a/c", "b"]);
  });
});

describe("P11 scoped fingerprints", () => {
  it("is order independent, normalizes paths and keeps the last entry of a duplicated path", () => {
    const fp = computeScopedFingerprint([{ path: "src/a.ts", oid: "1111" }, { path: "src/b.ts", oid: null }]);
    expect(fp.startsWith(SCOPED_FINGERPRINT_PREFIX)).toBe(true);
    expect(isScopedFingerprint(fp)).toBe(true);
    expect(computeScopedFingerprint([{ path: "./src/b.ts", oid: null }, { path: "src//a.ts", oid: "1111" }])).toBe(fp);
    expect(computeScopedFingerprint([{ path: "src/a.ts", oid: "0000" }, { path: "src/b.ts", oid: null }, { path: "src/a.ts", oid: "1111" }])).toBe(fp);
    expect(computeScopedFingerprint([{ path: "src/a.ts", oid: "1111" }, { path: "src/b.ts", oid: "2222" }])).not.toBe(fp);
    expect(computeScopedFingerprint([{ path: "src/a.ts", oid: "1111" }])).not.toBe(fp);
  });

  it("matches strictly and keeps legacy unprefixed fingerprints comparable", () => {
    const legacy = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    expect(isScopedFingerprint(legacy)).toBe(false);
    expect(isScopedFingerprint(undefined)).toBe(false);
    expect(isScopedFingerprint("s1:short")).toBe(false);
    expect(fingerprintsMatch(legacy, legacy)).toBe(true);
    expect(fingerprintsMatch(legacy, `s1:${legacy}`)).toBe(false);
    expect(fingerprintsMatch(undefined, undefined)).toBe(false);
    expect(fingerprintsMatch("", "")).toBe(false);
  });
});

describe("mergeRoundVerdicts", () => {
  it("unions parallel reviewers: highest severity wins, grounded is OR-ed, anchors are filled", () => {
    const spec = { decision: "request_changes" as const, contract: "valid" as const,
      open_blockers: [canonical("A", "medium", { grounded: false, file: "src/a.ts" })], closed_ids: ["B"] };
    const code = { decision: "request_changes" as const, contract: "valid" as const,
      open_blockers: [canonical("A", "high", { line: 7 }), canonical("C", "low")], closed_ids: [] };
    const merged = mergeRoundVerdicts([spec, code], [canonical("A"), canonical("B")]);
    expect(merged.open_blockers).toEqual([
      { finding_id: "A", severity: "high", file: "src/a.ts", line: 7, description: "Defect A in the parser", grounded: true },
      canonical("C", "low"),
    ]);
    expect(merged.closed_ids).toEqual(["B"]);
    expect(merged.closed_from_prior).toEqual(["B"]);
    expect(merged.new_in_round).toEqual(["C"]);
    expect(merged.all_approved).toBe(false);
    expect(mergeRoundVerdicts([code, spec], [canonical("B"), canonical("A")])).toEqual(merged);
  });

  it("lets an open blocker from any reviewer override another reviewer's closed list", () => {
    const merged = mergeRoundVerdicts([
      { decision: "approve", contract: "valid", open_blockers: [], closed_ids: ["A", " B "] },
      { decision: "request_changes", contract: "valid", open_blockers: [canonical("A", "medium", { id: "M1" })], closed_ids: ["M1"] },
    ], [canonical("A"), canonical("B")]);
    expect(merged.closed_ids).toEqual(["B"]);
    expect(merged.closed_from_prior).toEqual(["B"]);
    expect(merged.open_blockers.map((b) => b.finding_id)).toEqual(["A"]);
  });

  it("flags block decisions and invalid verdicts, and carries O_{n-1} forward when no verdict is valid", () => {
    const prior = [canonical("A")];
    const invalidOnly = mergeRoundVerdicts([{ contract: "invalid", open_blockers: [] }], prior);
    expect(invalidOnly).toMatchObject({ has_invalid_verdict: true, all_approved: false, closed_from_prior: [], new_in_round: [] });
    expect(invalidOnly.open_blockers).toEqual(prior);
    const blocked = mergeRoundVerdicts([{ decision: "block", contract: "valid", open_blockers: [canonical("X", "high")] }]);
    expect(blocked).toMatchObject({ has_block_decision: true, has_invalid_verdict: false, new_in_round: ["X"] });
    expect(mergeRoundVerdicts([{ decision: "approve", contract: "valid", open_blockers: [] }]).all_approved).toBe(true);
    expect(mergeRoundVerdicts([]).all_approved).toBe(false);
  });
});

describe("evaluateConfirmationEligibility", () => {
  const goodRound = { open_blockers: [canonical("C")], closed_from_prior: ["B"], new_in_round: [], has_invalid_verdict: false, has_block_decision: false };

  const changed = { artifact_digest: "s1:" + "b".repeat(64), previous_artifact_digest: "s1:" + "a".repeat(64) };

  it("is eligible only when every predicate holds", () => {
    expect(evaluateConfirmationEligibility({ base_rounds: 3, ceiling: 4, earned_round_used: false, round: goodRound, previous_open_count: 2, ...changed }))
      .toEqual({ eligible: true, ineligible_because: [] });
  });

  it("reports every failing predicate in order", () => {
    const result = evaluateConfirmationEligibility({
      tier: "fast", base_rounds: 2, ceiling: 2, earned_round_used: true,
      round: {
        open_blockers: [canonical("A", "critical"), canonical("B", "medium", { grounded: false }), canonical("C")],
        closed_from_prior: [], new_in_round: ["A", "B"], has_invalid_verdict: true, has_block_decision: true,
      },
      previous_open_count: 3,
    });
    expect(result.eligible).toBe(false);
    // The digest reasons are mutually exclusive: without any digest only "missing" applies.
    expect(result.ineligible_because).toEqual(CONFIRMATION_INELIGIBLE_REASONS.filter((reason) =>
      reason !== "incomparable_artifact_digest" && reason !== "unchanged_artifact_digest"));
  });

  it("requires a previous round for strict shrinkage", () => {
    expect(evaluateConfirmationEligibility({ base_rounds: 1, ceiling: 2, earned_round_used: false, round: goodRound, artifact_digest: "d1" }).ineligible_because)
      .toEqual(["no_strict_blocker_shrinkage"]);
  });

  it.each([
    ["no digest on round K", {}, "missing_artifact_digest"],
    ["no digest on round K - 1", { artifact_digest: "d2" }, "missing_artifact_digest"],
    ["a blank digest", { artifact_digest: "  ", previous_artifact_digest: "d1" }, "missing_artifact_digest"],
    ["digests of different schemes", { artifact_digest: "s1:" + "c".repeat(64), previous_artifact_digest: "d1" }, "incomparable_artifact_digest"],
    ["an unchanged digest", { artifact_digest: "d1", previous_artifact_digest: "d1" }, "unchanged_artifact_digest"],
  ])("never grants confirmation on %s", (_label, digests, reason) => {
    expect(evaluateConfirmationEligibility({ base_rounds: 3, ceiling: 4, earned_round_used: false, round: goodRound, previous_open_count: 2, ...digests }))
      .toEqual({ eligible: false, ineligible_because: [reason] });
  });
});

describe("LineageLedger", () => {
  let root: string;
  let plansDir: string;
  let ledger: LineageLedger;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-lineage-"));
    plansDir = join(root, "plans");
    ledger = new LineageLedger(plansDir);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const lineage = (touched = ["src/a.ts"]) => deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", touchedPaths: touched });

  function reserveInput(lineageId: string, digest: string, key: string, extra: Partial<ReserveReviewRoundInput> = {}): ReserveReviewRoundInput {
    return {
      repoKey: REPO_KEY, lineageId, artifactDigest: digest, reviewerKey: key, subtaskId: key, jobId: `${key}@${digest}`,
      harness: "codex", model: "gpt-x", vendor: "openai", baseCommit: "base1", touchedPaths: ["src/a.ts"], ...extra,
    };
  }

  async function runRound(lineageId: string, digest: string, reviewers: Reviewer[], extra: Partial<ReserveReviewRoundInput> = {}) {
    const reservations = [];
    for (const reviewer of reviewers) reservations.push(expectOk(await ledger.reserveReviewRound(reserveInput(lineageId, digest, reviewer.key, extra))));
    let last;
    for (const [index, reviewer] of reviewers.entries()) {
      last = await ledger.recordReviewOutcome({
        repoKey: REPO_KEY, lineageId, reservationToken: reservations[index].reservation_token,
        contract: reviewer.contract ?? "valid", ...(reviewer.verdict ? { verdict: reviewer.verdict } : {}),
      });
    }
    return { reservations, last: last! };
  }

  describe("persistence", () => {
    it("writes <plansDir>/lineage/<repoKey>.json with private modes and the lock under lineage/.locks", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "unified_review", verdict: approve() }]);
      const path = join(plansDir, LINEAGE_DIR_NAME, `${REPO_KEY}.json`);
      expect(ledger.storePath(REPO_KEY)).toBe(path);
      const stored = JSON.parse(await readFile(path, "utf8"));
      expect(stored).toMatchObject({ schema_version: 1, repo_key: REPO_KEY });
      expect(stored.lineages[id].status).toBe("approved");
      if (process.platform !== "win32") {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect((await stat(join(plansDir, LINEAGE_DIR_NAME))).mode & 0o777).toBe(0o700);
      }
      expect((await lstat(join(plansDir, LINEAGE_DIR_NAME, ".locks"))).isDirectory()).toBe(true);
      expect((await new LineageLedger(plansDir).getLineage(REPO_KEY, id))?.status).toBe("approved");
    });

    it("survives PlanLedger.pruneOldPlans of expired plans and a tiny size cap", async () => {
      const plans = new PlanLedger(plansDir);
      await plans.savePlan(minimalPlan("old", { expires_at: new Date(Date.now() - DAY_MS).toISOString() }));
      const id = lineage();
      await runRound(id, "d1", [{ key: "r", verdict: reject([item("A")]) }]);
      const result = await plans.pruneOldPlans({ retentionDays: 1, maxTotalBytes: 1, now: Date.now() + 30 * DAY_MS });
      expect(result.removed).toBe(1);
      expect(await plans.loadPlan("old")).toBeUndefined();
      expect((await ledger.getLineage(REPO_KEY, id))?.rounds).toHaveLength(1);
      expect(await plans.listPlans()).toEqual([]);
    });

    it("refuses a symlinked store and fails closed on a malformed one", async () => {
      const dir = join(plansDir, LINEAGE_DIR_NAME);
      await mkdir(dir, { recursive: true });
      const target = join(root, "elsewhere.json");
      await writeFile(target, JSON.stringify({ schema_version: 1, repo_key: REPO_KEY, updated_at: "x", lineages: {} }));
      await symlink(target, join(dir, `${REPO_KEY}.json`));
      await expect(ledger.loadStore(REPO_KEY)).rejects.toThrow(/symlink/);
      await rm(join(dir, `${REPO_KEY}.json`));
      await writeFile(join(dir, `${REPO_KEY}.json`), "{not json");
      await expect(ledger.loadStore(REPO_KEY)).rejects.toThrow(/not valid JSON/);
      await writeFile(join(dir, `${REPO_KEY}.json`), JSON.stringify({ schema_version: 1, repo_key: "other", updated_at: "x", lineages: {} }));
      await expect(ledger.reserveReviewRound(reserveInput(lineage(), "d1", "r"))).rejects.toThrow(/malformed/);
    });

    it("rejects unsafe repository keys and lineage IDs", async () => {
      await expect(ledger.getLineage("../escape", lineage())).rejects.toThrow(/repository key/);
      await expect(ledger.getLineage(REPO_KEY, "__proto__")).rejects.toThrow(/lineage ID/);
    });

    it("waits for the interprocess lock and times out while another live process holds it", async () => {
      const locks = join(plansDir, LINEAGE_DIR_NAME, ".locks");
      await mkdir(locks, { recursive: true });
      await writeFile(join(locks, `${REPO_KEY}.lock`), JSON.stringify({ pid: process.pid, token: "other", created_at: Date.now() }));
      const blocked = new LineageLedger(plansDir, { lockWaitMs: 40 });
      await expect(blocked.reserveReviewRound(reserveInput(lineage(), "d1", "r")))
        .rejects.toThrow(`Timed out waiting for the lineage ledger lock of repository ${REPO_KEY}.`);
    });

    it("evicts only closed and approved lineages when the store grows past its bound", async () => {
      const dir = join(plansDir, LINEAGE_DIR_NAME);
      await mkdir(dir, { recursive: true });
      const lineages: Record<string, LineageEntry> = {};
      for (let index = 0; index < MAX_LINEAGES_PER_REPO + 5; index++) {
        const id = deriveLineageId({ repoKey: REPO_KEY, contextId: `ctx-${index}` });
        lineages[id] = storedEntry(id, index < 3 ? "exhausted" : "closed", `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.${String(index).padStart(3, "0")}Z`);
      }
      await writeFile(join(dir, `${REPO_KEY}.json`), JSON.stringify({ schema_version: 1, repo_key: REPO_KEY, updated_at: "x", lineages }));
      await ledger.linkJobToLineage(REPO_KEY, lineage(), { jobId: "author-1", kind: "author" });
      const stored = await ledger.listLineages(REPO_KEY);
      expect(stored).toHaveLength(MAX_LINEAGES_PER_REPO);
      expect(stored.filter((entry) => entry.status === "exhausted")).toHaveLength(3);
      expect(stored.some((entry) => entry.lineage_id === lineage() && entry.status === "active")).toBe(true);
    });
  });

  describe("rounds and convergence", () => {
    it("approves on a unanimous first round", async () => {
      const id = lineage();
      const { last } = await runRound(id, "d1", [{ key: "spec_review", verdict: approve() }, { key: "code_review", verdict: approve() }]);
      expect(last.entry).toMatchObject({ status: "approved", base_rounds: 3, ceiling: 4 });
      expect(last.entry!.rounds[0]).toMatchObject({ round: 1, status: "completed", all_approved: true });
      expect(last.entry!.rounds[0].reviewers).toHaveLength(2);
    });

    it("lets parallel peers of one artifact join the same round without S1 firing between them", async () => {
      const id = lineage();
      const spec = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec_review")));
      const code = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code_review")));
      expect([spec.round, code.round]).toEqual([1, 1]);
      expect(code.joined).toBe(true);
      const afterSpec = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: spec.reservation_token, contract: "valid", verdict: approve() });
      expect(afterSpec.entry?.rounds[0].status).toBe("open");
      expect(afterSpec.entry?.status).toBe("active");
      const afterCode = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: code.reservation_token, contract: "valid", verdict: reject([item("A")]) });
      expect(afterCode.entry?.status).toBe("active");
      expect(afterCode.entry?.rounds[0]).toMatchObject({ status: "completed", all_approved: false, new_in_round: ["A"] });
      // Round 2 peers on the repaired artifact share round 2.
      const r2a = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "spec_review_r2")));
      const r2b = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "code_review_r2")));
      expect([r2a.round, r2b.round, r2b.prior_open_ids]).toEqual([2, 2, ["A"]]);
      expect(r2a.repair_scope).toEqual(["src/a.ts"]);
    });

    it("lets a sequential peer reopen a completed round, and refuses the same reviewer's second valid verdict", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "spec_review", verdict: approve() }]);
      expect((await ledger.getLineage(REPO_KEY, id))?.status).toBe("approved");
      const { last } = await runRound(id, "d1", [{ key: "code_review", verdict: reject([item("A")]) }]);
      expect(last.entry).toMatchObject({ status: "active" });
      expect(last.entry!.rounds).toHaveLength(1);
      expect(last.entry!.rounds[0].open_blockers.map((b) => b.finding_id)).toEqual(["A"]);
    });

    it("refuses opening a new artifact round while the previous one is still under review", async () => {
      const id = lineage();
      expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
      expect(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2"))).toMatchObject({ ok: false, refused: "prior_round_open", round: 1 });
    });

    it("S1: refuses a no-op repair before spending a round and keeps refusing with the same packet", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "unified_review", verdict: reject([item("A")]) }]);
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "repair-1", kind: "repair", touchedPaths: ["src/a.ts"] });
      const refused = await ledger.reserveReviewRound(reserveInput(id, "d1", "unified_review_r2"));
      expect(refused.ok).toBe(false);
      if (refused.ok || !("exhausted" in refused)) throw new Error("expected exhaustion");
      expect(refused.exhausted).toMatchObject({
        lineage_id: id, reason: "no_op_repair", rounds_used: 1, base_rounds: 3, ceiling: 4, blockers_per_round: [1],
        closed_per_round: [0], last_fingerprint: "d1", next_step: "ask_user",
        earned_round: { status: "not_evaluated", ineligible_because: [] },
      });
      expect(refused.exhausted.open_blockers).toEqual([
        { finding_id: "A", severity: "medium", file: "src/a.ts", description: "Handle the A edge case in the parser module", grounded: true },
      ]);
      expect(refused.exhausted.reviewers).toEqual([{
        round: 1, job_id: "unified_review@d1", subtask_id: "unified_review", harness: "codex", model: "gpt-x", vendor: "openai",
        decision: "request_changes", contract: "valid",
      }]);
      const entry = await ledger.getLineage(REPO_KEY, id);
      expect(entry).toMatchObject({ status: "exhausted", exhausted_reason: "no_op_repair" });
      expect(entry!.rounds).toHaveLength(1);
      const again = await ledger.reserveReviewRound(reserveInput(id, "d9", "anyone"));
      expect(again).toEqual({ ok: false, lineage_id: id, exhausted: refused.exhausted });
    });

    it("S1: the same reviewer coming back to the same artifact after a blocking verdict is a no-op repair", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "unified_review", verdict: reject([item("A")]) }]);
      const refused = await ledger.reserveReviewRound(reserveInput(id, "d1", "unified_review", { jobId: "rerun" }));
      expect(refused).toMatchObject({ ok: false, exhausted: { reason: "no_op_repair" } });
    });

    it("S2: exhausts as stalled when two consecutive rounds from round 3 close nothing", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A"), item("B")]) }]);
      await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A"), item("B")]) }]);
      const { last } = await runRound(id, "d3", [{ key: "r3", verdict: reject([item("A"), item("B")]) }]);
      expect(last.entry).toMatchObject({ status: "exhausted", exhausted_reason: "stalled", earned_round_status: "not_evaluated" });
      expect(last.exhausted).toMatchObject({ reason: "stalled", rounds_used: 3, blockers_per_round: [2, 2, 2], closed_per_round: [0, 0, 0] });
      expect(await ledger.reserveReviewRound(reserveInput(id, "d4", "r4"))).toMatchObject({ ok: false, exhausted: { reason: "stalled" } });
    });

    it("S2 needs n >= 3: a zero-closure round 2 alone does not stall", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A")]) }]);
      const { last } = await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A")]) }]);
      expect(last.entry?.status).toBe("active");
    });

    async function earnConfirmation(id: string): Promise<void> {
      await runRound(id, "d1", [{ key: "spec", verdict: reject([item("A", "high"), item("B")]) }, { key: "code", verdict: reject([item("C"), item("B", "low", { blocking: true })]) }]);
      await runRound(id, "d2", [{ key: "spec_r2", verdict: reject([item("B")]) }, { key: "code_r2", verdict: reject([item("C")], { closed: ["A"] }) }]);
      const { last } = await runRound(id, "d3", [{ key: "unified_r3", verdict: reject([item("C")], { closed: ["B"] }) }]);
      expect(last.entry).toMatchObject({ status: "active", earned_round_status: "eligible", ineligible_because: [], earned_round_used: false });
      expect(last.entry!.rounds.map((round) => round.open_blockers.length)).toEqual([3, 2, 1]);
    }

    it("earns exactly one confirmation round with a single reviewer, and approves only a clean unanimous pass", async () => {
      const id = lineage();
      await earnConfirmation(id);
      const confirmation = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "confirm")));
      expect(confirmation).toMatchObject({ round: 4, is_confirmation: true, base_rounds: 3, ceiling: 4, prior_open_ids: ["C"] });
      expect((await ledger.getLineage(REPO_KEY, id))).toMatchObject({ earned_round_used: true, earned_round_status: "used" });
      expect(await ledger.reserveReviewRound(reserveInput(id, "d4", "second"))).toMatchObject({ ok: false, refused: "confirmation_single_reviewer" });
      const result = await ledger.recordReviewOutcome({
        repoKey: REPO_KEY, lineageId: id, reservationToken: confirmation.reservation_token, contract: "valid",
        verdict: approve({ verification: { executed: ["npm test"] } }),
      });
      expect(result.entry).toMatchObject({ status: "approved" });
      expect(result.entry!.rounds[3].reviewers[0].approval_evidence).toBe("verified");
      expect(result.exhausted).toBeUndefined();
    });

    it.each([
      ["request_changes", reject([item("C")]), "valid"],
      ["block", { decision: "block", reasons: ["unsafe"], must_fix: [] } as VerdictContract, "valid"],
      ["approve with an open blocker", approve({ must_fix: [item("Z", "medium")] }), "valid"],
      ["invalid contract", undefined, "invalid"],
    ] as const)("fails the confirmation round on %s and never grants round 5", async (_label, verdict, contract) => {
      const id = lineage();
      await earnConfirmation(id);
      const confirmation = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "confirm")));
      const result = await ledger.recordReviewOutcome({
        repoKey: REPO_KEY, lineageId: id, reservationToken: confirmation.reservation_token, contract,
        ...(verdict ? { verdict } : {}),
      });
      expect(result.entry).toMatchObject({ status: "exhausted", exhausted_reason: "confirmation_failed" });
      expect(result.exhausted).toMatchObject({ reason: "confirmation_failed", rounds_used: 4, next_step: "ask_user", earned_round: { status: "used" } });
      expect(await ledger.reserveReviewRound(reserveInput(id, "d5", "again"))).toMatchObject({ ok: false, exhausted: { reason: "confirmation_failed" } });
    });

    it("S1 also guards the confirmation round: an unchanged artifact after round K is a no-op repair", async () => {
      const id = lineage();
      await earnConfirmation(id);
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "repair-3", kind: "repair" });
      expect(await ledger.reserveReviewRound(reserveInput(id, "d3", "confirm"))).toMatchObject({ ok: false, exhausted: { reason: "no_op_repair" } });
    });

    it("exhausts at K with the exact ineligible_because list", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A"), item("B")]) }]);
      await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A"), item("B")]) }]);
      const { last } = await runRound(id, "d3", [{
        key: "r3",
        verdict: { decision: "block", reasons: ["unsafe"], must_fix: [item("B", "high"), item("X"), item("Y", "medium", { description: "fix it", file: undefined })] },
      }]);
      expect(last.entry).toMatchObject({ status: "exhausted", exhausted_reason: "budget_exhausted", earned_round_status: "ineligible" });
      const expected = ["block_decision_present", "open_blockers_not_in_1_to_2", "no_strict_blocker_shrinkage", "critical_or_high_open", "too_many_new_blockers", "ungrounded_open_blocker"];
      expect(last.entry!.ineligible_because).toEqual(expected);
      expect(last.exhausted).toMatchObject({ reason: "budget_exhausted", earned_round: { status: "ineligible", ineligible_because: expected } });
    });

    it("fast tier: hard 2 rounds and never a bonus", async () => {
      const id = lineage();
      const extra = { tier: "fast" as const, repairAllowance: 1 };
      await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A")]) }], extra);
      const { last } = await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A")]) }], extra);
      expect(last.entry).toMatchObject({ base_rounds: 2, ceiling: 2, status: "exhausted", exhausted_reason: "budget_exhausted" });
      expect(last.entry!.ineligible_because).toEqual(["tier_or_budget_disallows_bonus", "no_strict_blocker_shrinkage", "zero_blockers_closed"]);
    });

    it("a 1-round cap exhausts after round 1 without a bonus", async () => {
      const id = lineage();
      const { last } = await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
      expect(last.entry).toMatchObject({ base_rounds: 1, ceiling: 1, status: "exhausted", exhausted_reason: "budget_exhausted" });
      expect(last.entry!.ineligible_because).toContain("tier_or_budget_disallows_bonus");
    });

    it("tightens the budget for a later plan but never loosens it", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A")]) }], { maxReviewRounds: 2 });
      const r2 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2", { maxReviewRounds: 5 })));
      expect([r2.base_rounds, r2.ceiling]).toEqual([2, 2]);
    });

    it("a fresh plan on the same surface resolves to the same exhausted lineage (no plan_id bypass)", async () => {
      const first = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", touchedPaths: ["src/a.ts"], contextId: "plan-A" });
      await runRound(first, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
      const second = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", touchedPaths: ["./src/a.ts"], contextId: "plan-B" });
      expect(second).toBe(first);
      expect(await ledger.reserveReviewRound(reserveInput(second, "d7", "fresh", { planId: "plan-B" })))
        .toMatchObject({ ok: false, exhausted: { reason: "budget_exhausted" } });
    });
  });

  describe("reservations", () => {
    it("is idempotent per job and per recorded token", async () => {
      const id = lineage();
      const first = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
      const again = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
      expect(again).toMatchObject({ reservation_token: first.reservation_token, already_reserved: true, round: 1 });
      const recorded = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: first.reservation_token, contract: "valid", verdict: approve() });
      expect(recorded.recorded).toBe(true);
      const repeat = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: first.reservation_token, contract: "valid", verdict: reject([item("A")]) });
      expect(repeat).toMatchObject({ recorded: false, round: 1, entry: { status: "approved" } });
      expect(await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: lineage(["other.ts"]), reservationToken: "nope", contract: "valid" }))
        .toEqual({ recorded: false });
    });

    it("refuses a second reservation of the same reviewer in one round", async () => {
      const id = lineage();
      expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "job-1" })));
      expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "job-2" }))).toMatchObject({ ok: false, refused: "duplicate_reviewer" });
    });

    it("rolls back a brand-new round so the next reservation reuses its number", async () => {
      const id = lineage();
      const reserved = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
      expect(await ledger.releaseReviewRoundReservation(REPO_KEY, id, reserved.reservation_token)).toBe(true);
      expect(await ledger.releaseReviewRoundReservation(REPO_KEY, id, reserved.reservation_token)).toBe(false);
      // The admission created the lineage and nothing else references it: the empty entry and its links are gone.
      expect(await ledger.getLineage(REPO_KEY, id)).toBeUndefined();
      expect((await ledger.loadStore(REPO_KEY)).candidate_to_lineage ?? {}).toEqual({});
      expect(expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r", { jobId: "other" }))).round).toBe(1);
    });

    it("releasing the confirmation reservation restores the earned round", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "a", verdict: reject([item("A"), item("B"), item("C")]) }]);
      await runRound(id, "d2", [{ key: "b", verdict: reject([item("B"), item("C")]) }]);
      await runRound(id, "d3", [{ key: "c", verdict: reject([item("C")]) }]);
      const confirmation = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "confirm")));
      expect(confirmation.is_confirmation).toBe(true);
      await ledger.releaseReviewRoundReservation(REPO_KEY, id, confirmation.reservation_token);
      const entry = await ledger.getLineage(REPO_KEY, id);
      expect(entry).toMatchObject({ earned_round_used: false, earned_round_status: "eligible", status: "active", artifact_digest: "d3" });
      expect(entry!.rounds).toHaveLength(3);
      expect(expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "confirm", { jobId: "retry" }))).round).toBe(4);
    });

    it("releasing a late peer of a reopened round restores the round's verdict", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "spec", verdict: approve() }]);
      const late = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code")));
      expect((await ledger.getLineage(REPO_KEY, id))?.status).toBe("active");
      await ledger.releaseReviewRoundReservation(REPO_KEY, id, late.reservation_token);
      expect((await ledger.getLineage(REPO_KEY, id))?.status).toBe("approved");
    });

    it("lets a contract re-run of the same reviewer supersede its invalid outcome", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r", contract: "invalid" }]);
      expect((await ledger.getLineage(REPO_KEY, id))?.rounds[0].has_invalid_verdict).toBe(true);
      const { last } = await runRound(id, "d1", [{ key: "r", verdict: approve() }], { jobId: "r-retry" });
      expect(last.entry).toMatchObject({ status: "approved" });
      expect(last.entry!.rounds[0].reviewers).toHaveLength(1);
    });

    it("reserves parallel peers atomically across ledger instances", async () => {
      const id = lineage();
      const other = new LineageLedger(plansDir);
      const results = await Promise.all(["a", "b", "c", "d"].map((key, index) =>
        (index % 2 ? other : ledger).reserveReviewRound(reserveInput(id, "d1", key))));
      const granted = results.map(expectOk);
      expect(granted.map((result) => result.round)).toEqual([1, 1, 1, 1]);
      expect(new Set(granted.map((result) => result.reservation_token)).size).toBe(4);
      const entry = await ledger.getLineage(REPO_KEY, id);
      expect(entry!.rounds).toHaveLength(1);
      expect(entry!.active_reservations).toHaveLength(4);
    });
  });

  describe("lookups and integration gate", () => {
    it("finds lineages by job, touched-path overlap and exhaustion, and gates integration", async () => {
      const exhaustedId = lineage(["src/a.ts", "src/b.ts"]);
      await ledger.linkJobToLineage(REPO_KEY, exhaustedId, {
        jobId: "author-1", kind: "author", baseCommit: "base1", touchedPaths: ["src/a.ts", "src/b.ts"], artifactDigest: "d1", worktreePath: "/tmp/wt",
      });
      await runRound(exhaustedId, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1, touchedPaths: ["src/a.ts", "src/b.ts"] });
      const okId = lineage(["docs/readme.md"]);
      await ledger.linkJobToLineage(REPO_KEY, okId, { jobId: "author-2", kind: "author", baseCommit: "base1", touchedPaths: ["docs/readme.md"] });

      expect((await ledger.findLineageByJobId(REPO_KEY, "author-1"))?.lineage_id).toBe(exhaustedId);
      expect((await ledger.findLineageByJobId(REPO_KEY, "r@d1"))?.lineage_id).toBe(exhaustedId);
      expect(await ledger.findLineageByJobId(REPO_KEY, "missing")).toBeUndefined();

      expect((await ledger.findLineageByTouchedOverlap(REPO_KEY, ["./src/a.ts"], "base1"))?.lineage_id).toBe(exhaustedId);
      expect((await ledger.findLineageByTouchedOverlap(REPO_KEY, ["docs/readme.md", "docs/other.md"], "base1"))?.lineage_id).toBe(okId);
      expect(await ledger.findLineageByTouchedOverlap(REPO_KEY, ["src/a.ts"], "base2")).toBeUndefined();
      expect(await ledger.findLineageByTouchedOverlap(REPO_KEY, ["lib/x.ts"], "base1")).toBeUndefined();

      expect((await ledger.findExhaustedLineagesForJobs(REPO_KEY, ["author-2", "author-1"])).map((entry) => entry.lineage_id)).toEqual([exhaustedId]);
      const refused = await ledger.checkIntegrationAllowed(REPO_KEY, ["author-2", "author-1"]);
      expect(refused).toMatchObject({ allowed: false, exhausted: { lineage_id: exhaustedId, reason: "budget_exhausted", next_step: "ask_user" } });
      expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-2"])).toMatchObject({ allowed: true, lineages: [{ lineage_id: okId }] });
      const linked = await ledger.getLineage(REPO_KEY, exhaustedId);
      expect(linked).toMatchObject({ worktree_path: "/tmp/wt", touched_paths: ["src/a.ts", "src/b.ts"] });
    });

    it("closes an applied lineage, keeps an exhausted one exhausted, and reopens a closed one as a new generation", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
      expect(await ledger.markLineageClosed(REPO_KEY, id, "applied")).toMatchObject({ status: "closed", closed_reason: "applied" });
      const reopened = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r", { jobId: "new-cycle" })));
      expect(reopened.round).toBe(1);
      expect((await ledger.getLineage(REPO_KEY, id))?.generation).toBe(1);

      const stuck = lineage(["src/stuck.ts"]);
      await runRound(stuck, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
      expect(await ledger.markLineageClosed(REPO_KEY, stuck, "superseded")).toMatchObject({ status: "exhausted" });
      expect(await ledger.markLineageClosed(REPO_KEY, stuck, "superseded", { force: true })).toMatchObject({ status: "closed" });
      expect(await ledger.markLineageClosed(REPO_KEY, lineage(["nowhere.ts"]), "applied")).toBeUndefined();
    });
  });

  describe("Phase 2B review findings", () => {
    const storeFile = () => join(plansDir, LINEAGE_DIR_NAME, `${REPO_KEY}.json`);
    async function writeRawStore(store: Record<string, unknown>): Promise<void> {
      await mkdir(join(plansDir, LINEAGE_DIR_NAME), { recursive: true });
      await writeFile(storeFile(), JSON.stringify({ schema_version: 1, repo_key: REPO_KEY, updated_at: "x", lineages: {}, ...store }));
    }
    async function editStore(edit: (store: { lineages: Record<string, LineageEntry> }) => void): Promise<void> {
      const store = JSON.parse(await readFile(storeFile(), "utf8"));
      edit(store);
      await writeFile(storeFile(), JSON.stringify(store));
    }
    const exhaustedOf = (result: ReserveReviewRoundResult) => {
      if (result.ok || !("exhausted" in result)) throw new Error(`expected exhaustion: ${JSON.stringify(result)}`);
      return result.exhausted;
    };

    describe("M6: scope matching returns every applicable lineage", () => {
      it("matches globs with the repository's scope semantics", async () => {
        const id = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", scope: ["src/**/*.ts"] });
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", baseCommit: "base1", scope: ["src/**/*.ts"] });
        expect((await ledger.findApplicableLineages(REPO_KEY, { touchedPaths: ["src/dir/new.ts"], baseCommit: "base1" })).map((e) => e.lineage_id)).toEqual([id]);
        expect(await ledger.findApplicableLineages(REPO_KEY, { touchedPaths: ["src/dir/readme.md"], baseCommit: "base1" })).toEqual([]);
        // A directory holding the glob's static prefix intersects it.
        expect(await ledger.findApplicableLineages(REPO_KEY, { scope: ["src"], baseCommit: "base1" })).toHaveLength(1);
        expect(await ledger.findApplicableLineages(REPO_KEY, { touchedPaths: ["docs/x.ts"], baseCommit: "base1" })).toEqual([]);
      });

      it("intersects a directory with a glob that can match files inside it, and keeps disjoint extension globs apart", async () => {
        const id = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", scope: ["src/**/*.ts"] });
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", baseCommit: "base1", scope: ["src/**/*.ts"] });
        for (const directory of ["src/dir", "src/dir/", "src/dir/nested"]) {
          expect((await ledger.findApplicableLineages(REPO_KEY, { touchedPaths: [directory], baseCommit: "base1" })).map((e) => e.lineage_id), directory)
            .toEqual([id]);
        }
        expect(await ledger.findApplicableLineages(REPO_KEY, { scope: ["src/**/*.js"], baseCommit: "base1" })).toEqual([]);
        expect(await ledger.findApplicableLineages(REPO_KEY, { scope: ["src/**/*.d.ts"], baseCommit: "base1" })).toHaveLength(1);
      });

      it.each([
        [["src/dir"], ["src/**/*.ts"], true],
        [["src/dir/"], ["src/**/*.ts"], true],
        [["src"], ["src/**/*.ts"], true],
        [["src/dir/new.ts"], ["src/**/*.ts"], true],
        [["src/**/*.ts"], ["src/**/*.js"], false],
        [["src/**/*.js"], ["src/**/*.ts"], false],
        [["src/*.ts"], ["src/*.js"], false],
        [["src/**/*.ts"], ["src/**/*.d.ts"], true],
        [["src/**/*.{ts,tsx}"], ["src/ui/*.tsx"], true],
        [["src/**/*.{ts,tsx}"], ["src/ui/*.js"], false],
        [["src/a/**"], ["src/b/*.ts"], false],
        [["src/*"], ["src/a/b.ts"], true],
        [["src/dir/readme.md"], ["src/**/*.ts"], false],
        [["docs/x.ts"], ["src/**/*.ts"], false],
        [["src/a.ts"], ["src/b.ts"], false],
        [["src"], ["src/a.ts"], true],
      ])("surfacesIntersect(%j, %j) is %s", (target, tracked, expected) => {
        expect(surfacesIntersect(target, tracked)).toBe(expected);
        expect(surfacesIntersect(tracked, target)).toBe(expected);
      });

      it("counts any real intersection, with no share threshold", async () => {
        const many = Array.from({ length: 10 }, (_, index) => `src/f${index}.ts`);
        const id = lineage(many);
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", baseCommit: "base1", touchedPaths: many });
        const target = ["src/f3.ts", ...Array.from({ length: 9 }, (_, index) => `lib/g${index}.ts`)];
        expect((await ledger.findLineageByTouchedOverlap(REPO_KEY, target, "base1"))?.lineage_id).toBe(id);
      });

      it("never hides an exhausted lineage behind a better-matching active one", async () => {
        const active = lineage(["src/a.ts", "src/b.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, active, { jobId: "a1", kind: "author", baseCommit: "base1", touchedPaths: ["src/a.ts", "src/b.ts"] });
        const exhausted = lineage(["src/b.ts", "src/c.ts"]);
        await runRound(exhausted, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1, touchedPaths: ["src/b.ts", "src/c.ts"] });
        const found = await ledger.findApplicableLineages(REPO_KEY, { touchedPaths: ["src/a.ts", "src/b.ts"], baseCommit: "base1" });
        expect(found.map((entry) => [entry.lineage_id, entry.status])).toEqual([[exhausted, "exhausted"], [active, "active"]]);
        expect((await ledger.findLineageByTouchedOverlap(REPO_KEY, ["src/a.ts", "src/b.ts"], "base1"))?.lineage_id).toBe(exhausted);
      });

      it("keeps distinct deliverables separate when their scopes intersect", async () => {
        const api = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", artifactKey: "api", scope: ["src"] });
        const ui = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", artifactKey: "ui", scope: ["src"] });
        await ledger.linkJobToLineage(REPO_KEY, api, { jobId: "api-1", baseCommit: "base1", artifactKey: "api", scope: ["src"] });
        await ledger.linkJobToLineage(REPO_KEY, ui, { jobId: "ui-1", baseCommit: "base1", artifactKey: "ui", scope: ["src"] });
        const query = { touchedPaths: ["src/a.ts"], baseCommit: "base1" };
        expect((await ledger.findApplicableLineages(REPO_KEY, { ...query, artifactKey: "api" })).map((e) => e.lineage_id)).toEqual([api]);
        expect(await ledger.findApplicableLineages(REPO_KEY, query)).toHaveLength(2);
      });
    });

    it("M7: keeps every usable worktree of a lineage and resolves an older one", async () => {
      const id = lineage();
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "w1", kind: "author", worktreePath: "/tmp/wt-one" });
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "w2", kind: "repair", worktreePath: "/tmp/wt-two" });
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "w3", kind: "repair", worktreePath: "/tmp/wt-one" });
      const entry = await ledger.getLineage(REPO_KEY, id);
      expect(entry).toMatchObject({ worktree_path: "/tmp/wt-one", worktree_paths: ["/tmp/wt-two", "/tmp/wt-one"] });
      expect((await ledger.findLineagesByWorktreePath(REPO_KEY, "/tmp/wt-two/sub/dir")).map((e) => e.lineage_id)).toEqual([id]);
      expect(await ledger.findLineagesByWorktreePath(REPO_KEY, "/tmp/wt-twofold")).toEqual([]);
      // A store written before `worktree_paths` existed still resolves through `worktree_path`.
      await editStore((store) => { delete store.lineages[id].worktree_paths; store.lineages[id].worktree_path = "/tmp/legacy"; });
      expect((await ledger.findLineagesByWorktreePath(REPO_KEY, "/tmp/legacy")).map((e) => e.lineage_id)).toEqual([id]);
    });

    it("M7: never evicts a worktree still on disk; reclaims only vanished ones, else refuses the new link", async () => {
      const id = lineage();
      const worktree = (index: number) => join(root, "worktrees", `wt-${index}`);
      for (let index = 0; index < MAX_WORKTREE_PATHS_PER_LINEAGE; index++) {
        await mkdir(worktree(index), { recursive: true });
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: `w${index}`, kind: index === 0 ? "author" : "repair", worktreePath: worktree(index) });
      }
      const overflow = worktree(MAX_WORKTREE_PATHS_PER_LINEAGE);
      await mkdir(overflow, { recursive: true });
      // Every remembered worktree still exists: the 33rd link is refused instead of silently dropping the first one.
      await expect(ledger.linkJobToLineage(REPO_KEY, id, { jobId: "w-overflow", kind: "repair", worktreePath: overflow }))
        .rejects.toThrow(LineageCapacityError);
      expect((await ledger.findLineagesByWorktreePath(REPO_KEY, join(worktree(0), "src"))).map((e) => e.lineage_id)).toEqual([id]);
      expect((await ledger.getLineage(REPO_KEY, id))!.job_ids).not.toContain("w-overflow");
      // Once one worktree is gone from disk, only that one is reclaimed.
      await rm(worktree(5), { recursive: true });
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "w-overflow", kind: "repair", worktreePath: overflow });
      const entry = await ledger.getLineage(REPO_KEY, id);
      expect(entry!.worktree_paths).toHaveLength(MAX_WORKTREE_PATHS_PER_LINEAGE);
      expect(entry!.worktree_paths).not.toContain(worktree(5));
      expect(entry!.worktree_paths).toEqual(expect.arrayContaining([worktree(0), worktree(1), overflow]));
      expect(entry!.worktree_path).toBe(overflow);
      expect((await ledger.findLineagesByWorktreePath(REPO_KEY, worktree(0))).map((e) => e.lineage_id)).toEqual([id]);
    }, 60_000);

    describe("M10: release rolls back the whole admission", () => {
      it("restores budget, status and fingerprint of a new round and never persists a refused admission", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A")]) }]);
        expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "late", { maxReviewRounds: 1 }))).toMatchObject({ ok: true, joined: true });
        const late = (await ledger.getLineage(REPO_KEY, id))!.active_reservations[0];
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, late.reservation_token);
        const r2 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2", { maxReviewRounds: 2 })));
        expect([r2.base_rounds, r2.ceiling]).toEqual([2, 2]);
        // A refused admission (another version while round 2 is open) persists nothing, not even its tighter budget.
        expect(await ledger.reserveReviewRound(reserveInput(id, "d3", "r3", { maxReviewRounds: 1 }))).toMatchObject({ refused: "prior_round_open" });
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ base_rounds: 2, ceiling: 2 });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, r2.reservation_token);
        const entry = await ledger.getLineage(REPO_KEY, id);
        expect(entry).toMatchObject({ status: "active", base_rounds: 3, ceiling: 4, artifact_digest: "d1", earned_round_status: "not_evaluated" });
        expect(entry!.rounds).toHaveLength(1);
        expect(entry!.job_ids).not.toContain("r2@d2");
      });

      it("restores an approved lineage's budget after a late peer is released", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "spec", verdict: approve() }]);
        const late = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code", { maxReviewRounds: 1 })));
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "active", base_rounds: 1 });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, late.reservation_token);
        const entry = await ledger.getLineage(REPO_KEY, id);
        expect(entry).toMatchObject({ status: "approved", base_rounds: 3, ceiling: 4 });
        expect(entry!.rounds[0]).toMatchObject({ status: "completed", all_approved: true });
      });

      it("keeps concurrent peers untouched and lets the last one out roll the round back", async () => {
        const id = lineage();
        const creator = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec")));
        const peer = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code")));
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, creator.reservation_token);
        const during = await ledger.getLineage(REPO_KEY, id);
        expect(during!.rounds).toHaveLength(1);
        expect(during!.active_reservations.map((r) => r.reservation_token)).toEqual([peer.reservation_token]);
        expect(during!.active_reservations[0].rollback).toMatchObject({ created_round: true, created_lineage: true });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, peer.reservation_token);
        expect(await ledger.getLineage(REPO_KEY, id)).toBeUndefined();
      });

      it("a released creator never discards a concurrent peer's recorded outcome", async () => {
        const id = lineage();
        const creator = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec")));
        const peer = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code")));
        await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: peer.reservation_token, contract: "valid", verdict: reject([item("A")]) });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, creator.reservation_token);
        const entry = await ledger.getLineage(REPO_KEY, id);
        expect(entry!.rounds[0]).toMatchObject({ status: "completed", new_in_round: ["A"] });
        expect(entry!.rounds[0].reviewers.map((r) => r.reviewer_key)).toEqual(["code"]);
      });

      it("takes back exactly the touched paths, plan IDs, scope and base commit the admission added", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "author", kind: "author", touchedPaths: ["src/a.ts"], planId: "plan-1" });
        const admitted = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", {
          touchedPaths: ["src/a.ts", "src/new.ts"], planId: "plan-2", scope: ["src"],
        })));
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({
          touched_paths: ["src/a.ts", "src/new.ts"], plan_ids: ["plan-1", "plan-2"], scope: ["src"], base_commit: "base1",
        });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, admitted.reservation_token);
        const entry = await ledger.getLineage(REPO_KEY, id);
        expect(entry).toMatchObject({ touched_paths: ["src/a.ts"], plan_ids: ["plan-1"], job_ids: ["author"], rounds: [] });
        expect(entry).not.toHaveProperty("scope");
        expect(entry).not.toHaveProperty("base_commit");
      });

      it("takes back only the expected peers the released admission added to its round", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "code", verdict: reject([item("A")]) }], { expectedPeers: ["code", "spec"] });
        const late = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", { expectedPeers: ["code", "spec", "ui"] })));
        expect((await ledger.getLineage(REPO_KEY, id))!.rounds[0].expected_peers).toEqual(["code", "spec", "ui"]);
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, late.reservation_token);
        const entry = await ledger.getLineage(REPO_KEY, id);
        expect(entry!.rounds[0]).toMatchObject({ status: "open", expected_peers: ["code", "spec"] });
        expect(entry!.active_reservations).toEqual([]);
      });

      it("never takes back additions a concurrent peer or a recorded review still claims, and only those", async () => {
        const id = lineage();
        const extra = { touchedPaths: ["src/a.ts", "src/x.ts"], planId: "plan-9" };
        const creator = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", extra)));
        const peer = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code", extra)));
        // The creator leaves first: what the outstanding peer also asserted passes to it instead of vanishing under it.
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, creator.reservation_token);
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ touched_paths: ["src/a.ts", "src/x.ts"], plan_ids: ["plan-9"] });
        // Two more peers join, adding y.ts and w.ts; the "ux" peer asserts y.ts too and records, the "code" peer records.
        const joiner = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "ui", { touchedPaths: ["src/a.ts", "src/w.ts", "src/y.ts"] })));
        const claimant = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "ux", { touchedPaths: ["src/y.ts"] })));
        await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: claimant.reservation_token, contract: "valid", verdict: reject([item("A")]) });
        await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: peer.reservation_token, contract: "valid", verdict: reject([item("A")]) });
        // The joiner's release keeps what recorded reviews claimed (a.ts, x.ts, y.ts, plan-9) and takes back w.ts, which only it added.
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, joiner.reservation_token);
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({
          touched_paths: ["src/a.ts", "src/x.ts", "src/y.ts"], plan_ids: ["plan-9"], status: "active",
        });
      });

      it("a link that asserts the same paths keeps them when the admission that first added them is released", async () => {
        const id = lineage();
        const admitted = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", { touchedPaths: ["src/a.ts", "src/z.ts"] })));
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "author-z", kind: "author", touchedPaths: ["src/z.ts"] });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, admitted.reservation_token);
        expect((await ledger.getLineage(REPO_KEY, id))!.touched_paths).toEqual(["src/z.ts"]);
      });
    });

    it("M12: a fast tier clamps a persisted standard budget to 2 rounds", async () => {
      const id = lineage();
      await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", tier: "standard" });
      const reserved = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { tier: "fast", repairAllowance: 3, maxReviewRounds: 4 })));
      expect([reserved.base_rounds, reserved.ceiling]).toEqual([2, 2]);
    });

    describe("M12: a fast-tier caller never gets past round 2, even on a standard lineage", () => {
      async function standardLineageAtRoundThree(id: string) {
        await runRound(id, "d1", [{ key: "a", verdict: reject([item("A"), item("B"), item("C")]) }], { tier: "standard" });
        await runRound(id, "d2", [{ key: "b", verdict: reject([item("B"), item("C")]) }], { tier: "standard" });
      }

      it("refuses a fast-tier reviewer joining an open round 3 and leaves the standard lineage untouched", async () => {
        const id = lineage();
        await standardLineageAtRoundThree(id);
        const third = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d3", "c", { tier: "standard" })));
        expect(third.round).toBe(3);
        const before = await ledger.getLineage(REPO_KEY, id);
        const packet = exhaustedOf(await ledger.reserveReviewRound(reserveInput(id, "d3", "fast-peer", { tier: "fast" })));
        expect(packet).toMatchObject({ lineage_id: id, reason: "budget_exhausted", base_rounds: 3, ceiling: 4, next_step: "ask_user" });
        expect(packet.ledger_path).toBe(storeFile());
        // Nothing persisted: budget, status, history and the outstanding reservation are exactly as before.
        expect(await ledger.getLineage(REPO_KEY, id)).toEqual(before);
      });

      it("refuses a fast-tier reviewer opening round 4 while a standard reviewer still earns the confirmation round", async () => {
        const id = lineage();
        await standardLineageAtRoundThree(id);
        await runRound(id, "d3", [{ key: "c", verdict: reject([item("C")]) }], { tier: "standard" });
        const before = await ledger.getLineage(REPO_KEY, id);
        expect(before).toMatchObject({ status: "active", earned_round_status: "eligible", base_rounds: 3, ceiling: 4 });
        expect(exhaustedOf(await ledger.reserveReviewRound(reserveInput(id, "d4", "fast-confirm", { tier: "fast" }))).reason).toBe("budget_exhausted");
        expect(await ledger.getLineage(REPO_KEY, id)).toEqual(before);
        expect(expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "confirm", { tier: "standard" })))).toMatchObject({ round: 4, is_confirmation: true });
      });

      it("still lets a fast-tier reviewer join round 2 of a standard lineage", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "a", verdict: reject([item("A")]) }], { tier: "standard" });
        expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "b", { tier: "standard" })));
        expect(expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "fast-peer", { tier: "fast" })))).toMatchObject({ round: 2, joined: true });
      });
    });

    describe("M8: owner liveness is per OS process, never per isolate", () => {
      it("never classifies a live worker thread's owner in this process as dead", async () => {
        // A real worker thread of this process mints its own owner token, which this isolate has never seen.
        const worker = new Worker(`
          const { parentPort } = require("node:worker_threads");
          const { randomUUID } = require("node:crypto");
          parentPort.postMessage({ pid: process.pid, token: randomUUID(), started_at: new Date().toISOString() });
          setInterval(() => {}, 60_000);
        `, { eval: true });
        try {
          const [minted] = await once(worker, "message") as [Omit<LineageOwner, "host_id">];
          const owner: LineageOwner = { ...minted, host_id: currentHostId() };
          expect(owner.pid).toBe(process.pid);
          expect(isLineageOwnerAlive(owner)).toBe(true);
          const id = lineage();
          const held = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "worker-review", { owner })));
          expect(await ledger.reapDeadReservations(REPO_KEY)).toEqual([]);
          expect((await ledger.getLineage(REPO_KEY, id))!.active_reservations.map((r) => r.reservation_token)).toEqual([held.reservation_token]);
          // The worker's integration claim is never taken over by the main thread either.
          expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner })).toMatchObject({ ok: true });
          expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: mintLineageOwner() })).toMatchObject({ ok: false, held_by: owner });
        } finally {
          await worker.terminate();
        }
      });

      it("still proves dead: a retired token, an earlier process that had this PID, and a PID that is gone", () => {
        const retired = mintLineageOwner();
        expect(isLineageOwnerAlive(retired)).toBe(true);
        retireLineageOwner(retired);
        expect(isLineageOwnerAlive(retired)).toBe(false);
        const processStart = Date.now() - process.uptime() * 1000;
        const earlier = { pid: process.pid, host_id: currentHostId(), token: "previous-incarnation", started_at: new Date(processStart - 60_000).toISOString() };
        expect(isLineageOwnerAlive(earlier)).toBe(false);
        expect(isLineageOwnerAlive({ ...earlier, started_at: "unknown" })).toBe(true);
        const gone = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
        expect(isLineageOwnerAlive({ pid: gone, host_id: currentHostId(), token: "gone", started_at: new Date().toISOString() })).toBe(false);
        expect(isLineageOwnerAlive({ pid: gone, host_id: "another-host", token: "remote", started_at: new Date().toISOString() })).toBe(true);
      });

      it.skipIf(process.platform !== "linux")("treats a live PID that started after the owner as a reused PID", () => {
        const owner = { pid: process.ppid, host_id: currentHostId(), token: "before-boot", started_at: "1971-01-01T00:00:00.000Z" };
        expect(isLineageOwnerAlive(owner)).toBe(false);
        expect(isLineageOwnerAlive({ ...owner, started_at: new Date().toISOString() })).toBe(true);
      });
    });

    it("M11: an idempotent retry fsyncs the store directory a crashed write never synced", async () => {
      class CrashBeforeDirectorySync extends LineageLedger {
        failSync = false;
        syncs = 0;
        protected override async syncStoreDirectory(path: string): Promise<void> {
          this.syncs++;
          if (this.failSync) throw Object.assign(new Error("simulated crash before the directory fsync"), { code: "EIO" });
          await super.syncStoreDirectory(path);
        }
      }
      const crashing = new CrashBeforeDirectorySync(plansDir);
      const id = lineage();
      const reserved = expectOk(await crashing.reserveReviewRound(reserveInput(id, "d1", "r")));
      const outcome: RecordReviewOutcomeInput = {
        repoKey: REPO_KEY, lineageId: id, reservationToken: reserved.reservation_token, contract: "valid", verdict: approve(),
      };
      crashing.failSync = true;
      await expect(crashing.recordReviewOutcome(outcome)).rejects.toThrow(/simulated crash/);
      // The rename already made the outcome visible on disk.
      expect((await ledger.getLineage(REPO_KEY, id))!.rounds[0].reviewers).toHaveLength(1);
      crashing.failSync = false;
      crashing.syncs = 0;
      expect(await crashing.recordReviewOutcome(outcome)).toMatchObject({ recorded: false, round: 1, entry: { status: "approved" } });
      expect(crashing.syncs).toBe(1);
      // An unknown token acknowledges nothing, so it syncs nothing either.
      crashing.syncs = 0;
      expect(await crashing.recordReviewOutcome({ ...outcome, reservationToken: "unknown" })).toMatchObject({ recorded: false });
      expect(crashing.syncs).toBe(0);
    });

    describe("M13: confirmation needs a known, comparable, changed digest", () => {
      it("never earns confirmation when the rounds carry no digest, and reports last_fingerprint as unavailable", async () => {
        const id = lineage();
        const none = { artifactDigest: undefined };
        await runRound(id, "", [{ key: "a", verdict: reject([item("A"), item("B"), item("C")]) }], none);
        await runRound(id, "", [{ key: "b", verdict: reject([item("B"), item("C")]) }], none);
        const { last } = await runRound(id, "", [{ key: "c", verdict: reject([item("C")]) }], none);
        expect(last.entry).toMatchObject({ status: "exhausted", exhausted_reason: "budget_exhausted", earned_round_status: "ineligible" });
        expect(last.entry!.ineligible_because).toEqual(["missing_artifact_digest"]);
        expect(last.exhausted).toMatchObject({ last_fingerprint: "unavailable", earned_round: { ineligible_because: ["missing_artifact_digest"] } });
      });

      it.each([
        ["an incomparable digest", "s1:" + "e".repeat(64), "incomparable_artifact_digest"],
        ["no digest", undefined, "missing_artifact_digest"],
      ])("refuses the confirmation round on %s", async (_label, digest, reason) => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "a", verdict: reject([item("A"), item("B"), item("C")]) }]);
        await runRound(id, "d2", [{ key: "b", verdict: reject([item("B"), item("C")]) }]);
        await runRound(id, "d3", [{ key: "c", verdict: reject([item("C")]) }]);
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ earned_round_status: "eligible" });
        const packet = exhaustedOf(await ledger.reserveReviewRound(reserveInput(id, "d4", "confirm", { artifactDigest: digest })));
        expect(packet).toMatchObject({ reason: "budget_exhausted", rounds_used: 3, last_fingerprint: "d3", earned_round: { status: "ineligible", ineligible_because: [reason] } });
        expect(packet.ledger_path).toBe(storeFile());
      });
    });

    describe("M15: approving-peer replay is final_verdict, not S1", () => {
      it("refuses an approving peer's replay without exhausting, while a blocking peer's repeat is S1", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "spec", verdict: approve() }, { key: "code", verdict: reject([item("A")]) }]);
        const replay = await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", { jobId: "spec-replay" }));
        expect(replay).toMatchObject({ ok: false, refused: "final_verdict" });
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "active" });
        expect(exhaustedOf(await ledger.reserveReviewRound(reserveInput(id, "d1", "code", { jobId: "code-repeat" }))).reason).toBe("no_op_repair");
      });

      it("checks the approving peer's replay before S1 even after a repair was linked on the unchanged version", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "spec", verdict: approve() }, { key: "code", verdict: reject([item("A")]) }]);
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "repair-1", kind: "repair" });
        // Peer A already approved d1: its replay is final_verdict and never exhausts the lineage.
        expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", { jobId: "spec-r2" })))
          .toMatchObject({ ok: false, refused: "final_verdict", round: 1 });
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "active" });
        // A genuine new review attempt on the version the repair left unchanged is still S1.
        expect(exhaustedOf(await ledger.reserveReviewRound(reserveInput(id, "d1", "ui", { jobId: "ui-r2" }))).reason).toBe("no_op_repair");
      });

      it("the blocking peer repeating itself after a linked no-op repair is S1", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "spec", verdict: approve() }, { key: "code", verdict: reject([item("A")]) }]);
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "repair-1", kind: "repair" });
        expect(exhaustedOf(await ledger.reserveReviewRound(reserveInput(id, "d1", "code", { jobId: "code-r2" }))).reason).toBe("no_op_repair");
      });
    });

    describe("M16: wave finalization with expected peers", () => {
      const wave = { expectedPeers: ["spec_review", "code_review"] };

      it("holds a fast first peer's verdict until every expected peer recorded", async () => {
        const id = lineage();
        const spec = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec_review", wave)));
        const afterSpec = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: spec.reservation_token, contract: "valid", verdict: approve() });
        expect(afterSpec.entry).toMatchObject({ status: "active" });
        expect(afterSpec.entry!.rounds[0]).toMatchObject({ status: "open", expected_peers: ["spec_review", "code_review"] });
        const code = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code_review", wave)));
        expect(code).toMatchObject({ round: 1, joined: true });
        const afterCode = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: code.reservation_token, contract: "valid", verdict: approve() });
        expect(afterCode.entry).toMatchObject({ status: "approved" });
      });

      it("defers terminal round-K exhaustion while a sequential peer has not run yet", async () => {
        const id = lineage();
        const extra = { maxReviewRounds: 1, expectedPeers: ["spec_review", "code_review", "ui_review"] };
        const { last } = await runRound(id, "d1", [{ key: "spec_review", verdict: reject([item("A")]) }], extra);
        expect(last.entry).toMatchObject({ status: "active" });
        expect(last.exhausted).toBeUndefined();
        await runRound(id, "d1", [{ key: "code_review", verdict: approve() }], extra);
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "active" });
        const { last: final } = await runRound(id, "d1", [{ key: "ui_review", verdict: approve() }], extra);
        expect(final.entry).toMatchObject({ status: "exhausted", exhausted_reason: "budget_exhausted" });
        expect(final.entry!.rounds[0].reviewers.map((r) => r.reviewer_key)).toEqual(["spec_review", "code_review", "ui_review"]);
      });

      it("finalizes a wave whose remaining expected peer never ran", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "spec_review", verdict: reject([item("A")]) }], wave);
        expect(await ledger.reserveReviewRound(reserveInput(id, "d2", "spec_review_r2"))).toMatchObject({ refused: "prior_round_open" });
        const finalized = await ledger.finalizeRound(REPO_KEY, id);
        expect(finalized?.rounds[0]).toMatchObject({ status: "completed", new_in_round: ["A"] });
        expect(expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "spec_review_r2"))).round).toBe(2);
      });
    });

    it.each(["invalid", "missing"] as const)("M17: S2 stalls on consecutive zero-closure rounds of %s verdicts", async (contract) => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r1", contract }]);
      await runRound(id, "d2", [{ key: "r2", contract }]);
      const { last } = await runRound(id, "d3", [{ key: "r3", contract }]);
      expect(last.entry).toMatchObject({ status: "exhausted", exhausted_reason: "stalled" });
      expect(last.exhausted).toMatchObject({ reason: "stalled", blockers_per_round: [0, 0, 0], closed_per_round: [0, 0, 0] });
    });

    describe("M25: durable candidate links, generations, claims and reservation owners", () => {
      it("never forgets a producer of an exhausted lineage after 300 later links", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "producer-0", kind: "author" });
        await runRound(id, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
        for (let index = 1; index <= 300; index++) await ledger.linkJobToLineage(REPO_KEY, id, { jobId: `producer-${index}`, kind: "repair" });
        const entry = await ledger.getLineage(REPO_KEY, id);
        expect(entry!.job_ids).toHaveLength(256);
        expect(entry!.job_ids).not.toContain("producer-0");
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["producer-0"])).toMatchObject({ allowed: false, exhausted: { lineage_id: id } });
        expect((await ledger.findLineageByJobId(REPO_KEY, "producer-0"))?.lineage_id).toBe(id);
        // A rich candidate whose record names the lineage is refused even without any link.
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, [{ jobId: "unlinked", lineageId: id }])).toMatchObject({ allowed: false });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, [{ jobId: "unlinked" }])).toEqual({ allowed: true, lineages: [] });
      }, 60_000);

      it("bumps the generation on close and links candidates to their generation", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen0", kind: "author" });
        await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
        expect(await ledger.markLineageClosed(REPO_KEY, id, "applied")).toMatchObject({ status: "closed", generation: 1 });
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen1", kind: "author" });
        const links = (await ledger.loadStore(REPO_KEY)).candidate_to_lineage!;
        expect(links.gen0).toMatchObject({ lineage_id: id, generation: 0, kind: "author" });
        expect(links.gen1).toMatchObject({ lineage_id: id, generation: 1 });
      });

      it("gates only candidates of the exhausted generation, never an applied generation-0 candidate", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen0", kind: "author" });
        await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
        await ledger.markLineageClosed(REPO_KEY, id, "applied");
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen1", kind: "author" });
        await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "exhausted", generation: 1 });
        // The generation-0 candidate was reviewed and approved in its own cycle; the new cycle's exhaustion is not its gate.
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["gen0"])).toMatchObject({ allowed: true });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["gen1"])).toMatchObject({ allowed: false, exhausted: { lineage_id: id } });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["gen0", "gen1"])).toMatchObject({ allowed: false });
        // A rich ref naming the lineage is gated by its own generation; the job link's generation wins when the ref has none.
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, [{ jobId: "unlinked", lineageId: id, generation: 0 }])).toMatchObject({ allowed: true });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, [{ jobId: "unlinked", lineageId: id, generation: 1 }])).toMatchObject({ allowed: false });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, [{ jobId: "gen0", lineageId: id }])).toMatchObject({ allowed: true });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, [{ jobId: "gen1", lineageId: id }])).toMatchObject({ allowed: false });
      });

      it("claims lineages for one integration at a time and takes over a dead owner's claim", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author" });
        const first = { pid: 101, host_id: "h", token: "first", started_at: "t" };
        const second = { pid: 202, host_id: "h", token: "second", started_at: "t" };
        expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: first, isOwnerAlive: () => true })).toMatchObject({ ok: true });
        expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: second, isOwnerAlive: () => true }))
          .toEqual({ ok: false, lineage_id: id, held_by: first });
        expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: second, isOwnerAlive: (owner) => owner.token !== "first" })).toMatchObject({ ok: true });
        expect(await ledger.releaseIntegrationClaim(REPO_KEY, "first")).toBe(0);
        expect(await ledger.releaseIntegrationClaim(REPO_KEY, "second")).toBe(1);
      });

      it("records reservation owners and reaps only dead owners' reservations, with rollback", async () => {
        const id = lineage();
        const live = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "live")));
        const dead = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "dead", { owner: { pid: 999_999, host_id: "h", token: "gone", started_at: "t" } })));
        const owners = (await ledger.getLineage(REPO_KEY, id))!.active_reservations.map((r) => r.owner);
        expect(owners[0]).toMatchObject({ pid: process.pid, token: expect.any(String) });
        const reaped = await ledger.reapDeadReservations(REPO_KEY, (owner) => owner.token !== "gone");
        expect(reaped).toEqual([{ lineage_id: id, reservation_token: dead.reservation_token, owner: { pid: 999_999, host_id: "h", token: "gone", started_at: "t" } }]);
        expect((await ledger.getLineage(REPO_KEY, id))!.active_reservations.map((r) => r.reservation_token)).toEqual([live.reservation_token]);
      });
    });

    describe("M29: storage fails closed on anything but a missing directory", () => {
      it("reads an empty store when the directories do not exist", async () => {
        expect((await ledger.loadStore(REPO_KEY)).lineages).toEqual({});
      });

      it.each([
        ["the plans directory is a symlink", async () => { await mkdir(join(root, "real")); await symlink(join(root, "real"), plansDir); }],
        ["the plans directory is a file", async () => { await writeFile(plansDir, "x"); }],
        ["the lineage directory is a symlink", async () => { await mkdir(join(root, "real-lineage"), { recursive: true }); await mkdir(plansDir); await symlink(join(root, "real-lineage"), join(plansDir, LINEAGE_DIR_NAME)); }],
        ["the lineage directory is a file", async () => { await mkdir(plansDir); await writeFile(join(plansDir, LINEAGE_DIR_NAME), "x"); }],
      ])("throws when %s", async (_label, arrange) => {
        await arrange();
        await expect(ledger.loadStore(REPO_KEY)).rejects.toThrow(/must be a real directory/);
        await expect(ledger.reserveReviewRound(reserveInput(lineage(), "d1", "r"))).rejects.toThrow(/real directory/);
      });

      it("rejects unsafe repository keys", async () => {
        for (const key of ["a/b", "a\\b", "..", "a\u0000b", ""]) await expect(ledger.loadStore(key)).rejects.toThrow(/repository key/);
      });
    });

    describe("M30: persisted state-machine invariants", () => {
      it.each([
        ["a fast tier with a bonus ceiling", (entry: LineageEntry) => { entry.tier = "fast"; entry.ceiling = 3; }, /fast tier/],
        ["base rounds above the hard ceiling", (entry: LineageEntry) => { entry.base_rounds = 5; entry.ceiling = 5; }, /base_rounds 5/],
        ["a ceiling below base rounds", (entry: LineageEntry) => { entry.ceiling = 2; }, /ceiling 2/],
        ["a dangling reservation", (entry: LineageEntry) => { entry.active_reservations[0].round = 7; }, /missing round 7/],
        ["an approval with open blockers", (entry: LineageEntry) => {
          entry.active_reservations = []; entry.rounds[0].status = "completed"; entry.status = "approved";
          entry.rounds[0].open_blockers = [canonical("A")];
        }, /approved without/],
        ["out-of-sequence round numbers", (entry: LineageEntry) => { entry.rounds[0].round = 2; entry.active_reservations[0].round = 2; }, /out of sequence/],
        ["an exhausted lineage without a reason", (entry: LineageEntry) => { entry.active_reservations = []; entry.rounds[0].status = "completed"; entry.status = "exhausted"; }, /exhausted_reason/],
        ["another repository's entry", (entry: LineageEntry) => { entry.repo_key = "git_other"; }, /another repository/],
        ["a closed lineage still holding a reservation", (entry: LineageEntry) => { entry.status = "closed"; entry.closed_reason = "applied"; }, /closed with 1 active reservation/],
        ["a closed lineage with an open round and no reservations", (entry: LineageEntry) => {
          entry.active_reservations = []; entry.status = "closed"; entry.closed_reason = "applied";
        }, /closed with unfinished round 1/],
        ["a closed lineage with a completed round that never finished", (entry: LineageEntry) => {
          entry.active_reservations = []; entry.rounds[0].status = "completed"; delete entry.rounds[0].completed_at; entry.status = "closed"; entry.closed_reason = "applied";
        }, /closed with unfinished round 1/],
        ["an exhausted lineage still holding a reservation", (entry: LineageEntry) => { entry.status = "exhausted"; entry.exhausted_reason = "budget_exhausted"; }, /exhausted with 1 active reservation/],
      ])("refuses a store with %s", async (_label, corrupt, message) => {
        const id = lineage();
        expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
        await editStore((store) => corrupt(store.lineages[id]));
        await expect(ledger.loadStore(REPO_KEY)).rejects.toThrow(message);
        await expect(ledger.reserveReviewRound(reserveInput(id, "d2", "x"))).rejects.toThrow(/malformed/);
      });
    });

    it("M31: refuses a brand-new lineage when every slot is active or exhausted, but keeps serving existing ones", async () => {
      const lineages: Record<string, LineageEntry> = {};
      for (let index = 0; index < MAX_LINEAGES_PER_REPO; index++) {
        const id = deriveLineageId({ repoKey: REPO_KEY, contextId: `full-${index}` });
        lineages[id] = storedEntry(id, index % 2 ? "active" : "exhausted", "2026-01-01T00:00:00.000Z");
      }
      await writeRawStore({ lineages });
      await expect(ledger.reserveReviewRound(reserveInput(lineage(), "d1", "r"))).rejects.toThrow(/refusing to start another/);
      await expect(ledger.linkJobToLineage(REPO_KEY, lineage(), { jobId: "new" })).rejects.toThrow(LineageCapacityError);
      const existing = deriveLineageId({ repoKey: REPO_KEY, contextId: "full-1" });
      const granted = expectOk(await ledger.reserveReviewRound({ ...reserveInput(existing, "d1", "r"), touchedPaths: undefined }));
      const recorded = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: existing, reservationToken: granted.reservation_token, contract: "valid", verdict: approve() });
      expect(recorded.entry).toMatchObject({ status: "approved" });
      expect(await ledger.listLineages(REPO_KEY)).toHaveLength(MAX_LINEAGES_PER_REPO);
    });
  });

  describe("Phase 2B round-3 review findings (Pass A)", () => {
    async function earnConfirmationRound(id: string): Promise<void> {
      await runRound(id, "d1", [{ key: "spec", verdict: reject([item("A", "high"), item("B")]) }, { key: "code", verdict: reject([item("C"), item("B", "low", { blocking: true })]) }]);
      await runRound(id, "d2", [{ key: "spec_r2", verdict: reject([item("B")]) }, { key: "code_r2", verdict: reject([item("C")], { closed: ["A"] }) }]);
      const { last } = await runRound(id, "d3", [{ key: "unified_r3", verdict: reject([item("C")], { closed: ["B"] }) }]);
      expect(last.entry).toMatchObject({ status: "active", earned_round_status: "eligible" });
    }

    async function editRawStore(edit: (store: { lineages: Record<string, LineageEntry> }) => void): Promise<void> {
      const store = JSON.parse(await readFile(ledger.storePath(REPO_KEY), "utf8"));
      edit(store);
      await writeFile(ledger.storePath(REPO_KEY), JSON.stringify(store));
    }

    describe("M6: glob surfaces intersect exactly, explicit directories stay directories", () => {
      it.each([
        [["src/**/[ab].ts"], ["src/**/[cd].ts"], false],
        [["src/**/[ab].ts"], ["src/**/[bc].ts"], true],
        [["src/[a-c].ts"], ["src/[d-f].ts"], false],
        [["src/[a-c].ts"], ["src/[c-f].ts"], true],
        [["src/[!a].ts"], ["src/a.ts"], false],
        [["src/[^a].ts"], ["src/b.ts"], true],
        [["src/[!a].ts"], ["src/[a].ts"], false],
        [["src/[!ab].ts"], ["src/[a-c].ts"], true],
        [["src/[!a-z].ts"], ["src/[b-y].ts"], false],
        [["src/?.ts"], ["src/ab.ts"], false],
        [["src/a?.ts"], ["src/*b.ts"], true],
        [["src/*.ts"], ["src/[!x]*.js"], false],
        [["src/a*[0-9].ts"], ["src/*b[a-f].ts"], false],
        [["src/dir.v1/"], ["src/**/*.ts"], true],
        [["src/dir.v1/"], ["src/dir.v1/a.ts"], true],
        [["src/dir.v1"], ["src/dir.v1/a.ts"], true],
        [["src/dir.v1/"], ["src/dir.v2/a.ts"], false],
        [["src/dir.v1/"], ["src/**/[ab].ts"], true],
        [["src/dir.v1/"], ["lib/**/*.ts"], false],
      ])("surfacesIntersect(%j, %j) is %s", (target, tracked, expected) => {
        expect(surfacesIntersect(target, tracked)).toBe(expected);
        expect(surfacesIntersect(tracked, target)).toBe(expected);
      });

      it("finds a lineage tracking a glob from an explicit directory whose name has dots", async () => {
        const id = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", scope: ["src/**/*.ts"] });
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", baseCommit: "base1", scope: ["src/**/*.ts"] });
        expect((await ledger.findApplicableLineages(REPO_KEY, { touchedPaths: ["src/dir.v1/"], baseCommit: "base1" })).map((e) => e.lineage_id))
          .toEqual([id]);
        const classes = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", scope: ["src/**/[ab].ts"] });
        await ledger.linkJobToLineage(REPO_KEY, classes, { jobId: "a2", kind: "author", baseCommit: "base1", scope: ["src/**/[ab].ts"] });
        expect((await ledger.findApplicableLineages(REPO_KEY, { scope: ["src/**/[cd].ts"], baseCommit: "base1" })).map((e) => e.lineage_id))
          .toEqual([id]);
      });
    });

    describe("M10: a release takes back exactly what only it added, whoever recorded meanwhile", () => {
      it("removes A's sole additions after concurrent reviewer B recorded approve, and settles the round as approved", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "author", kind: "author", touchedPaths: ["src/a.ts"], planId: "plan-1", baseCommit: "base1" });
        const a = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "A", {
          touchedPaths: ["src/a.ts", "refused.ts"], planId: "refused-plan", expectedPeers: ["phantom"],
        })));
        const b = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "B")));
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({
          touched_paths: ["refused.ts", "src/a.ts"], plan_ids: ["plan-1", "refused-plan"], rounds: [{ expected_peers: ["phantom"] }],
        });
        const recorded = await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: b.reservation_token, contract: "valid", verdict: approve() });
        expect(recorded.entry!.rounds[0].status).toBe("open");
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, a.reservation_token);
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry.touched_paths).toEqual(["src/a.ts"]);
        expect(entry.plan_ids).toEqual(["plan-1"]);
        expect(entry.rounds[0]).not.toHaveProperty("expected_peers");
        expect(entry.rounds[0]).toMatchObject({ status: "completed", all_approved: true });
        expect(entry).toMatchObject({ status: "approved", active_reservations: [] });
      });

      it("keeps what an outstanding peer or the recorded reviewer asserted, and the expected peer that is really reserved", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "author", kind: "author", touchedPaths: ["src/a.ts"], baseCommit: "base1" });
        const a = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "A", {
          touchedPaths: ["src/a.ts", "kept.ts", "gone.ts", "owned.ts"], planId: "shared-plan", expectedPeers: ["C", "phantom"],
        })));
        const b = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "B", { touchedPaths: ["owned.ts"] })));
        const c = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "C", { touchedPaths: ["kept.ts"], planId: "shared-plan" })));
        await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: b.reservation_token, contract: "valid", verdict: approve() });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, a.reservation_token);
        const during = (await ledger.getLineage(REPO_KEY, id))!;
        expect(during.touched_paths).toEqual(["kept.ts", "owned.ts", "src/a.ts"]);
        expect(during.plan_ids).toEqual(["shared-plan"]);
        expect(during.rounds[0]).toMatchObject({ status: "open", expected_peers: ["C"] });
        // C inherited what it asserted: its own release now takes kept.ts, the plan and its own expected-peer entry back.
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, c.reservation_token);
        const after = (await ledger.getLineage(REPO_KEY, id))!;
        expect(after.touched_paths).toEqual(["owned.ts", "src/a.ts"]);
        expect(after).not.toHaveProperty("plan_ids");
        expect(after).toMatchObject({ status: "approved", rounds: [{ status: "completed", all_approved: true }] });
      });
    });

    describe.skipIf(process.platform === "win32")("M11/M27: a refused directory fsync is never acknowledged on POSIX", () => {
      afterEach(() => { fsFaults.deniedDirectory = undefined; });

      it("M11: an idempotent recordReviewOutcome retry rejects when opening the store directory fails with EACCES", async () => {
        const id = lineage();
        const reserved = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
        const outcome: RecordReviewOutcomeInput = {
          repoKey: REPO_KEY, lineageId: id, reservationToken: reserved.reservation_token, contract: "valid", verdict: approve(),
        };
        expect(await ledger.recordReviewOutcome(outcome)).toMatchObject({ recorded: true });
        fsFaults.deniedDirectory = ledger.getLineageDir();
        await expect(ledger.recordReviewOutcome(outcome)).rejects.toMatchObject({ code: "EACCES" });
        fsFaults.deniedDirectory = undefined;
        expect(await ledger.recordReviewOutcome(outcome)).toMatchObject({ recorded: false, round: 1, entry: { status: "approved" } });
      });

      it("M27: an idempotent markLineageClosed retry (already closed, or a newer generation) rejects on EACCES", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
        expect(await ledger.markLineageClosed(REPO_KEY, id, "applied", { generation: 0 })).toMatchObject({ status: "closed", generation: 1 });
        fsFaults.deniedDirectory = ledger.getLineageDir();
        await expect(ledger.markLineageClosed(REPO_KEY, id, "applied", { generation: 0 })).rejects.toMatchObject({ code: "EACCES" });
        await expect(ledger.markLineageClosed(REPO_KEY, id, "applied")).rejects.toMatchObject({ code: "EACCES" });
        fsFaults.deniedDirectory = undefined;
        expect(await ledger.markLineageClosed(REPO_KEY, id, "applied", { generation: 0 })).toMatchObject({ status: "closed", generation: 1 });
        expect(await ledger.markLineageClosed(REPO_KEY, id, "applied")).toMatchObject({ status: "closed", generation: 1 });
      });

      it("a first write whose directory fsync is refused with EACCES rejects too", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a0", kind: "author" });
        fsFaults.deniedDirectory = ledger.getLineageDir();
        await expect(ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author" })).rejects.toMatchObject({ code: "EACCES" });
      });
    });

    describe("M16: the earned confirmation round settles on its single reviewer", () => {
      it("never records expected peers on a confirmation round and approves as soon as review1 approves", async () => {
        const id = lineage();
        await earnConfirmationRound(id);
        const confirmation = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "review1", { expectedPeers: ["review1", "review2"] })));
        expect(confirmation).toMatchObject({ round: 4, is_confirmation: true });
        expect((await ledger.getLineage(REPO_KEY, id))!.rounds[3]).not.toHaveProperty("expected_peers");
        expect(await ledger.reserveReviewRound(reserveInput(id, "d4", "review2", { expectedPeers: ["review1", "review2"] })))
          .toMatchObject({ ok: false, refused: "confirmation_single_reviewer" });
        const result = await ledger.recordReviewOutcome({
          repoKey: REPO_KEY, lineageId: id, reservationToken: confirmation.reservation_token, contract: "valid", verdict: approve(),
        });
        expect(result.entry!.rounds[3]).toMatchObject({ round: 4, is_confirmation: true, status: "completed", all_approved: true });
        expect(result.entry).toMatchObject({ status: "approved" });
      });

      it.each([
        ["approve", approve(), "approved"],
        ["request_changes", reject([item("C")]), "exhausted"],
      ] as const)("settles a stored confirmation round that still lists peers once its reviewer returns %s", async (_label, verdict, status) => {
        const id = lineage();
        await earnConfirmationRound(id);
        const confirmation = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d4", "review1")));
        // A round persisted by an older version with peers it would never admit.
        await editRawStore((store) => { store.lineages[id].rounds[3].expected_peers = ["review1", "review2"]; });
        const result = await ledger.recordReviewOutcome({
          repoKey: REPO_KEY, lineageId: id, reservationToken: confirmation.reservation_token, contract: "valid", verdict,
        });
        expect(result.entry!.rounds[3].status).toBe("completed");
        expect(result.entry!.status).toBe(status);
      });
    });

    describe("M25: a worktree belongs to the generation it was linked in", () => {
      it.each(["active", "exhausted"] as const)("never resolves a generation-0 worktree to the reopened %s generation 1", async (status) => {
        const id = lineage();
        const gen0 = join(root, "wt-gen0");
        const gen1 = join(root, "wt-gen1");
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen0", kind: "author", worktreePath: gen0 });
        await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
        expect((await ledger.findLineagesByWorktreePath(REPO_KEY, gen0)).map((e) => e.lineage_id)).toEqual([id]);
        await ledger.markLineageClosed(REPO_KEY, id, "superseded");
        // Closed: invisible by default, found by supersede detection through the worktree of the cycle that closed.
        expect(await ledger.findLineagesByWorktreePath(REPO_KEY, gen0)).toEqual([]);
        expect((await ledger.findLineagesByWorktreePath(REPO_KEY, gen0, { includeClosed: true })).map((e) => e.lineage_id)).toEqual([id]);
        if (status === "active") {
          expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2")));
        } else {
          await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
        }
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen1", kind: "repair", worktreePath: gen1 });
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry).toMatchObject({ status, generation: 1 });
        expect(entry.worktree_generations).toEqual([{ path: gen0, generation: 0 }, { path: gen1, generation: 1 }]);
        expect(await ledger.findLineagesByWorktreePath(REPO_KEY, gen0)).toEqual([]);
        expect(await ledger.findLineagesByWorktreePath(REPO_KEY, join(gen0, "src"), { includeClosed: true })).toEqual([]);
        expect((await ledger.findLineagesByWorktreePath(REPO_KEY, gen1)).map((e) => e.lineage_id)).toEqual([id]);
        expect((await ledger.findLineagesByWorktreePath(REPO_KEY, gen0, { includeHistoricalGenerations: true })).map((e) => e.lineage_id)).toEqual([id]);
      });

      it("reads an untagged legacy worktree as generation 0", async () => {
        const id = lineage();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "legacy", kind: "author", worktreePath: "/tmp/legacy-wt" });
        await editRawStore((store) => { delete store.lineages[id].worktree_generations; });
        expect((await ledger.findLineagesByWorktreePath(REPO_KEY, "/tmp/legacy-wt")).map((e) => e.lineage_id)).toEqual([id]);
        await editRawStore((store) => { store.lineages[id].generation = 1; });
        expect(await ledger.findLineagesByWorktreePath(REPO_KEY, "/tmp/legacy-wt")).toEqual([]);
      });

      it("restores the closed history with its generation tags when a reopen is rolled back", async () => {
        const id = lineage();
        const gen0 = join(root, "wt-gen0");
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "gen0", kind: "author", worktreePath: gen0 });
        await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
        await ledger.markLineageClosed(REPO_KEY, id, "superseded");
        const reopened = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2")));
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, reopened.reservation_token);
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry).toMatchObject({ status: "closed", generation: 1, worktree_generations: [{ path: gen0, generation: 0 }] });
        expect((await ledger.findLineagesByWorktreePath(REPO_KEY, gen0, { includeClosed: true })).map((e) => e.lineage_id)).toEqual([id]);
      });
    });
  });

  describe("Phase 2B round-4 review findings (Pass 4A)", () => {
    describe("M6: an explicit directory scope keeps its trailing slash when it is stored", () => {
      it("stores 'src/dir.v1/' as a directory on a new lineage and still finds it from a glob", async () => {
        const id = lineage(["src/dir.v1/x.ts"]);
        const entry = await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", baseCommit: "base1", scope: ["src/dir.v1/"] });
        expect(entry.scope).toEqual(["src/dir.v1/"]);
        expect((await ledger.getLineage(REPO_KEY, id))!.scope).toEqual(["src/dir.v1/"]);
        expect((await ledger.findApplicableLineages(REPO_KEY, { scope: ["src/**/*.ts"], baseCommit: "base1" })).map((e) => e.lineage_id))
          .toEqual([id]);
      });

      it("keeps the slash when the scope is merged into a lineage that had none", async () => {
        const id = lineage(["lib/other.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a1", kind: "author", baseCommit: "base1", touchedPaths: ["lib/other.ts"] });
        expect((await ledger.getLineage(REPO_KEY, id))!.scope).toBeUndefined();
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "a2", kind: "repair", baseCommit: "base1", scope: ["src/dir.v1/"] });
        expect((await ledger.getLineage(REPO_KEY, id))!.scope).toEqual(["src/dir.v1/"]);
        expect((await ledger.findApplicableLineages(REPO_KEY, { scope: ["src/**/*.ts"], baseCommit: "base1" })).map((e) => e.lineage_id))
          .toEqual([id]);
      });
    });

    describe("M10: a rollback never resurrects a path that was evicted after its only adder was released", () => {
      it("restores the original 512 seeds, not the phantom path A added and B evicted", async () => {
        const id = lineage();
        const seeds = Array.from({ length: 512 }, (_, index) => `p${String(index).padStart(3, "0")}.txt`);
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "author", kind: "author", baseCommit: "base1", touchedPaths: seeds });
        expect((await ledger.getLineage(REPO_KEY, id))!.touched_paths).toEqual(seeds);
        const a = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "A", { touchedPaths: ["aaa-phantom.txt"] })));
        expect((await ledger.getLineage(REPO_KEY, id))!.touched_paths).toContain("aaa-phantom.txt");
        const b = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "B", { touchedPaths: ["zzz-b.txt"] })));
        const afterB = (await ledger.getLineage(REPO_KEY, id))!.touched_paths!;
        expect(afterB).not.toContain("aaa-phantom.txt");
        expect(afterB).toContain("zzz-b.txt");
        expect(afterB).toHaveLength(512);
        const c = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "C", { touchedPaths: ["p100.txt"] })));
        await ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: c.reservation_token, contract: "valid", verdict: approve() });
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, a.reservation_token);
        expect((await ledger.getLineage(REPO_KEY, id))!.touched_paths).not.toContain("aaa-phantom.txt");
        await ledger.releaseReviewRoundReservation(REPO_KEY, id, b.reservation_token);
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry.touched_paths).not.toContain("aaa-phantom.txt");
        expect(entry.touched_paths).not.toContain("zzz-b.txt");
        expect(entry.touched_paths).toEqual(seeds);
        expect(entry).toMatchObject({ status: "approved", active_reservations: [] });
      });
    });

    describe("M26: candidates of a live integration claim cannot be linked or reserved by anyone else", () => {
      it("refuses link and reserve of a claimed candidate with a retryable CONCURRENCY_LIMIT until the claim is released", async () => {
        const owner = mintLineageOwner();
        try {
          const claim = await ledger.acquireIntegrationClaim(REPO_KEY, [], { owner, candidateJobIds: ["cand-1"] });
          expect(claim).toMatchObject({ ok: true, candidate_job_ids: ["cand-1"] });
          const id = lineage(["src/cand.ts"]);
          const linking = ledger.linkJobToLineage(REPO_KEY, id, { jobId: "cand-1", kind: "author", baseCommit: "base1" });
          await expect(linking).rejects.toBeInstanceOf(LineageIntegrationClaimedError);
          await expect(ledger.linkJobToLineage(REPO_KEY, id, { jobId: "cand-1", kind: "author", baseCommit: "base1" }))
            .rejects.toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true, refused: "integration_claimed", job_id: "cand-1" });
          expect(await ledger.getLineage(REPO_KEY, id)).toBeUndefined();
          expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "cand-1" })))
            .toMatchObject({ ok: false, refused: "integration_claimed" });
          expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { producerJobIds: ["cand-1"] })))
            .toMatchObject({ ok: false, refused: "integration_claimed" });
          // A refused reservation never leaves the lineage it would have created behind.
          expect(await ledger.getLineage(REPO_KEY, id)).toBeUndefined();
          // The claim's own owner may still bind its candidates.
          await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "cand-1", kind: "author", baseCommit: "base1", integrationOwnerToken: owner.token });
          expect(await ledger.releaseIntegrationClaim(REPO_KEY, owner.token)).toBeGreaterThanOrEqual(1);
          await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "cand-1", kind: "repair", baseCommit: "base1" });
          expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "cand-1", producerJobIds: ["cand-1"] })));
        } finally {
          retireLineageOwner(owner);
        }
      });

      it("ignores the candidates of a dead owner", async () => {
        const owner = mintLineageOwner();
        await ledger.acquireIntegrationClaim(REPO_KEY, [], { owner, candidateJobIds: ["cand-2"] });
        retireLineageOwner(owner);
        const id = lineage(["src/dead.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "cand-2", kind: "author", baseCommit: "base1" });
        expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "cand-2" })));
      });
    });
  });

  describe("Codex/GLM review findings (F5, F8, F10, F11, F13, F18)", () => {
    const record = (lineageId: string, token: string, verdict: VerdictContract, extra: Partial<RecordReviewOutcomeInput> = {}) =>
      ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId, reservationToken: token, contract: "valid", verdict, ...extra });
    const linkAuthor = (lineageId: string, jobId: string) =>
      ledger.linkJobToLineage(REPO_KEY, lineageId, { jobId, kind: "author", baseCommit: "base1", touchedPaths: ["src/a.ts"], artifactDigest: "d1" });
    const block = (items: MustFixItem[]): VerdictContract => ({ decision: "block", reasons: ["unsafe"], must_fix: items });

    describe("F5: integration is refused while an active lineage's latest review did not approve", () => {
      it.each([["request_changes", reject([item("A")])], ["block", block([item("A")])]] as const)(
        "a completed %s round blocks its candidates until a later round approves", async (_decision, verdict) => {
          const id = lineage();
          await linkAuthor(id, "author-x");
          await runRound(id, "d1", [{ key: "r1", verdict }]);
          expect((await ledger.getLineage(REPO_KEY, id))!.status).toBe("active");
          const refused = await ledger.checkIntegrationAllowed(REPO_KEY, ["author-x"]);
          expect(refused).toMatchObject({ allowed: false, blocked: { lineage_id: id, round: 1, open_blockers: ["A"] } });
          if (refused.allowed) throw new Error("expected a refusal");
          expect(refused.blocked!.reason).toContain("not approved");
          // The compatibility packet is never persisted: the lineage stays active with its budget.
          expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "active", rounds: [{ round: 1 }] });
          expect((await ledger.getLineage(REPO_KEY, id))!).not.toHaveProperty("escalation");

          await runRound(id, "d2", [{ key: "r2", verdict: approve() }]);
          expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-x"])).toMatchObject({ allowed: true, lineages: [{ lineage_id: id, status: "approved" }] });
        });

      it("an approval vetoed for unattested prior blockers blocks integration; an attested approval unblocks it", async () => {
        const id = lineage();
        await linkAuthor(id, "author-v");
        await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A", "high")]) }]);
        const r2 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2", { deltaPacketInjected: true })));
        expect(await record(id, r2.reservation_token, approve())).toMatchObject({ vetoed_unattested_ids: ["A"], entry: { status: "active" } });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-v"]))
          .toMatchObject({ allowed: false, blocked: { lineage_id: id, round: 2, open_blockers: ["A"] } });

        const r3 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d3", "r3", { deltaPacketInjected: true })));
        expect(await record(id, r3.reservation_token, approve({ closed: ["A"] }))).toMatchObject({ entry: { status: "approved" } });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-v"])).toMatchObject({ allowed: true });
      });

      it("decides on the latest recorded verdict while a later round is open", async () => {
        // Approved round 1, round 2 only reserved (a review in flight): the approval stands here; the in-flight check refuses.
        const approvedFirst = lineage();
        await linkAuthor(approvedFirst, "author-a");
        await runRound(approvedFirst, "d1", [{ key: "r1", verdict: approve() }]);
        const peers = { expectedPeers: ["spec", "code"] };
        const spec = expectOk(await ledger.reserveReviewRound(reserveInput(approvedFirst, "d2", "spec", peers)));
        expectOk(await ledger.reserveReviewRound(reserveInput(approvedFirst, "d2", "code", peers)));
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-a"])).toMatchObject({ allowed: true });
        // Once a peer of the open round 2 recorded request_changes, its partial verdict blocks even before the round settles.
        await record(approvedFirst, spec.reservation_token, reject([item("B")]));
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-a"]))
          .toMatchObject({ allowed: false, blocked: { lineage_id: approvedFirst, round: 2, open_blockers: ["B"] } });

        // Rejected round 1 with round 2 only reserved: round 1's veto still stands.
        const rejectedFirst = lineage(["src/b.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, rejectedFirst, { jobId: "author-b", kind: "author", baseCommit: "base1", touchedPaths: ["src/b.ts"] });
        await runRound(rejectedFirst, "d1", [{ key: "r1", verdict: reject([item("A")]) }], { touchedPaths: ["src/b.ts"] });
        expectOk(await ledger.reserveReviewRound(reserveInput(rejectedFirst, "d2", "r2", { touchedPaths: ["src/b.ts"] })));
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-b"]))
          .toMatchObject({ allowed: false, blocked: { lineage_id: rejectedFirst, round: 1, open_blockers: ["A"] } });
      });

      it("R2-F5: an open round 1 whose first peer recorded request_changes or block blocks integration before the round settles", async () => {
        const peers = { expectedPeers: ["spec", "code"] };
        for (const [index, verdict] of [reject([item("A")]), block([item("A")])].entries()) {
          const id = lineage([`src/open-${index}.ts`]);
          const jobId = `author-open-${index}`;
          await ledger.linkJobToLineage(REPO_KEY, id, { jobId, kind: "author", baseCommit: "base1", touchedPaths: [`src/open-${index}.ts`] });
          const spec = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", { ...peers, touchedPaths: [`src/open-${index}.ts`] })));
          await record(id, spec.reservation_token, verdict);
          // Round 1 stays open (the code peer never reserved), with no active reservation left.
          expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "active", active_reservations: [], rounds: [{ round: 1, status: "open" }] });
          expect(await ledger.checkIntegrationAllowed(REPO_KEY, [jobId]))
            .toMatchObject({ allowed: false, blocked: { lineage_id: id, round: 1, open_blockers: ["A"] } });
        }
        // Negative control: an open round 1 whose recorded peer approved stays integrable, like an unreviewed one.
        const approvedOpen = lineage(["src/open-ok.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, approvedOpen, { jobId: "author-open-ok", kind: "author", baseCommit: "base1", touchedPaths: ["src/open-ok.ts"] });
        const spec = expectOk(await ledger.reserveReviewRound(reserveInput(approvedOpen, "d1", "spec", { ...peers, touchedPaths: ["src/open-ok.ts"] })));
        await record(approvedOpen, spec.reservation_token, approve());
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-open-ok"])).toMatchObject({ allowed: true });
      });

      it("keeps unreviewed, approved and closed lineages integrable, and an exhausted one still reports exhaustion", async () => {
        const unreviewed = lineage(["src/new.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, unreviewed, { jobId: "author-new", kind: "author", baseCommit: "base1", touchedPaths: ["src/new.ts"] });
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-new"])).toEqual({ allowed: true, lineages: [expect.objectContaining({ lineage_id: unreviewed })] });
        // A first round still under review (no completed round yet) does not block either.
        expectOk(await ledger.reserveReviewRound(reserveInput(unreviewed, "d1", "r", { jobId: "author-new", touchedPaths: ["src/new.ts"] })));
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-new"])).toMatchObject({ allowed: true });

        const approved = lineage();
        await linkAuthor(approved, "author-ok");
        await runRound(approved, "d1", [{ key: "r", verdict: approve() }]);
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-ok"])).toMatchObject({ allowed: true });
        await ledger.markLineageClosed(REPO_KEY, approved, "applied");
        expect(await ledger.checkIntegrationAllowed(REPO_KEY, ["author-ok"])).toMatchObject({ allowed: true });

        const exhausted = lineage(["src/stuck.ts"]);
        await ledger.linkJobToLineage(REPO_KEY, exhausted, { jobId: "author-stuck", kind: "author", baseCommit: "base1", touchedPaths: ["src/stuck.ts"] });
        await runRound(exhausted, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1, touchedPaths: ["src/stuck.ts"] });
        const gate = await ledger.checkIntegrationAllowed(REPO_KEY, ["author-stuck"]);
        expect(gate).toMatchObject({ allowed: false, exhausted: { lineage_id: exhausted, reason: "budget_exhausted" } });
        expect(gate).not.toHaveProperty("blocked");
      });
    });

    describe("F8: closing a lineage never drops another live integration's claim", () => {
      it("keeps a live owner's claim through markLineageClosed until that owner releases it", async () => {
        const first = mintLineageOwner();
        const second = mintLineageOwner();
        try {
          const id = lineage();
          await runRound(id, "d1", [{ key: "r", verdict: approve() }]);
          expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: first })).toMatchObject({ ok: true });
          expect(await ledger.markLineageClosed(REPO_KEY, id, "superseded")).toMatchObject({ status: "closed" });
          expect((await ledger.loadStore(REPO_KEY)).integration_claims?.[id]?.owner.token).toBe(first.token);
          expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: second })).toMatchObject({ ok: false, lineage_id: id, held_by: { token: first.token } });
          expect(await ledger.releaseIntegrationClaim(REPO_KEY, first.token)).toBe(1);
          expect(await ledger.acquireIntegrationClaim(REPO_KEY, [id], { owner: second })).toMatchObject({ ok: true });
        } finally {
          retireLineageOwner(first);
          retireLineageOwner(second);
        }
      });

      it("drops the claim of the closing owner itself, and of an owner proven gone", async () => {
        const owner = mintLineageOwner();
        const gone = mintLineageOwner();
        try {
          const own = lineage();
          await runRound(own, "d1", [{ key: "r", verdict: approve() }]);
          await ledger.acquireIntegrationClaim(REPO_KEY, [own], { owner });
          await ledger.markLineageClosed(REPO_KEY, own, "applied", { ownerToken: owner.token });
          expect((await ledger.loadStore(REPO_KEY)).integration_claims).toBeUndefined();

          const orphaned = lineage(["src/b.ts"]);
          await runRound(orphaned, "d1", [{ key: "r", verdict: approve() }], { touchedPaths: ["src/b.ts"] });
          await ledger.acquireIntegrationClaim(REPO_KEY, [orphaned], { owner: gone });
          retireLineageOwner(gone);
          await ledger.markLineageClosed(REPO_KEY, orphaned, "superseded", { ownerToken: "someone-else" });
          expect((await ledger.loadStore(REPO_KEY)).integration_claims).toBeUndefined();
        } finally {
          retireLineageOwner(owner);
        }
      });
    });

    describe("F10: unrecordReviewOutcome takes back an outcome whose finalization failed", () => {
      it("rolls back an approving round so the same reviewer is admitted again instead of final_verdict", async () => {
        const id = lineage();
        const reserved = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
        expect(await record(id, reserved.reservation_token, approve())).toMatchObject({ entry: { status: "approved" } });
        expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "r-rerun" }))).toMatchObject({ ok: false, refused: "final_verdict" });

        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, reserved.reservation_token)).toBe(true);
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry).toMatchObject({ status: "active", rounds: [], active_reservations: [] });
        // Idempotent: the outcome is gone, so a repeat (or an unknown token) changes nothing.
        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, reserved.reservation_token)).toBe(false);
        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, "unknown-token")).toBe(false);
        expect(await ledger.getLineage(REPO_KEY, id)).toEqual(entry);

        const again = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r")));
        expect(again).toMatchObject({ round: 1, already_reserved: false });
        expect(await record(id, again.reservation_token, approve())).toMatchObject({ entry: { status: "approved" } });
      });

      it("rolls back one peer of a two-peer round and keeps the other peer's outcome", async () => {
        const id = lineage();
        const peers = { expectedPeers: ["spec", "code"] };
        const spec = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", peers)));
        const code = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code", peers)));
        await record(id, spec.reservation_token, approve());
        expect(await record(id, code.reservation_token, approve())).toMatchObject({ entry: { status: "approved" } });

        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, code.reservation_token)).toBe(true);
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry.status).toBe("active");
        expect(entry.rounds).toHaveLength(1);
        expect(entry.rounds[0]).toMatchObject({ status: "open", expected_peers: ["spec", "code"] });
        expect(entry.rounds[0]).not.toHaveProperty("completed_at");
        expect(entry.rounds[0].reviewers.map((reviewer) => reviewer.reservation_token)).toEqual([spec.reservation_token]);

        // The kept peer's verdict stays final; the rolled-back peer rejoins round 1 and settles it.
        expect(await ledger.reserveReviewRound(reserveInput(id, "d1", "spec", { jobId: "spec-rerun" }))).toMatchObject({ ok: false, refused: "final_verdict" });
        const rerun = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "code", { jobId: "code-rerun" })));
        expect(rerun).toMatchObject({ round: 1, joined: true });
        expect(await record(id, rerun.reservation_token, approve())).toMatchObject({ entry: { status: "approved", rounds: [{ status: "completed" }] } });
        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, code.reservation_token)).toBe(false);
      });

      it("undoes an exhaustion the rolled-back round decided, restoring the budget", async () => {
        const id = lineage();
        const { reservations, last } = await runRound(id, "d1", [{ key: "r", verdict: reject([item("A")]) }], { maxReviewRounds: 1 });
        expect(last.entry).toMatchObject({ status: "exhausted", exhausted_reason: "budget_exhausted" });
        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, reservations[0].reservation_token)).toBe(true);
        const entry = (await ledger.getLineage(REPO_KEY, id))!;
        expect(entry).toMatchObject({ status: "active", rounds: [], earned_round_status: "not_evaluated", ineligible_because: [] });
        expect(entry).not.toHaveProperty("exhausted_reason");
        expect(entry).not.toHaveProperty("escalation");
        expectOk(await ledger.reserveReviewRound(reserveInput(id, "d1", "r", { jobId: "r-rerun", maxReviewRounds: 1 })));
      });

      it("rolling back a later round restores the earlier approval, and a closed lineage is left alone", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "r1", verdict: approve() }]);
        const { reservations } = await runRound(id, "d2", [{ key: "r2", verdict: reject([item("A")]) }]);
        expect(await ledger.unrecordReviewOutcome(REPO_KEY, id, reservations[0].reservation_token)).toBe(true);
        expect(await ledger.getLineage(REPO_KEY, id)).toMatchObject({ status: "approved", rounds: [{ round: 1, all_approved: true }] });

        const closed = lineage(["src/c.ts"]);
        const run = await runRound(closed, "d1", [{ key: "r", verdict: approve() }], { touchedPaths: ["src/c.ts"] });
        await ledger.markLineageClosed(REPO_KEY, closed, "applied");
        expect(await ledger.unrecordReviewOutcome(REPO_KEY, closed, run.reservations[0].reservation_token)).toBe(false);
        expect(await ledger.getLineage(REPO_KEY, closed)).toMatchObject({ status: "closed", rounds: [{ reviewers: [{ decision: "approve" }] }] });
      });
    });

    describe("F11: a vetoed reviewer's replay on the same version is final_verdict, never S1", () => {
      it("refuses the replay non-destructively, also after a linked repair, and a repaired version opens round 3", async () => {
        const id = lineage();
        await runRound(id, "d1", [{ key: "r1", verdict: reject([item("A", "high")]) }]);
        const r2 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2", { deltaPacketInjected: true })));
        expect(await record(id, r2.reservation_token, approve())).toMatchObject({ vetoed_unattested_ids: ["A"] });
        const before = (await ledger.getLineage(REPO_KEY, id))!;
        expect(before).toMatchObject({ status: "active", base_rounds: 3, ceiling: 4 });

        const replay = await ledger.reserveReviewRound(reserveInput(id, "d2", "r2", { jobId: "r2-rerun", deltaPacketInjected: true }));
        expect(replay).toMatchObject({ ok: false, round: 2, refused: "final_verdict" });
        expect(replay).not.toHaveProperty("exhausted");
        expect((replay as { message: string }).message).toContain("vetoed for unattested blockers");
        expect(await ledger.getLineage(REPO_KEY, id)).toEqual(before);

        // A repair linked without changing the version is still not a new review attempt by this reviewer.
        await ledger.linkJobToLineage(REPO_KEY, id, { jobId: "repair-1", kind: "repair", baseCommit: "base1" });
        expect(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2", { jobId: "r2-rerun-2" }))).toMatchObject({ ok: false, refused: "final_verdict" });
        const after = (await ledger.getLineage(REPO_KEY, id))!;
        expect(after.status).toBe("active");
        expect(after).not.toHaveProperty("exhausted_reason");
        expect(after.rounds).toHaveLength(2);

        const r3 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d3", "r2", { jobId: "r2-round-3", deltaPacketInjected: true })));
        expect(r3).toMatchObject({ round: 3, joined: false, prior_finding_ids: ["A"] });
      });
    });

    it("F13: prior_finding_ids carries only canonical finding IDs, prior_open_ids also the ordinal aliases", async () => {
      const id = lineage();
      await runRound(id, "d1", [{ key: "r1", verdict: reject([item("B", "medium", { id: "2" }), item("A", "high", { id: "1" })]) }]);
      const r2 = expectOk(await ledger.reserveReviewRound(reserveInput(id, "d2", "r2")));
      expect(r2.prior_finding_ids).toEqual(["A", "B"]);
      expect(r2.prior_open_ids).toEqual(["1", "2", "A", "B"]);
      const first = expectOk(await ledger.reserveReviewRound(reserveInput(lineage(["src/z.ts"]), "d1", "r", { touchedPaths: ["src/z.ts"] })));
      expect(first.prior_finding_ids).toEqual([]);
    });

    it("F18: the first write fsyncs the plans directory that holds the lineage directory, once per instance", async () => {
      class RecordingSyncs extends LineageLedger {
        synced: string[] = [];
        protected override async syncStoreDirectory(path: string): Promise<void> {
          this.synced.push(path);
          await super.syncStoreDirectory(path);
        }
      }
      const recording = new RecordingSyncs(plansDir);
      const id = lineage();
      const reserved = expectOk(await recording.reserveReviewRound(reserveInput(id, "d1", "r")));
      expect(recording.synced[0]).toBe(plansDir);
      expect(recording.synced).toContain(join(plansDir, LINEAGE_DIR_NAME));
      await recording.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: reserved.reservation_token, contract: "valid", verdict: approve() });
      expect(recording.synced.filter((path) => path === plansDir)).toHaveLength(1);
    });
  });
});

describe("JobStore meta.json compaction keeps what a later run decides on (Pass 4A)", () => {
  let root: string;
  let store: JobStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-meta-"));
    store = new JobStore(join(root, "runs"));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const FULL_PACKET = "/var/tmp/orch/runs/job_meta/review-exhausted.json";
  const exhaustedPacket = (): ReviewExhaustedDetails => ({
    code: "REVIEW_EXHAUSTED", lineage_id: "lin_0123456789abcdef", reason: "ceiling_reached", next_step: "ask_user",
    rounds_used: 4, base_rounds: 3, ceiling: 4, last_fingerprint: "fp", earned_round: { status: "ineligible", ineligible_because: [] },
    blockers_per_round: [], closed_per_round: [], reviewers: [], open_blockers: [], open_blockers_total: 2, full_packet_path: FULL_PACKET,
  } as unknown as ReviewExhaustedDetails);

  function jobRecord(overrides: Partial<JobRecord> = {}): JobRecord {
    return {
      job_id: "job_meta", version: 3, status: "failed", harness: "codex", driver: "codex", model: "gpt-x", cli_model: "gpt-x",
      effort: "medium", mode: "readonly", isolation: "shared", security_guarantee: "os_sandbox", cwd: "/tmp", effective_cwd: "/tmp",
      log_path: "/tmp/runs/job_meta", created_at: "2026-12-07T00:00:00.000Z", warnings: [], ...overrides,
    } as JobRecord;
  }

  async function persistAndRead(record: JobRecord): Promise<{ size: number; stored: JobRecord }> {
    await store.initialize(record.job_id);
    await store.persistJobMeta(record);
    const size = (await stat(join(store.getJobDir(record.job_id), "meta.json"))).size;
    const stored = await store.readStoredJobMeta(record.job_id) as JobRecord | undefined;
    expect(stored).toBeDefined();
    return { size, stored: stored! };
  }

  it("M34: a 300 KiB raw_error still yields a readable meta.json under 262,144 bytes with the decision and the exact packet path", async () => {
    const record = jobRecord({
      error: { code: "WORKER_FAILED", message: "failed", retryable: false, raw_error: "e".repeat(300 * 1024) } as JobRecord["error"],
      result: {
        summary: "s".repeat(10_000), truncated: false, total_output_bytes: 10_000, exit_code: 1, duration_ms: 5,
        structured: { decision: "request_changes", reasons: ["r"], must_fix: [] }, contract: "valid", review_exhausted: exhaustedPacket(),
      } as JobRecord["result"],
    });
    const { size, stored } = await persistAndRead(record);
    expect(size).toBeLessThan(262_144);
    expect(stored.error!.raw_error!.length).toBeLessThan(300 * 1024);
    expect((stored.result!.structured as { decision?: string }).decision).toBe("request_changes");
    expect(stored.result!.review_exhausted).toMatchObject({ code: "REVIEW_EXHAUSTED", full_packet_path: FULL_PACKET });
  });

  it.each([
    ["a scheme string", "whole_tree"],
    ["a scheme object", { scheme: "whole_tree", reason: "surface_not_persisted" }],
  ] as const)("M19 + M21: the skeleton tier keeps fingerprint_surface as %s and diff_unavailable", async (_label, surface) => {
    const record = jobRecord({
      status: "completed",
      error: { code: "WORKER_FAILED", message: "failed", retryable: false, raw_error: "e".repeat(300 * 1024) } as JobRecord["error"],
      result: {
        summary: "done", truncated: false, total_output_bytes: 4, exit_code: 0, duration_ms: 5, touched_paths: ["src/a.ts"],
        fingerprint_surface: surface, diff_unavailable: "git_diff_failed",
      } as unknown as JobRecord["result"],
    });
    const { size, stored } = await persistAndRead(record);
    expect(size).toBeLessThan(262_144);
    expect(stored.warnings).toEqual([expect.stringContaining("meta.json was reduced")]);
    expect(stored.result).toMatchObject({ fingerprint_surface: surface, diff_unavailable: "git_diff_failed", touched_paths: ["src/a.ts"] });
  });
});

describe("PlanLedger v1 compatibility with lineage fields", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "orch-plan-lineage-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("loads a v1 plan without lineage fields and round-trips the new optional node fields", async () => {
    const plans = new PlanLedger(root);
    await writeFile(join(root, "v1plan.json"), JSON.stringify(minimalPlan("v1plan")));
    const loaded = await plans.loadPlan("v1plan");
    expect(loaded?.nodes.a.state).toEqual({});
    const secret = "sk-test-SECRETVALUE1234567890";
    const updated = await plans.updateNode("v1plan", "a", {
      lineage_id: "lin_0123456789abcdef01234567", approval_evidence: "verified", touched_paths: ["src/a.ts"],
      shared_diff_excerpt: `+const key = "${secret}";\n${"x".repeat(40_000)}`,
    }, [secret]);
    const state = updated!.nodes.a.state;
    expect(state).toMatchObject({ lineage_id: "lin_0123456789abcdef01234567", approval_evidence: "verified", touched_paths: ["src/a.ts"] });
    expect(state.shared_diff_excerpt).not.toContain(secret);
    expect(Buffer.byteLength(state.shared_diff_excerpt!)).toBeLessThanOrEqual(16 * 1024);
    expect((await plans.loadPlan("v1plan"))?.nodes.a.state.lineage_id).toBe("lin_0123456789abcdef01234567");
  });
});

function minimalPlan(planId: string, extra: Partial<PersistedPlanRecord> = {}): PersistedPlanRecord {
  const now = new Date().toISOString();
  return {
    schema_version: 1, plan_id: planId, preset: "default", created_at: now, updated_at: now, waves: [["a"]],
    nodes: {
      a: { id: "a", title: "Do it", task_type: "code", mode: "write", isolation: "shared", harness: "codex", model: "m", effort: "medium", wave: 0, state: {} },
    },
    node_order: ["a"],
    ...extra,
  };
}

function storedEntry(lineageId: string, status: LineageEntry["status"], updatedAt: string): LineageEntry {
  return {
    lineage_id: lineageId, repo_key: REPO_KEY, generation: 0, status, base_rounds: 3, ceiling: 4, earned_round_used: false,
    earned_round_status: "not_evaluated", ineligible_because: [], rounds: [], active_reservations: [], job_ids: [],
    ...(status === "exhausted" ? { exhausted_reason: "budget_exhausted" as const } : {}),
    ...(status === "closed" ? { closed_reason: "applied" as const } : {}),
    created_at: updatedAt, updated_at: updatedAt,
  };
}

const TREE_1 = "a".repeat(40);
const TREE_2 = "b".repeat(40);
const TREE_SHA256 = "c".repeat(64);

function completedRound(round: number, fields: Partial<LineageRound> = {}): LineageRound {
  return {
    round, is_confirmation: false, status: "completed", reviewers: [], open_blockers: [], closed_ids: [], closed_from_prior: [],
    new_in_round: [], has_block_decision: false, has_invalid_verdict: false, all_approved: false, opened_at: "t", completed_at: "t", ...fields,
  };
}

describe("W1A mergeRoundVerdicts attestation", () => {
  const prior = [canonical("A", "high", { id: "MF-1" })];
  const approveSilently = { decision: "approve" as const, contract: "valid" as const, open_blockers: [] };

  it("carries a prior blocker forward when an approving reviewer neither kept it open nor attested it", () => {
    const merged = mergeRoundVerdicts([approveSilently], prior, { requireAttestation: true });
    expect(merged.open_blockers.map((blocker) => blocker.finding_id)).toEqual(["A"]);
    expect(merged.unattested_prior_ids).toEqual(["A"]);
    expect(merged.closed_from_prior).toEqual([]);
    expect(merged.new_in_round).toEqual([]);
    expect(merged.all_approved).toBe(false);
  });

  it("negative control: without attestation the same silent approval closes the blocker (Phase 2B behavior)", () => {
    const merged = mergeRoundVerdicts([approveSilently], prior);
    expect(merged).toEqual({
      open_blockers: [], closed_ids: [], closed_from_prior: ["A"], new_in_round: [],
      has_block_decision: false, has_invalid_verdict: false, all_approved: true,
    });
    expect(mergeRoundVerdicts([approveSilently], prior, { requireAttestation: false })).toEqual(merged);
  });

  it.each([["finding_id", "A"], ["item id", "MF-1"], ["whitespace-padded id", "  MF-1 "]])("closes a blocker attested by its %s", (_label, attested) => {
    const merged = mergeRoundVerdicts([{ ...approveSilently, closed_ids: [attested] }], prior, { requireAttestation: true });
    expect(merged.open_blockers).toEqual([]);
    expect(merged.closed_from_prior).toEqual(["A"]);
    expect(merged.unattested_prior_ids).toEqual([]);
    expect(merged.all_approved).toBe(true);
  });

  it("lets an open blocker of one peer win over another peer's attestation", () => {
    const merged = mergeRoundVerdicts([
      { ...approveSilently, closed_ids: ["A"] },
      { decision: "request_changes", contract: "valid", open_blockers: [canonical("A", "high")] },
    ], prior, { requireAttestation: true });
    expect(merged.open_blockers.map((blocker) => blocker.finding_id)).toEqual(["A"]);
    expect(merged.closed_from_prior).toEqual([]);
    expect(merged.closed_ids).toEqual([]);
    expect(merged.unattested_prior_ids).toEqual([]);
    expect(merged.all_approved).toBe(false);
  });

  it("neither closes nor duplicates a prior blocker kept open under its id alias", () => {
    const merged = mergeRoundVerdicts([
      { decision: "request_changes", contract: "valid", open_blockers: [canonical("A2", "medium", { id: "MF-1" })] },
    ], prior, { requireAttestation: true });
    expect(merged.open_blockers.map((blocker) => blocker.finding_id)).toEqual(["A2"]);
    expect(merged.closed_from_prior).toEqual([]);
    expect(merged.unattested_prior_ids).toEqual([]);
  });

  it("F4: an ordinal id shared by two prior blockers closes neither; their canonical finding_ids close both", () => {
    const shared = [canonical("FIND-A", "high", { id: "F1" }), canonical("FIND-B", "medium", { id: "F1" })];
    const byAlias = mergeRoundVerdicts([{ ...approveSilently, closed_ids: ["F1"] }], shared, { requireAttestation: true });
    expect(byAlias.unattested_prior_ids).toEqual(["FIND-A", "FIND-B"]);
    expect(byAlias.closed_from_prior).toEqual([]);
    expect(byAlias.all_approved).toBe(false);
    const byCanonical = mergeRoundVerdicts([{ ...approveSilently, closed_ids: ["FIND-A", "FIND-B"] }], shared, { requireAttestation: true });
    expect(byCanonical).toMatchObject({ unattested_prior_ids: [], closed_from_prior: ["FIND-A", "FIND-B"], open_blockers: [], all_approved: true });
    // An id equal to ANOTHER blocker's finding_id is ambiguous too: "FIND-A" attests FIND-A (canonical) but never the aliased one.
    const crossed = [canonical("FIND-A", "high"), canonical("FIND-C", "low", { id: "FIND-A" })];
    expect(mergeRoundVerdicts([{ ...approveSilently, closed_ids: ["FIND-A"] }], crossed, { requireAttestation: true }).unattested_prior_ids)
      .toEqual(["FIND-C"]);
    // Negative control: an id naming a single blocker still attests it.
    const unique = [canonical("FIND-A", "high", { id: "F1" }), canonical("FIND-B", "medium", { id: "F2" })];
    expect(mergeRoundVerdicts([{ ...approveSilently, closed_ids: ["F1", "F2"] }], unique, { requireAttestation: true }))
      .toMatchObject({ unattested_prior_ids: [], all_approved: true });
  });

  it("F4: re-reporting one blocker under a shared ordinal id never keeps its sibling open; the sibling stays open and unattested", () => {
    const shared = [canonical("FIND-A", "high", { id: "F1" }), canonical("FIND-B", "medium", { id: "F1" })];
    const reReportA = { decision: "request_changes" as const, contract: "valid" as const, open_blockers: [canonical("FIND-A", "high", { id: "F1" })] };
    const merged = mergeRoundVerdicts([reReportA], shared, { requireAttestation: true });
    expect(merged.open_blockers.map((blocker) => blocker.finding_id)).toEqual(["FIND-A", "FIND-B"]);
    expect(merged.unattested_prior_ids).toEqual(["FIND-B"]);
    expect(merged.closed_from_prior).toEqual([]);
    // A new finding naming only the shared alias keeps neither open: both are carried forward unattested (fail-closed).
    const aliasOnly = { ...reReportA, open_blockers: [canonical("NEW-X", "low", { id: "F1" })] };
    expect(mergeRoundVerdicts([aliasOnly], shared, { requireAttestation: true }).unattested_prior_ids).toEqual(["FIND-A", "FIND-B"]);
    // Negative control: an alias naming a single prior blocker still keeps exactly that one open.
    const unique = [canonical("FIND-A", "high", { id: "F1" }), canonical("FIND-B", "medium", { id: "F2" })];
    const byUniqueAlias = mergeRoundVerdicts([{ ...reReportA, open_blockers: [canonical("NEW-X", "low", { id: "F2" })] }], unique, { requireAttestation: true });
    expect(byUniqueAlias.unattested_prior_ids).toEqual(["FIND-A"]);
    expect(byUniqueAlias.open_blockers.map((blocker) => blocker.finding_id)).toEqual(["FIND-A", "NEW-X"]);
  });

  it("F1b: one approving peer's attestation never covers another approving peer that left a prior blocker unattested", () => {
    const silent = { ...approveSilently, closed_ids: [] };
    const attesting = { ...approveSilently, closed_ids: ["A"] };
    for (const outcomes of [[silent, attesting], [attesting, silent]]) {
      const merged = mergeRoundVerdicts(outcomes, prior, { requireAttestation: true });
      expect(merged.all_approved).toBe(false);
      expect(merged.unattested_prior_ids).toEqual([]);
    }
    expect(unattestedPriorIdsForOutcome(silent, prior)).toEqual(["A"]);
    expect(unattestedPriorIdsForOutcome(attesting, prior)).toEqual([]);
    expect(unattestedPriorIdsForOutcome({ ...silent, decision: "request_changes" }, prior)).toEqual([]);
    // Positive control: both peers attest A, so the round approves.
    expect(mergeRoundVerdicts([attesting, { ...approveSilently, closed_ids: ["MF-1"] }], prior, { requireAttestation: true }).all_approved).toBe(true);
    // Without attestation (legacy round) the peers' union still decides, as before.
    expect(mergeRoundVerdicts([silent, attesting], prior).all_approved).toBe(true);
  });

  it("keeps the no-valid-verdict carry-forward and the empty-prior case unchanged", () => {
    const invalid = mergeRoundVerdicts([{ contract: "invalid", open_blockers: [] }], prior, { requireAttestation: true });
    expect(invalid).toEqual(mergeRoundVerdicts([{ contract: "invalid", open_blockers: [] }], prior));
    expect(mergeRoundVerdicts([approveSilently], [], { requireAttestation: true })).toEqual(mergeRoundVerdicts([approveSilently], []));
  });
});

describe("W1A previousCompletedReviewTree", () => {
  const entryWith = (rounds: LineageRound[]): LineageEntry => ({ ...storedEntry("lin_000000000000000000000001", "active", "t"), rounds });

  it("returns the review_tree of the latest completed round before the given round", () => {
    const entry = entryWith([completedRound(1, { review_tree: TREE_1 }), completedRound(2, { review_tree: TREE_2 }), completedRound(3, { status: "open" })]);
    expect(previousCompletedReviewTree(entry, 3)).toBe(TREE_2);
    expect(previousCompletedReviewTree(entry, 2)).toBe(TREE_1);
    expect(previousCompletedReviewTree(entry, 1)).toBeUndefined();
  });

  it("falls back to a bare tree-hash artifact_digest and ignores prefixed fingerprints", () => {
    expect(previousCompletedReviewTree(entryWith([completedRound(1, { artifact_digest: TREE_SHA256 })]), 2)).toBe(TREE_SHA256);
    for (const digest of [`s1:${"d".repeat(64)}`, `set:${"e".repeat(40)}`, `commit:${TREE_1}`, "d1", `-${TREE_1}`]) {
      expect(previousCompletedReviewTree(entryWith([completedRound(1, { artifact_digest: digest })]), 2)).toBeUndefined();
    }
  });

  it("does not fall back past the latest completed round to an older one", () => {
    const entry = entryWith([completedRound(1, { review_tree: TREE_1 }), completedRound(2, { artifact_digest: `s1:${"d".repeat(64)}` })]);
    expect(previousCompletedReviewTree(entry, 3)).toBeUndefined();
  });
});

describe("W1A LineageLedger review_tree and attested closure", () => {
  let root: string;
  let ledger: LineageLedger;
  const id = deriveLineageId({ repoKey: REPO_KEY, baseCommit: "base1", touchedPaths: ["src/a.ts"] });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orch-lineage-w1a-"));
    ledger = new LineageLedger(join(root, "plans"));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const reserve = async (digest: string, key: string, extra: Partial<ReserveReviewRoundInput> = {}) => expectOk(await ledger.reserveReviewRound({
    repoKey: REPO_KEY, lineageId: id, artifactDigest: digest, reviewerKey: key, subtaskId: key, jobId: `${key}@${digest}`,
    harness: "codex", model: "gpt-x", vendor: "openai", baseCommit: "base1", touchedPaths: ["src/a.ts"], ...extra,
  }));
  const record = (token: string, verdict: VerdictContract, extra: Partial<RecordReviewOutcomeInput> = {}) =>
    ledger.recordReviewOutcome({ repoKey: REPO_KEY, lineageId: id, reservationToken: token, contract: "valid", verdict, ...extra });

  async function roundOneWithBlockerA(): Promise<void> {
    const r1 = await reserve("d1", "r1", { reviewTree: TREE_1 });
    await record(r1.reservation_token, reject([item("A", "high")]));
  }

  it("persists review_tree (lowercased, first valid wins) and the injection flag, on disk", async () => {
    const first = await reserve("d1", "spec", { reviewTree: TREE_1.toUpperCase(), deltaPacketInjected: true });
    const second = await reserve("d1", "code", { reviewTree: TREE_2 });
    await record(first.reservation_token, approve(), { reviewTree: TREE_1, deltaPacketInjected: true });
    await record(second.reservation_token, approve(), { reviewTree: "-not-a-tree" });
    const stored = JSON.parse(await readFile(ledger.storePath(REPO_KEY), "utf8"));
    const round = stored.lineages[id].rounds[0];
    expect(round.review_tree).toBe(TREE_1);
    expect(round.delta_packet_injected).toBe(true);
    expect(round.reviewers.map((reviewer: { review_tree?: string; delta_packet_injected?: boolean }) =>
      [reviewer.review_tree, reviewer.delta_packet_injected])).toEqual([[TREE_1, true], [undefined, undefined]]);
    expect(previousCompletedReviewTree((await ledger.getLineage(REPO_KEY, id))!, 2)).toBe(TREE_1);
  });

  it("F6: a cancelled reservation never pins review_tree; the completed peer's tree wins", async () => {
    const peers = { expectedPeers: ["spec", "code"] };
    const cancelled = await reserve("d1", "spec", { reviewTree: TREE_1, ...peers });
    const completed = await reserve("d1", "code", { reviewTree: TREE_2, ...peers });
    expect((await ledger.getLineage(REPO_KEY, id))!.rounds[0]).not.toHaveProperty("review_tree");
    expect(await ledger.releaseReviewRoundReservation(REPO_KEY, id, cancelled.reservation_token)).toBe(true);
    await record(completed.reservation_token, approve(), { reviewTree: TREE_2 });
    await ledger.finalizeRound(REPO_KEY, id, 1, { peers: ["spec"] });
    const entry = (await ledger.getLineage(REPO_KEY, id))!;
    expect(entry.rounds[0].status).toBe("completed");
    expect(entry.rounds[0].review_tree).toBe(TREE_2);
    expect(previousCompletedReviewTree(entry, 2)).toBe(TREE_2);
  });

  it("F6: an outcome without a tree falls back to its own reservation's tree, never to a released one", async () => {
    const peers = { expectedPeers: ["spec", "code"] };
    const cancelled = await reserve("d1", "spec", { reviewTree: TREE_1, ...peers });
    const completed = await reserve("d1", "code", { reviewTree: TREE_SHA256, ...peers });
    await ledger.releaseReviewRoundReservation(REPO_KEY, id, cancelled.reservation_token);
    await record(completed.reservation_token, approve());
    await ledger.finalizeRound(REPO_KEY, id, 1, { peers: ["spec"] });
    expect((await ledger.getLineage(REPO_KEY, id))!.rounds[0].review_tree).toBe(TREE_SHA256);
  });

  it("ignores an invalid reviewTree and omits the new fields when they are not passed", async () => {
    const r1 = await reserve("d1", "r1", { reviewTree: "s1:abc" });
    await record(r1.reservation_token, approve());
    const round = (await ledger.getLineage(REPO_KEY, id))!.rounds[0];
    expect(round).not.toHaveProperty("review_tree");
    expect(round).not.toHaveProperty("delta_packet_injected");
    expect(round).not.toHaveProperty("unattested_prior_ids");
    expect(round.reviewers[0]).not.toHaveProperty("review_tree");
  });

  it("loads a stored record without the new fields and fails closed on a malformed review_tree", async () => {
    await roundOneWithBlockerA();
    const path = ledger.storePath(REPO_KEY);
    const stored = JSON.parse(await readFile(path, "utf8"));
    delete stored.lineages[id].rounds[0].review_tree;
    await writeFile(path, JSON.stringify(stored));
    const legacy = new LineageLedger(join(root, "plans"));
    expect((await legacy.getLineage(REPO_KEY, id))?.rounds[0].open_blockers.map((blocker) => blocker.finding_id)).toEqual(["A"]);
    stored.lineages[id].rounds[0].review_tree = "--output=/tmp/x";
    await writeFile(path, JSON.stringify(stored));
    await expect(legacy.loadStore(REPO_KEY)).rejects.toThrow(/malformed/);
  });

  it("delta round 2: a silent approval does NOT close prior blocker A and keeps the lineage active", async () => {
    await roundOneWithBlockerA();
    const r2 = await reserve("d2", "r2", { reviewTree: TREE_2, deltaPacketInjected: true });
    const { entry } = await record(r2.reservation_token, approve());
    const round = entry!.rounds[1];
    expect(entry!.status).toBe("active");
    expect(round.status).toBe("completed");
    expect(round.unattested_prior_ids).toEqual(["A"]);
    expect(round.open_blockers.map((blocker) => blocker.finding_id)).toEqual(["A"]);
    expect(round.closed_from_prior).toEqual([]);
    expect(round.all_approved).toBe(false);
  });

  it("delta round 2: an approval attesting A in closed[] closes it and approves the lineage", async () => {
    await roundOneWithBlockerA();
    const r2 = await reserve("d2", "r2", { reviewTree: TREE_2, deltaPacketInjected: true });
    const { entry } = await record(r2.reservation_token, approve({ closed: ["A"] }));
    expect(entry!.status).toBe("approved");
    expect(entry!.rounds[1]).toMatchObject({ open_blockers: [], closed_from_prior: ["A"], unattested_prior_ids: [], all_approved: true });
  });

  it("delta round 2: the injection flag recorded with the outcome alone also requires attestation", async () => {
    await roundOneWithBlockerA();
    const r2 = await reserve("d2", "r2");
    const { entry } = await record(r2.reservation_token, approve(), { deltaPacketInjected: true });
    expect(entry!.status).toBe("active");
    expect(entry!.rounds[1].unattested_prior_ids).toEqual(["A"]);
  });

  it("delta round 2 with peers: one peer's closed A loses to another peer keeping A open", async () => {
    await roundOneWithBlockerA();
    const spec = await reserve("d2", "spec_r2", { deltaPacketInjected: true, expectedPeers: ["spec_r2", "code_r2"] });
    const code = await reserve("d2", "code_r2", { deltaPacketInjected: true, expectedPeers: ["spec_r2", "code_r2"] });
    await record(spec.reservation_token, approve({ closed: ["A"] }));
    const { entry } = await record(code.reservation_token, reject([item("A", "high")]));
    expect(entry!.status).toBe("active");
    expect(entry!.rounds[1]).toMatchObject({ closed_from_prior: [], closed_ids: [], unattested_prior_ids: [], all_approved: false });
    expect(entry!.rounds[1].open_blockers.map((blocker) => blocker.finding_id)).toEqual(["A"]);
  });

  describe("F1b: per-reviewer attestation veto in a two-peer delta round", () => {
    const peers = { deltaPacketInjected: true, expectedPeers: ["spec_r2", "code_r2"] };
    const twoPeerRound = async (order: Array<"silent" | "attesting">, attestSilentToo = false) => {
      await roundOneWithBlockerA();
      const reservations = { spec_r2: await reserve("d2", "spec_r2", peers), code_r2: await reserve("d2", "code_r2", peers) };
      const verdicts = { silent: approve({ closed: attestSilentToo ? ["A"] : [] }), attesting: approve({ closed: ["A"] }) };
      const tokens = { silent: reservations.spec_r2.reservation_token, attesting: reservations.code_r2.reservation_token };
      const results: Record<string, Awaited<ReturnType<typeof record>>> = {};
      for (const peer of order) results[peer] = await record(tokens[peer], verdicts[peer], { deltaPacketInjected: true });
      return { results, tokens, entry: (await ledger.getLineage(REPO_KEY, id))! };
    };

    it.each([["silent peer first", ["silent", "attesting"]], ["attesting peer first", ["attesting", "silent"]]] as const)(
      "%s: the silent approve is stored as request_changes and the lineage is not approved", async (_label, order) => {
        const { results, entry, tokens } = await twoPeerRound([...order]);
        expect(results.silent.vetoed_unattested_ids).toEqual(["A"]);
        expect(results.attesting).not.toHaveProperty("vetoed_unattested_ids");
        const stored = entry.rounds[1].reviewers.find((reviewer) => reviewer.reservation_token === tokens.silent)!;
        expect(stored).toMatchObject({ decision: "request_changes", vetoed_unattested_ids: ["A"] });
        expect(entry.rounds[1].reviewers.find((reviewer) => reviewer.reservation_token === tokens.attesting)).toMatchObject({ decision: "approve" });
        expect(entry.rounds[1]).toMatchObject({ status: "completed", all_approved: false });
        expect(entry.status).not.toBe("approved");
        // The veto survives on disk and is returned again on an idempotent replay of the vetoed record.
        const replay = await record(tokens.silent, approve());
        expect(replay).toMatchObject({ recorded: false, round: 2, vetoed_unattested_ids: ["A"] });
        const stored2 = JSON.parse(await readFile(ledger.storePath(REPO_KEY), "utf8")).lineages[id].rounds[1].reviewers;
        expect(stored2.find((reviewer: { reservation_token: string }) => reviewer.reservation_token === tokens.silent).vetoed_unattested_ids).toEqual(["A"]);
      });

    it("positive control: both peers attest A, so nothing is vetoed and the lineage is approved", async () => {
      const { results, entry } = await twoPeerRound(["silent", "attesting"], true);
      expect(results.silent).not.toHaveProperty("vetoed_unattested_ids");
      expect(entry.rounds[1]).toMatchObject({ all_approved: true, closed_from_prior: ["A"] });
      expect(entry.status).toBe("approved");
    });

    it("a legacy round without the delta packet never vetoes a silent approve", async () => {
      await roundOneWithBlockerA();
      const r2 = await reserve("d2", "r2");
      const result = await record(r2.reservation_token, approve());
      expect(result).not.toHaveProperty("vetoed_unattested_ids");
      expect(result.entry!.rounds[1].reviewers[0].decision).toBe("approve");
    });
  });

  it("F6: an unavailable review tree never falls back to the tree its reservation was admitted with", async () => {
    await roundOneWithBlockerA();
    const r2 = await reserve("d2", "r2", { reviewTree: TREE_2, deltaPacketInjected: true });
    const { entry } = await record(r2.reservation_token, approve({ closed: ["A"] }), { reviewTreeUnavailable: true });
    expect(entry!.rounds[1]).not.toHaveProperty("review_tree");
    expect(entry!.rounds[1].reviewers[0]).not.toHaveProperty("review_tree");
    expect(previousCompletedReviewTree(entry!, 3)).toBeUndefined();
  });

  it("F6 negative control: without the flag the reservation's tree is still the last fallback", async () => {
    await roundOneWithBlockerA();
    const r2 = await reserve("d2", "r2", { reviewTree: TREE_2, deltaPacketInjected: true });
    const { entry } = await record(r2.reservation_token, approve({ closed: ["A"] }));
    expect(entry!.rounds[1].review_tree).toBe(TREE_2);
  });

  it("legacy round 2 without the injection flag keeps Phase 2B behavior: a silent approval approves", async () => {
    await roundOneWithBlockerA();
    const r2 = await reserve("d2", "r2", { reviewTree: TREE_2 });
    const { entry } = await record(r2.reservation_token, approve());
    expect(entry!.status).toBe("approved");
    expect(entry!.rounds[1]).toMatchObject({ open_blockers: [], closed_from_prior: ["A"], all_approved: true });
    expect(entry!.rounds[1]).not.toHaveProperty("unattested_prior_ids");
  });

  it("re-exports buildRepairBrief from the ledger module", () => {
    expect(buildRepairBrief({ round: 1, openBlockers: [canonical("A", "high")] })).toContain("[A] (high)");
  });
});
