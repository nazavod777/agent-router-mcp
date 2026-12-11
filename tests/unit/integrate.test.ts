import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { threadId } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import type { CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import * as quarantineStore from "../../src/runtime/checkout-quarantine.js";
import { acquireCheckoutLease, QUARANTINE_FILE_NAME, releaseCheckoutLease } from "../../src/runtime/checkout-quarantine.js";
// (the namespace import above is only for spying on the store's reads)
import { isolatedGitEnvironment } from "../../src/runtime/guard.js";
import { currentHostId } from "../../src/runtime/job-store.js";
import {
  applyIntegration, buildBlindJudgeBundle, checkIntegration, discardCandidates, stageIntegration,
  type IntegrationCandidate,
} from "../../src/runtime/integrate.js";
import { LineageLedger } from "../../src/runtime/lineage-ledger.js";
import { readPlanTimeline } from "../../src/runtime/plan-events.js";
import { deriveIntegrationGates, effectiveIntegrationGates, PlanLedger } from "../../src/runtime/plan-ledger.js";
import { OrchestratorRunner, type StoredPlan, type StoredPlanItem } from "../../src/runtime/runner.js";
import { captureWorktreeArtifact, createWorktree, listWorktreeManifests } from "../../src/runtime/worktree.js";
import type { JobRecord } from "../../src/types.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    env: isolatedGitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    windowsHide: true,
  }).trim();
}

describe("candidate integration", () => {
  let root: string;
  let repo: string;
  let gitCommonDir: string;
  let worktreesDir: string;
  let locksDir: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-integrate-")));
    repo = join(root, "repo");
    gitCommonDir = join(repo, ".git");
    worktreesDir = join(root, "worktrees");
    locksDir = join(root, "locks");
    await mkdir(repo);
    git(repo, "init", "-q", "--template=");
    await Promise.all([
      writeFile(join(repo, "alpha.txt"), "base alpha\n"),
      writeFile(join(repo, "beta.txt"), "base beta\n"),
      writeFile(join(repo, "delete.txt"), "remove this\n"),
      writeFile(join(repo, "original file.txt"), "preserve this through the rename\n"),
      writeFile(join(repo, "unrelated.txt"), "unrelated base\n"),
    ]);
    git(repo, "add", ".");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Initial");
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  function targetOptions() {
    return { targetCwd: repo, gitTopLevel: repo, gitCommonDir, worktreesDir, locksDir };
  }

  async function candidate(jobId: string, edit: (path: string) => Promise<void>): Promise<IntegrationCandidate> {
    const { worktree } = await createWorktree({ ...targetOptions(), realCwd: repo, jobId, mode: "write" });
    await edit(worktree.path);
    const { result_commit, artifact_digest, changed_files, diff_stat, has_binary_files } =
      await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
    expect(result_commit).toBeTruthy();
    expect(artifact_digest).toBeTruthy();
    return {
      job_id: jobId,
      worktree: { ...worktree, result_commit, artifact_digest, changed_files, diff_stat, has_binary_files, artifact_status: "complete" },
    };
  }

  function editCandidate(jobId: string, file: string, content: string) {
    return candidate(jobId, (path) => writeFile(join(path, file), content));
  }

  async function stage(candidates: IntegrationCandidate[]) {
    const result = await stageIntegration({ ...targetOptions(), integrationId: "staged", candidates });
    if (!result.ok) throw new Error(`Integration staging unexpectedly failed: ${result.message}`);
    return result;
  }

  it("checks disjoint candidates without modifying the target", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "changed alpha\n");
    const beta = await editCandidate("beta-job", "beta.txt", "changed beta\n");
    const head = git(repo, "rev-parse", "HEAD");

    const result = await checkIntegration({ ...targetOptions(), candidates: [alpha, beta] });

    expect(result).toMatchObject({
      ok: true, target_head: head, dirty_target_paths: [], unrelated_dirty_count: 0, conflicts: [],
      candidates: [
        { job_id: alpha.job_id, ready: true, candidate_sha: alpha.worktree.result_commit, changed_files: ["alpha.txt"] },
        { job_id: beta.job_id, ready: true, candidate_sha: beta.worktree.result_commit, changed_files: ["beta.txt"] },
      ],
    });
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("reports the jobs and paths of a pairwise conflict", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "first replacement\n");
    const beta = await editCandidate("beta-job", "alpha.txt", "second replacement\n");

    const result = await checkIntegration({ ...targetOptions(), candidates: [alpha, beta] });

    expect(result.ok).toBe(false);
    expect(result.conflicts).toEqual([{ a: alpha.job_id, b: beta.job_id, paths: ["alpha.txt"] }]);
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("rejects dirty target paths that overlap a candidate", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    await writeFile(join(repo, "alpha.txt"), "local alpha\n");

    const result = await checkIntegration({ ...targetOptions(), candidates: [alpha] });

    expect(result).toMatchObject({
      ok: false, dirty_target_paths: ["alpha.txt"], unrelated_dirty_count: 0,
      candidates: [{ job_id: alpha.job_id, ready: false, dirty_overlap_paths: ["alpha.txt"] }],
    });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("local alpha\n");
  });

  it("counts unrelated dirty target paths without failing the check", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    await writeFile(join(repo, "unrelated.txt"), "local edit\n");

    const result = await checkIntegration({ ...targetOptions(), candidates: [alpha] });

    expect(result).toMatchObject({
      ok: true, dirty_target_paths: [], unrelated_dirty_count: 1,
      candidates: [{ job_id: alpha.job_id, ready: true, dirty_overlap_paths: [] }],
    });
    expect(await readFile(join(repo, "unrelated.txt"), "utf8")).toBe("local edit\n");
  });

  it("stages two disjoint candidates as one captured artifact", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "changed alpha\n");
    const beta = await editCandidate("beta-job", "beta.txt", "changed beta\n");
    const head = git(repo, "rev-parse", "HEAD");

    const staged = await stage([alpha, beta]);

    expect(staged).toMatchObject({
      integration_id: "staged", base_commit: head, changed_files: ["alpha.txt", "beta.txt"],
      has_binary_files: false, applied_job_ids: [alpha.job_id, beta.job_id],
      worktree: { path: staged.path, branch: staged.branch, result_commit: staged.candidate_sha, artifact_digest: staged.artifact_digest },
    });
    expect(staged.combined_diff_stat).toContain("alpha.txt");
    expect(staged.combined_diff_stat).toContain("beta.txt");
    expect(staged.candidate_sha).toBe(git(staged.path, "rev-parse", "HEAD"));
    expect(staged.artifact_digest).toBe(git(staged.path, "rev-parse", "HEAD^{tree}"));
    expect(await readFile(join(staged.path, "alpha.txt"), "utf8")).toBe("changed alpha\n");
    expect(await readFile(join(staged.path, "beta.txt"), "utf8")).toBe("changed beta\n");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("stages the net change that the check evaluated, not each intermediate candidate commit", async () => {
    const source = await candidate("reverted-job", async (path) => {
      await writeFile(join(path, "alpha.txt"), "temporary alpha\n");
      git(path, "commit", "--no-gpg-sign", "-qam", "Edit alpha");
      await writeFile(join(path, "alpha.txt"), "base alpha\n");
      git(path, "commit", "--no-gpg-sign", "-qam", "Revert alpha");
      await writeFile(join(path, "added.txt"), "net addition\n");
    });
    expect(Number(git(repo, "rev-list", "--count", `${source.worktree.base_commit}..${source.worktree.result_commit}`))).toBe(3);
    // The target independently rewrites the very line the candidate edited and then restored.
    await writeFile(join(repo, "alpha.txt"), "target alpha\n");
    git(repo, "commit", "--no-gpg-sign", "-qam", "Target alpha");

    await expect(checkIntegration({ ...targetOptions(), candidates: [source] })).resolves.toMatchObject({
      ok: true, candidates: [{ ready: true, conflicts_with_target: false, changed_files: ["added.txt"] }],
    });
    const staged = await stage([source]);

    expect(staged).toMatchObject({ changed_files: ["added.txt"], applied_job_ids: [source.job_id] });
    expect(await readFile(join(staged.path, "alpha.txt"), "utf8")).toBe("target alpha\n");
    expect(await readFile(join(staged.path, "added.txt"), "utf8")).toBe("net addition\n");
  });

  it("does not run automatic maintenance or garbage collection when staging commits", async () => {
    const packDir = join(gitCommonDir, "objects", "pack");
    const packCount = async () => (await readdir(packDir)).filter((name) => name.endsWith(".pack")).length;
    // Two packs and a pack limit of one make any automatic `gc --auto` after a commit repack them into one, in the foreground.
    git(repo, "repack", "-q", "-d");
    await writeFile(join(repo, "second.txt"), "second pack\n");
    git(repo, "add", "second.txt");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Second");
    git(repo, "repack", "-q", "-d");
    git(repo, "config", "gc.autoPackLimit", "1");
    git(repo, "config", "gc.autoDetach", "false");
    const alpha = await editCandidate("alpha-job", "alpha.txt", "changed alpha\n");
    expect(await packCount()).toBe(2);

    const staged = await stage([alpha]);

    expect(await readFile(join(staged.path, "alpha.txt"), "utf8")).toBe("changed alpha\n");
    expect(await packCount()).toBe(2);
  });

  it("only uses an uncaptured HEAD from the branch created for that candidate", async () => {
    const { worktree } = await createWorktree({
      ...targetOptions(), realCwd: repo, jobId: "legacy-job", mode: "write",
    });
    await writeFile(join(worktree.path, "alpha.txt"), "legacy candidate change\n");
    git(worktree.path, "add", "alpha.txt");
    git(worktree.path, "commit", "--no-gpg-sign", "-qm", "Legacy commit");
    const candidates = [{ job_id: "legacy-job", worktree }];
    await expect(checkIntegration({ ...targetOptions(), candidates })).resolves.toMatchObject({
      ok: true, candidates: [{ ready: true, changed_files: ["alpha.txt"] }],
    });
    await expect(stageIntegration({ ...targetOptions(), candidates, integrationId: "no-capture" }))
      .rejects.toMatchObject({ code: "WORKTREE_ERROR" });

    git(worktree.path, "checkout", "-qb", "different-branch");
    await expect(checkIntegration({ ...targetOptions(), candidates })).resolves.toMatchObject({
      ok: false, candidates: [{ ready: false }],
    });
  });

  it("refuses to treat Git submodule pointers as ordinary working-tree changes", async () => {
    const source = await candidate("gitlink-job", async (path) => {
      const sha = git(path, "rev-parse", "HEAD");
      git(path, "update-index", "--add", "--cacheinfo", `160000,${sha},submodule`);
      git(path, "commit", "--no-gpg-sign", "-qm", "Record submodule pointer");
    });
    const candidates = [source];
    await expect(checkIntegration({ ...targetOptions(), candidates })).resolves.toMatchObject({
      ok: false, candidates: [{ ready: false, reason: expect.stringMatching(/submodule|gitlink/i) }],
    });
    await expect(stageIntegration({ ...targetOptions(), candidates, integrationId: "gitlink-stage" }))
      .rejects.toMatchObject({ code: "WORKTREE_ERROR" });
  });

  it("removes a partial stage when a later candidate conflicts", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "first replacement\n");
    const beta = await editCandidate("beta-job", "alpha.txt", "second replacement\n");
    const before = git(repo, "worktree", "list", "--porcelain");

    const result = await stageIntegration({ ...targetOptions(), integrationId: "staged", candidates: [alpha, beta] });

    expect(result).toMatchObject({
      ok: false, error_code: "INTEGRATION_CONFLICT", conflicting_job_id: beta.job_id,
      applied_job_ids: [alpha.job_id], conflicting_paths: ["alpha.txt"], message: expect.any(String),
    });
    expect(git(repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(git(repo, "branch", "--list", "orch/staged")).toBe("");
    await expect(stat(join(dirname(alpha.worktree.path), "staged"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await listWorktreeManifests(worktreesDir)).map((manifest) => manifest.jobId).sort()).toEqual([
      alpha.job_id, beta.job_id,
    ]);
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("applies exact file changes without updating HEAD or the index and cleans both worktrees", async () => {
    const binary = Buffer.from([0, 1, 2, 255, 0, 42]);
    const source = await candidate("mixed-job", async (path) => {
      await Promise.all([
        writeFile(join(path, "added.txt"), "new file\n"),
        writeFile(join(path, "alpha.txt"), "edited file\n"),
        rm(join(path, "delete.txt")),
        rename(join(path, "original file.txt"), join(path, "renamed file.txt")),
        writeFile(join(path, "data.bin"), binary),
      ]);
    });
    const staged = await stage([source]);
    expect(staged.has_binary_files).toBe(true);
    const head = git(repo, "rev-parse", "HEAD");
    await writeFile(join(repo, "unrelated.txt"), "staged local edit\n");
    git(repo, "add", "unrelated.txt");
    await writeFile(join(repo, "unrelated.txt"), "unstaged local edit\n");
    const indexBefore = await readFile(join(gitCommonDir, "index"));

    const result = await applyIntegration({
      ...targetOptions(), stagedWorktree: staged.worktree, sourceCandidates: [source], allowApply: true, cleanup: true,
    });

    expect(result).toMatchObject({
      applied: true, candidate_sha: staged.candidate_sha, artifact_digest: staged.artifact_digest,
      cleaned_job_ids: expect.arrayContaining([source.job_id, staged.integration_id]), cleanup_warnings: [],
    });
    expect([...result.changed_files].sort()).toEqual([
      "added.txt", "alpha.txt", "data.bin", "delete.txt", "original file.txt", "renamed file.txt",
    ]);
    expect(result.diff_stat).toContain("data.bin");
    expect(await readFile(join(repo, "added.txt"), "utf8")).toBe("new file\n");
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("edited file\n");
    expect(await readFile(join(repo, "data.bin"))).toEqual(binary);
    await expect(stat(join(repo, "delete.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(repo, "original file.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(repo, "renamed file.txt"), "utf8")).toBe("preserve this through the rename\n");
    expect(await readFile(join(repo, "unrelated.txt"), "utf8")).toBe("unstaged local edit\n");
    expect(await readFile(join(gitCommonDir, "index"))).toEqual(indexBefore);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    await expect(stat(staged.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(source.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(git(repo, "branch", "--list", "orch/*")).toBe("");
    await expect(listWorktreeManifests(worktreesDir)).resolves.toEqual([]);
  });

  it("checks the whole checkout from a nested target and protects an untracked parent path", async () => {
    const source = await candidate("new-dir-job", async (path) => {
      await mkdir(join(path, "new-dir"));
      await writeFile(join(path, "new-dir", "file.txt"), "candidate file\n");
    });
    const staged = await stage([source]);
    const nestedTarget = join(repo, "cwd");
    await mkdir(nestedTarget);
    await writeFile(join(repo, "new-dir"), "untracked parent\n");
    const target = { ...targetOptions(), targetCwd: nestedTarget };
    await expect(checkIntegration({ ...target, candidates: [source] })).resolves.toMatchObject({
      ok: false, dirty_target_paths: ["new-dir"], unrelated_dirty_count: 0,
    });
    await expect(applyIntegration({ ...target, stagedWorktree: staged.worktree, allowApply: true }))
      .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["new-dir"] } });
    expect(await readFile(join(repo, "new-dir"), "utf8")).toBe("untracked parent\n");

    await rm(join(repo, "new-dir"));
    const head = git(repo, "rev-parse", "HEAD");
    await expect(applyIntegration({ ...target, stagedWorktree: staged.worktree, allowApply: true }))
      .resolves.toMatchObject({ applied: true, changed_files: ["new-dir/file.txt"] });
    expect(await readFile(join(repo, "new-dir", "file.txt"), "utf8")).toBe("candidate file\n");
    expect(git(repo, "diff", "--cached")).toBe("");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("does not apply patches to paths with edits hidden by assume-unchanged", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const staged = await stage([alpha]);
    git(repo, "update-index", "--assume-unchanged", "alpha.txt");
    await writeFile(join(repo, "alpha.txt"), "a hidden local edit\n");
    expect(git(repo, "status", "--porcelain=v1")).toBe("");

    await expect(checkIntegration({ ...targetOptions(), candidates: [alpha] })).resolves.toMatchObject({
      ok: false, dirty_target_paths: ["alpha.txt"], unrelated_dirty_count: 0,
    });
    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true }))
      .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["alpha.txt"] } });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("a hidden local edit\n");
  });

  it("refuses to overwrite a local edit made after staging", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const staged = await stage([alpha]);
    await writeFile(join(repo, "alpha.txt"), "local alpha\n");

    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true }))
      .rejects.toMatchObject({ code: "TARGET_DIRTY" });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("local alpha\n");
    expect(await readFile(join(staged.path, "alpha.txt"), "utf8")).toBe("candidate alpha\n");
  });

  it("judges the target only inside the caller's claim, so a write that ended right before the claim was granted is never applied over", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const staged = await stage([alpha]);
    const head = git(repo, "rev-parse", "HEAD");
    const order: string[] = [];
    // The claim is the caller's exclusive hold on the target. `beforeWork` is a writer that finished while the apply waited for it.
    const applyAfter = (beforeWork: () => Promise<void>) => applyIntegration({
      ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true, requireVerifiedBase: true,
      guardTarget: async (work) => {
        order.push("claimed");
        await beforeWork();
        try {
          return await work({ unconfirmed: () => order.push("unconfirmed") });
        } finally {
          order.push("released");
        }
      },
    });

    // An edit at a staged path: the working-state check runs inside the claim and sees it.
    await expect(applyAfter(() => writeFile(join(repo, "alpha.txt"), "written before the claim\n"))).rejects.toMatchObject({ code: "TARGET_DIRTY" });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("written before the claim\n");
    await writeFile(join(repo, "alpha.txt"), "base alpha\n");
    // A moved HEAD: the verified-base check runs inside the claim too.
    await expect(applyAfter(async () => { git(repo, "commit", "--no-gpg-sign", "--allow-empty", "-qm", "Moved"); }))
      .rejects.toMatchObject({ code: "VERIFICATION_REQUIRED" });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("base alpha\n");
    expect(order).toEqual(["claimed", "released", "claimed", "released"]);

    // Negative control: an untouched target is applied, and the claim is given back after Git wrote, with nothing unconfirmed.
    git(repo, "reset", "-q", "--soft", head);
    order.length = 0;
    await expect(applyAfter(async () => {})).resolves.toMatchObject({ applied: true, changed_files: ["alpha.txt"] });
    expect(order).toEqual(["claimed", "released"]);
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("candidate alpha\n");
  });

  it("never looks at or writes the target when the caller's claim on it is refused", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const staged = await stage([alpha]);
    const work = vi.fn();
    await expect(applyIntegration({
      ...targetOptions(), stagedWorktree: staged.worktree, allowApply: true,
      guardTarget: async () => {
        work();
        throw Object.assign(new Error("fixture: the target is held"), { code: "CHECKOUT_QUARANTINED" });
      },
    })).rejects.toMatchObject({ code: "CHECKOUT_QUARANTINED" });
    expect(work).toHaveBeenCalledTimes(1);
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("base alpha\n");
  });

  it("keeps a worktree whose removal claim is refused, on discard and on apply with cleanup, and still removes the others", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const beta = await editCandidate("beta-job", "beta.txt", "candidate beta\n");
    const refusal = "fixture: held by a live writer lease";
    const claimed: string[] = [];
    // The claim on alpha's worktree is refused (a writer of another runner holds it); every other claim is granted.
    const guardRemoval = async <T>(candidate: IntegrationCandidate, remove: () => Promise<T>): Promise<T> => {
      if (candidate.job_id === alpha.job_id) throw new Error(refusal);
      claimed.push(candidate.job_id);
      return remove();
    };

    await expect(discardCandidates({ gitCommonDir, worktreesDir, locksDir, candidates: [alpha, beta], guardRemoval })).resolves.toEqual({
      results: [{ job_id: alpha.job_id, removed: false, reason: refusal }, { job_id: beta.job_id, removed: true }],
    });
    expect(claimed).toEqual([beta.job_id]);
    expect(await readFile(join(alpha.worktree.path, "alpha.txt"), "utf8")).toBe("candidate alpha\n");
    await expect(stat(beta.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });

    const staged = await stage([alpha]);
    const applied = await applyIntegration({
      ...targetOptions(), stagedWorktree: staged.worktree, sourceCandidates: [alpha], allowApply: true, cleanup: true, guardRemoval,
    });
    expect(applied).toMatchObject({ applied: true, cleaned_job_ids: [staged.integration_id], cleanup_warnings: [`${alpha.job_id}: ${refusal}`] });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("candidate alpha\n");
    expect(await readFile(join(alpha.worktree.path, "alpha.txt"), "utf8")).toBe("candidate alpha\n");
    await expect(stat(staged.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to apply when writes to the target are disabled", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const staged = await stage([alpha]);

    await expect(applyIntegration({ ...targetOptions(), stagedWorktree: staged.worktree, allowApply: false }))
      .rejects.toMatchObject({
        code: "SANDBOX_POLICY_VIOLATION", message: "orch_integrate apply is disabled by defaults.allow_integrate_apply.", retryable: false,
      });
    expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("base alpha\n");
  });

  it("discards captured worktrees and their temporary branches", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const beta = await editCandidate("beta-job", "beta.txt", "candidate beta\n");

    await expect(discardCandidates({ gitCommonDir, worktreesDir, locksDir, candidates: [alpha, beta] })).resolves.toEqual({
      results: [{ job_id: alpha.job_id, removed: true }, { job_id: beta.job_id, removed: true }],
    });
    await expect(stat(alpha.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(beta.worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(git(repo, "branch", "--list", "orch/*")).toBe("");
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("preserves new edits in a candidate worktree when discard is refused", async () => {
    const alpha = await editCandidate("alpha-job", "alpha.txt", "candidate alpha\n");
    const edited = join(alpha.worktree.path, "alpha.txt");
    await writeFile(edited, "an edit made after capture\n");

    await expect(discardCandidates({ gitCommonDir, worktreesDir, locksDir, candidates: [alpha] })).resolves.toEqual({
      results: [{ job_id: alpha.job_id, removed: false, reason: expect.any(String) }],
    });
    expect(await readFile(edited, "utf8")).toBe("an edit made after capture\n");
    expect(git(alpha.worktree.path, "rev-parse", "HEAD")).toBe(alpha.worktree.result_commit);
  });

  it("does not discard a newer captured artifact in a reused candidate worktree", async () => {
    const earlier = await editCandidate("continued-job", "alpha.txt", "first result\n");
    const worktree = earlier.worktree;
    await writeFile(join(worktree.path, "alpha.txt"), "a newer capture\n");
    const newer = await captureWorktreeArtifact(worktree, { jobId: "continued-job", gitCommonDir, locksDir });
    expect(newer.result_commit).not.toBe(earlier.worktree.result_commit);

    const beforeCapture = {
      job_id: "before-capture", worktree: { ...worktree, result_commit: undefined, artifact_digest: undefined },
    };
    await expect(discardCandidates({
      gitCommonDir, worktreesDir, locksDir, candidates: [earlier, beforeCapture],
    })).resolves.toEqual({
      results: [earlier, beforeCapture].map(({ job_id }) => ({ job_id, removed: false, reason: expect.any(String) })),
    });
    expect(git(worktree.path, "rev-parse", "HEAD")).toBe(newer.result_commit);
    expect(await readFile(join(worktree.path, "alpha.txt"), "utf8")).toBe("a newer capture\n");
  });

  it("puts only anonymous evidence in judge prompts and patches and reverses the candidate order", async () => {
    const alphaIdentity = {
      job_id: "job-blind-alpha-7f3c9e21", subtask_id: "subtask-blind-alpha", harness: "harness-blind-alpha", model: "model-blind-alpha",
    };
    const betaIdentity = { job_id: "job-blind-beta-5a8d0b46", harness: "harness-blind-beta", model: "model-blind-beta" };
    const originalWorktreeOwner = "original-blind-worktree";
    const fixtureSecret = "judge-fixture-private-value";
    const privateValues = [...Object.values(alphaIdentity), ...Object.values(betaIdentity), originalWorktreeOwner, fixtureSecret];
    // Job IDs, worktree owners and credentials never reach a patch; harness, model and subtask names are ordinary words
    // there (source text), so the patch keeps them while the prompt packet still never names them.
    const patchPrivateValues = [alphaIdentity.job_id, betaIdentity.job_id, originalWorktreeOwner, fixtureSecret];
    const evidence = privateValues.join(" ");
    const alpha: IntegrationCandidate = {
      ...await editCandidate(originalWorktreeOwner, "alpha.txt", `alpha anonymous change\n${evidence}\n`),
      ...alphaIdentity,
      summary: `Summary for ${evidence}`,
      verification: {
        status: "passed", source: "self_reported", recorded_at: "2026-01-01T00:00:00Z",
        summary: `Verification for ${evidence}`,
      },
      patch_report: {
        files_changed: ["alpha.txt"], checks_run: [`Checks for ${evidence}`], checks_passed: true,
        open_issues: [], verification_source: "self_reported",
      },
    };
    const beta = {
      ...await editCandidate(betaIdentity.job_id, "beta.txt", `beta anonymous change\n${evidence}\n`),
      ...betaIdentity,
    };
    const checkResult = await checkIntegration({ ...targetOptions(), candidates: [alpha, beta] });
    const options = { planId: "plan-blind", gitCommonDir, checkResult, extraSecrets: [fixtureSecret] };

    const first = await buildBlindJudgeBundle({ ...options, judgeDir: join(root, "judge-one"), candidates: [alpha, beta] });
    const reordered = await buildBlindJudgeBundle({ ...options, judgeDir: join(root, "judge-reordered"), candidates: [beta, alpha] });
    const second = await buildBlindJudgeBundle({ ...options, judgeDir: join(root, "judge-two"), candidates: [alpha, beta], permutation: 2 });

    const jobsInOrder = (bundle: typeof first) => bundle.orderedLabels.map((label) => bundle.labelMap[label]);
    expect(first.labelMap).toEqual(reordered.labelMap);
    expect(first.orderedLabels).toEqual(reordered.orderedLabels);
    expect([...jobsInOrder(first)].sort()).toEqual([alpha.job_id, beta.job_id]);
    expect(jobsInOrder(second)).toEqual([...jobsInOrder(first)].reverse());

    for (const bundle of [first, reordered, second]) {
      expect(bundle.promptPacket).toContain("Checks for");
      for (const label of bundle.orderedLabels) {
        expect(bundle.promptPacket).toContain(`Candidate ${label}`);
        const patch = await readFile(join(bundle.bundleDir, `${label}.patch`), "utf8");
        const expectedChange = bundle.labelMap[label] === alpha.job_id ? "alpha" : "beta";
        expect(bundle.promptPacket).toContain(`${label}.patch`);
        expect(patch).toContain(`+${expectedChange} anonymous change`);
        for (const privateValue of patchPrivateValues) expect(patch).not.toContain(privateValue);
        for (const privateValue of privateValues) expect(bundle.promptPacket).not.toContain(privateValue);
      }
    }
  });

  it("keeps real source paths and words such as harness names intact in judge patches", async () => {
    const jobId = "3c1f6a0e-9b7d-4e52-8a14-2f60d9c7b531";
    const sourceFile = "src/adapters/claude.ts";
    const source = 'export const driver = "claude";\nexport const fallback = "codex";\n';
    const changed = await candidate(jobId, async (path) => {
      await mkdir(join(path, dirname(sourceFile)), { recursive: true });
      await writeFile(join(path, sourceFile), source);
    });
    const identity = { subtask_id: "impl", harness: "claude", model: "claude-opus-5-5" };
    const alpha: IntegrationCandidate = {
      ...changed, ...identity,
      patch_report: {
        files_changed: [sourceFile], checks_run: [`claude-opus-5-5 ran the tests for ${jobId}`], checks_passed: true,
        open_issues: [], verification_source: "self_reported",
      },
    };

    const bundle = await buildBlindJudgeBundle({ planId: "plan-paths", gitCommonDir, judgeDir: join(root, "judge-paths"), candidates: [alpha] });

    const patch = await readFile(join(bundle.bundleDir, "A.patch"), "utf8");
    expect(patch).toContain(`diff --git a/${sourceFile} b/${sourceFile}`);
    expect(patch).toContain('+export const driver = "claude";');
    expect(patch).toContain('+export const fallback = "codex";');
    expect(patch).not.toContain("[REDACTED]");
    expect(patch).not.toContain(jobId);
    // The packet lists the real path, but never the candidate's job, model or worker-reported identity.
    expect(bundle.promptPacket).toContain(sourceFile);
    expect(bundle.promptPacket).not.toContain(jobId);
    expect(bundle.promptPacket).not.toContain(identity.model);
    expect(bundle.promptPacket).not.toContain(`orch/${jobId}`);
    expect(bundle.promptPacket).not.toMatch(/"(?:harness|model|subtask_id|job_id)"/);
    expect(bundle.promptPacket).toContain("[REDACTED] ran the tests for [REDACTED]");
  });

  it("scrubs harness and model names from worker prose in any case and display form, but never from patches", async () => {
    const source = "// Claude Sonnet 5.5 and CODEX wrote this; claude reviewed it with GPT-6.2 Astra.\n";
    const changed = (jobId: string, file: string) => candidate(jobId, (path) => writeFile(join(path, file), source));
    const alpha: IntegrationCandidate = {
      ...await changed("prose-alpha", "alpha.txt"), harness: "claude", model: "claude-sonnet-5-5",
      verification: { status: "passed", source: "self_reported", recorded_at: "2026-01-01T00:00:00Z", check_id: "CLAUDE-suite" },
      patch_report: {
        checks_run: ["Claude Sonnet 5.5 ran npm test", "CLAUDE re-ran it", "sonnet agreed", "claude_sonnet_5_5 signed off"],
        checks_passed: true,
      },
    };
    const beta: IntegrationCandidate = {
      ...await changed("prose-beta", "beta.txt"), harness: "codex", model: "gpt-6.2-astra",
      patch_report: { checks_run: ["Codex CLI ran npm test", "GPT-6.2 Astra approved", "ASTRA again"], checks_passed: true },
    };

    const bundle = await buildBlindJudgeBundle({
      planId: "plan-prose", gitCommonDir, judgeDir: join(root, "judge-prose"), candidates: [alpha, beta],
    });

    expect(bundle.promptPacket).toContain("ran npm test");
    expect(bundle.promptPacket).toContain("[REDACTED] re-ran it");
    expect(bundle.promptPacket).not.toMatch(/claude|sonnet|codex|astra|gpt-6/i);
    for (const label of bundle.orderedLabels) {
      const job = [alpha, beta].find(({ job_id }) => job_id === bundle.labelMap[label]);
      const worktree = job?.worktree;
      expect(worktree?.result_commit).toBeTruthy();
      const raw = execFileSync("git", [
        "-c", "core.quotePath=false", "diff", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-textconv",
        "--no-color", "--no-renames", "--no-relative", "--ignore-submodules=all",
        worktree?.base_commit ?? "", worktree?.result_commit ?? "", "--",
      ], { cwd: repo, env: isolatedGitEnvironment(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      expect(raw.toString("utf8")).toContain(source.trimEnd());
      expect(await readFile(join(bundle.bundleDir, `${label}.patch`))).toEqual(raw);
    }
  });

  it("scrubs a distinctive model word only as a whole word, and a full display name without leftovers", async () => {
    const changed = (jobId: string, file: string) => candidate(jobId, (path) => writeFile(join(path, file), "x\n"));
    const nano: IntegrationCandidate = {
      ...await changed("words-1", "one.txt"), harness: "codex", model: "gpt-5-nano",
      patch_report: { checks_run: ["timed in nanoseconds by GPT 5 Nano", "Nano said ok"], checks_passed: true },
    };
    const coder: IntegrationCandidate = {
      ...await changed("words-2", "two.txt"), harness: "opencode", model: "qwen3-coder",
      patch_report: { checks_run: ["fixed the decoder", "Qwen3 Coder ran npm test", "the coder agreed"], checks_passed: true },
    };
    const sonnet: IntegrationCandidate = {
      ...await changed("words-3", "three.txt"), harness: "claude", model: "claude-sonnet-5-5",
      patch_report: { checks_run: ["Claude Sonnet 5.5 checked src/adapters/claude.ts"], checks_passed: true },
    };

    const bundle = await buildBlindJudgeBundle({
      planId: "plan-words", gitCommonDir, judgeDir: join(root, "judge-words"), candidates: [nano, coder, sonnet],
    });

    expect(bundle.promptPacket).toContain("timed in nanoseconds by [REDACTED]");
    expect(bundle.promptPacket).toContain("fixed the decoder");
    expect(bundle.promptPacket).toContain("[REDACTED] said ok");
    expect(bundle.promptPacket).toContain("the [REDACTED] agreed");
    expect(bundle.promptPacket).toContain("[REDACTED] checked src/adapters/[REDACTED].ts");
    expect(bundle.promptPacket).not.toMatch(/sonnet|qwen|gpt|\b5\.5\b/i);
  });

  it("inlines a bounded, angle- and identity-scrubbed patch_excerpt so a cwd_only judge needs no patch_file", async () => {
    const angle = "Prefer immutable snapshot copies";
    type Evidence = { candidate: string; patch_file: string; patch_excerpt: string; patch_truncated: boolean; patch_bytes: number };
    const evidenceOf = (packet: string): Evidence[] => packet.split("\n")
      .filter((line) => line.startsWith("{") && line.includes('"candidate"')).map((line) => JSON.parse(line) as Evidence);

    const small: IntegrationCandidate = {
      ...await candidate("excerpt-small", (path) => writeFile(join(path, "small.txt"),
        `visible inline change\n// ${angle.toUpperCase()} by claude-sonnet-5-5\n`)),
      harness: "claude", model: "claude-sonnet-5-5", approach_angle: angle,
    };
    const smallBundle = await buildBlindJudgeBundle({ planId: "plan-excerpt", gitCommonDir, judgeDir: join(root, "judge-excerpt"), candidates: [small] });
    const [smallEvidence] = evidenceOf(smallBundle.promptPacket);
    const patchFile = await readFile(join(smallBundle.bundleDir, "A.patch"), "utf8");
    expect(smallEvidence.patch_excerpt).toContain("+visible inline change");
    expect(smallEvidence).toMatchObject({ patch_truncated: false, patch_bytes: Buffer.byteLength(patchFile) });
    expect(smallEvidence.patch_file).toContain("A.patch");
    // The angle is scrubbed from both views; the model name only from the inline excerpt, which sits in the prompt.
    expect(patchFile.toLowerCase()).not.toContain(angle.toLowerCase());
    expect(smallEvidence.patch_excerpt.toLowerCase()).not.toContain(angle.toLowerCase());
    expect(patchFile).toContain("claude-sonnet-5-5");
    expect(smallBundle.promptPacket).not.toMatch(/claude|sonnet/i);

    // A patch far over the packet budget is cut to the candidate's share, never dropped, and flagged truncated.
    const bigLine = (index: number) => `line ${index} ${"x".repeat(60)}\n`;
    const big = (jobId: string, file: string) => candidate(jobId, (path) =>
      writeFile(join(path, file), Array.from({ length: 4_000 }, (_, index) => bigLine(index)).join("")));
    const bigBundle = await buildBlindJudgeBundle({
      planId: "plan-excerpt-big", gitCommonDir, judgeDir: join(root, "judge-excerpt-big"),
      candidates: [await big("excerpt-big-1", "big1.txt"), await big("excerpt-big-2", "big2.txt")],
    });
    expect(Buffer.byteLength(bigBundle.promptPacket)).toBeLessThanOrEqual(48 * 1024);
    const bigEvidence = evidenceOf(bigBundle.promptPacket);
    expect(bigEvidence).toHaveLength(2);
    for (const entry of bigEvidence) {
      expect(entry.patch_truncated).toBe(true);
      expect(entry.patch_bytes).toBeGreaterThan(100_000);
      expect(entry.patch_excerpt).toContain("+line 0 ");
      expect(entry.patch_excerpt).toMatch(/\[Patch excerpt truncated; see patch_truncated and patch_file\.\]\n$/);
      expect(Buffer.byteLength(entry.patch_excerpt)).toBeGreaterThan(16_000);
    }
  });
});

/** The mock CLI runs whatever follows the last marker in its prompt, so judge packets can be prepended safely. */
const SCRIPT_MARKER = "SCRIPT:";
const script = (code: string) => `${SCRIPT_MARKER}${code}`;
const say = (text: string) => `require("node:fs").writeSync(1, JSON.stringify(${JSON.stringify(text)}) + "\\n");`;
const fence = (value: unknown) => "```orch_result\n" + JSON.stringify(value) + "\n```";
const writeFileCode = (file: string, content: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)});`;
const VERDICT_APPROVE = { decision: "approve", reasons: ["Looks right."], must_fix: [] };
const SCORES = { spec_compliance: 8, correctness: 8, risk: 2, test_evidence: "none" };
/** A valid judge decision over the labels A and B; `"none"` is the contract's "no acceptable candidate". */
const judgeDecision = (winner: "A" | "B" | "none") =>
  script(say(fence({ winner, ranking: winner === "B" ? ["B", "A"] : ["A", "B"], per_candidate: { A: SCORES, B: SCORES } })));
const BASE_ITEM = { harness: "claude", model: "claude-sonnet-5-5", effort: "low" } as const;
const readonlyItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE_ITEM, id, mode: "readonly", isolation: "shared", ...extra });
const writeItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE_ITEM, id, mode: "write", isolation: "worktree", ...extra });
const TOURNAMENT_REFUSED = { code: "TOURNAMENT_NOT_WINNER", retryable: false, safe_to_reroute: false } as const;
const GATE_BLOCKED = { code: "INTEGRATION_GATE_BLOCKED", retryable: false, safe_to_reroute: false } as const;
const RUNNER_TEST_MS = 30_000;

describe("integration gates and tournament winners (runner)", () => {
  let root: string;
  let repo: string;
  let runner: OrchestratorRunner;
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

  /** A second runner on the same state: what a restarted server, or another MCP client's server, sees. */
  async function restart(): Promise<void> {
    await runner.shutdown();
    runner = await makeRunner();
  }

  const ledgerFile = (planId: string) => join(root, "runs", "plans", `${planId}.json`);
  const plansLedger = () => new PlanLedger(join(root, "runs", "plans"));
  const deniedEvents = async (planId: string) =>
    (await readPlanTimeline({ planId, plansDir: join(root, "runs", "plans") })).events.filter((event) => event.kind === "integration_denied");

  /** Rewrites stored job records the way another version would have saved them; the restarted server reads the copies on disk. */
  async function rewriteJobRecords(jobIds: readonly string[], change: (record: Record<string, unknown>) => void): Promise<void> {
    await runner.shutdown();
    for (const jobId of jobIds) {
      const file = join(root, "runs", jobId, "meta.json");
      const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      change(record);
      await writeFile(file, JSON.stringify(record));
    }
    runner = await makeRunner();
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-integration-gates-")));
    repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-q", "--template=");
    await writeFile(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Initial");
    runners = [];
    runner = await makeRunner();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      for (const created of runners) await created.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  function reviewedPlan(planId: string): StoredPlan {
    return {
      plan_id: planId, cwd: repo, items: [
        writeItem("author", { prompt: script(writeFileCode("feature.txt", "first\n") + say("built")) }),
        writeItem("docs", { prompt: script(writeFileCode("docs.txt", "docs\n") + say("built")) }),
        readonlyItem("review", { depends_on: ["author"], output: "verdict", prompt: script(say(fence(VERDICT_APPROVE))) }),
      ],
    };
  }

  /** A two-candidate tournament whose judges answer with the given labels (one entry per judge permutation). */
  function tournamentPlan(planId: string, winners: ReadonlyArray<"A" | "B" | "none">): StoredPlan {
    const candidates = ["pick@1", "pick@2"];
    return {
      plan_id: planId, cwd: repo, items: [
        writeItem("pick@1", { tournament_group: "pick", candidate_index: 1, prompt: script(writeFileCode("answer.txt", "first\n") + say("one")) }),
        writeItem("pick@2", { tournament_group: "pick", candidate_index: 2, prompt: script(writeFileCode("answer.txt", "second\n") + say("two")) }),
        ...winners.map((winner, index) => readonlyItem(index === 0 ? "pick.judge" : `pick.judge#${index + 1}`, {
          tournament_group: "pick", is_judge: true, judge_candidates: candidates, judge_permutation: index + 1, depends_on: candidates,
          output: "judge", prompt: judgeDecision(winner),
        })),
      ],
    };
  }

  /**
   * Runs both candidates and every judge. Labels are assigned by the server (permutation 2 is the exact reverse of permutation
   * 1), so who won is read back from the server-owned label map of the first judge, never assumed.
   */
  async function runTournament(planId: string, winners: ReadonlyArray<"A" | "B" | "none">, extra: Partial<StoredPlan> = {}) {
    runner.savePlan({ ...tournamentPlan(planId, winners), ...extra });
    const first = await runner.run({ plan_id: planId, subtask_id: "pick@1" });
    const second = await runner.run({ plan_id: planId, subtask_id: "pick@2" });
    expect([first.status, second.status]).toEqual(["completed", "completed"]);
    const judges: JobRecord[] = [];
    for (const [index] of winners.entries()) {
      const judge = await runner.run({ plan_id: planId, subtask_id: index === 0 ? "pick.judge" : `pick.judge#${index + 1}` });
      expect(judge).toMatchObject({ status: "completed", result: { contract: "valid" } });
      judges.push(judge);
    }
    const labels = (await runner.getJudgeLabelMap(judges[0].job_id))!;
    const labelled = (label: "A" | "B") => [first, second].find((job) => job.job_id === labels[label])!;
    return { first, second, judges, labelA: labelled("A"), labelB: labelled("B") };
  }

  it("persists a version 1 integration_gates manifest for reviewed writers and tournament candidates", async () => {
    runner.savePlan(reviewedPlan("gated"));
    runner.savePlan(tournamentPlan("duel", ["A", "B"]));

    expect((await runner.getPersistedPlan("gated"))?.integration_gates).toEqual({
      version: 1,
      by_writer: {
        author: { required_reviews: ["review"], required_judges: [] },
        docs: { required_reviews: [], required_judges: [] },
      },
    });
    const candidateGates = { required_reviews: [], required_judges: ["pick.judge", "pick.judge#2"], tournament_group: "pick" };
    const duel = (await runner.getPersistedPlan("duel"))!;
    expect(duel.integration_gates).toEqual({ version: 1, by_writer: { "pick@1": candidateGates, "pick@2": candidateGates } });
    // The manifest is on disk (a restarted server reads it back), and the same nodes always derive the same manifest.
    expect((JSON.parse(await readFile(ledgerFile("duel"), "utf8")) as { integration_gates: unknown }).integration_gates).toEqual(duel.integration_gates);
    expect(deriveIntegrationGates(duel.nodes, duel.node_order)).toEqual(duel.integration_gates);

    // A ledger written before the manifest existed is gated by what its nodes derive; a persisted manifest only ever adds gates.
    const { integration_gates: _manifest, ...legacy } = duel;
    expect(effectiveIntegrationGates(legacy)).toEqual(duel.integration_gates);
    const { "pick.judge#2": _dropped, ...withoutSecondJudge } = duel.nodes;
    expect(effectiveIntegrationGates({ ...duel, nodes: withoutSecondJudge }).by_writer["pick@1"].required_judges)
      .toEqual(["pick.judge", "pick.judge#2"]);
  });

  it("gates check, stage and apply on the required review and refuses once that gate node is gone", async () => {
    const planId = "gated";
    runner.savePlan(reviewedPlan(planId));
    const author = await runner.run({ plan_id: planId, subtask_id: "author" });
    // The review has not run: the existing, retryable dependency gate answers.
    await expect(runner.integrate({ action: "check", job_ids: [author.job_id] })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING", retryable: true });
    await runner.run({ plan_id: planId, subtask_id: "review" });
    expect(await runner.integrate({ action: "check", job_ids: [author.job_id] })).toMatchObject({ check: { ok: true } });
    const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
    expect(staged.stage).toMatchObject({ ok: true });

    // The review node disappears from the ledger while the server-owned manifest still requires it.
    const persisted = (await runner.getPersistedPlan(planId))!;
    delete persisted.nodes.review;
    persisted.node_order = persisted.node_order.filter((id) => id !== "review");
    persisted.waves = persisted.waves.map((wave) => wave.filter((id) => id !== "review")).filter((wave) => wave.length > 0);
    await plansLedger().savePlan(persisted);
    await restart();

    const blocked = { ...GATE_BLOCKED, details: { plan_id: planId, job_id: author.job_id, missing_gate: "review", reason: "gate_node_missing" } };
    await expect(runner.integrate({ action: "check", job_ids: [author.job_id] })).rejects.toMatchObject(blocked);
    await expect(runner.integrate({ action: "stage", job_ids: [author.job_id] })).rejects.toMatchObject(blocked);
    await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject(blocked);
    await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, RUNNER_TEST_MS);

  it("fails closed when the ledger of a plan it still expects is missing or unreadable", async () => {
    const planId = "ledgerless";
    runner.savePlan(reviewedPlan(planId));
    const docs = await runner.run({ plan_id: planId, subtask_id: "docs" });
    const staged = await runner.integrate({ action: "stage", job_ids: [docs.job_id] });
    expect(staged.stage).toMatchObject({ ok: true });
    await runner.getPersistedPlan(planId);

    // Unreadable is never "absent": the gates cannot be checked, whoever asks.
    await writeFile(ledgerFile(planId), "{ not json");
    await restart();
    await expect(runner.integrate({ action: "check", job_ids: [docs.job_id] })).rejects.toMatchObject({
      ...GATE_BLOCKED, details: { plan_id: planId, job_id: docs.job_id, reason: "plan_ledger_unreadable" },
    });
    // Gone: the staged integration still names the plan, so its apply is refused as well.
    await rm(ledgerFile(planId));
    await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({
      ...GATE_BLOCKED, details: { plan_id: planId, reason: "plan_ledger_missing" },
    });
    await expect(stat(join(repo, "docs.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, RUNNER_TEST_MS);

  it("integrates only the judged winner: a loser named by job_ids is TOURNAMENT_NOT_WINNER on check, stage and apply", async () => {
    const planId = "single-judge";
    const { judges, labelA: winner, labelB: loser } = await runTournament(planId, ["A"]);
    expect((await runner.getJudgeLabelMap(judges[0].job_id))?.A).toBe(winner.job_id);

    const refused = {
      ...TOURNAMENT_REFUSED,
      details: { plan_id: planId, job_id: loser.job_id, tournament_group: "pick", reason: "not_winner", winner_job_ids: [winner.job_id] },
    };
    await expect(runner.integrate({ action: "check", job_ids: [loser.job_id] })).rejects.toMatchObject(refused);
    await expect(runner.integrate({ action: "stage", job_ids: [loser.job_id] })).rejects.toMatchObject(refused);
    // Winner and loser together are refused as a whole, and neither is proposed by default.
    await expect(runner.integrate({ action: "check", job_ids: [winner.job_id, loser.job_id] })).rejects.toMatchObject(TOURNAMENT_REFUSED);
    await expect(runner.integrate({ action: "check", plan_id: planId })).rejects.toMatchObject({ code: "INVALID_INPUT" });

    expect(await runner.integrate({ action: "check", job_ids: [winner.job_id] })).toMatchObject({ job_ids: [winner.job_id], check: { ok: true } });
    const staged = await runner.integrate({ action: "stage", job_ids: [winner.job_id] });
    expect(staged.stage).toMatchObject({ ok: true });
    await restart();
    const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
    expect(applied.apply).toMatchObject({ applied: true, changed_files: ["answer.txt"] });
    expect(await readFile(join(repo, "answer.txt"), "utf8")).toBe(winner.subtask_id === "pick@1" ? "first\n" : "second\n");
  }, RUNNER_TEST_MS);

  it("refuses every candidate when the judge chose no winner or has not decided yet", async () => {
    const planId = "no-winner";
    runner.savePlan(tournamentPlan(planId, ["none"]));
    const first = await runner.run({ plan_id: planId, subtask_id: "pick@1" });
    const second = await runner.run({ plan_id: planId, subtask_id: "pick@2" });
    // Before the judge ran nothing proves a winner.
    await expect(runner.integrate({ action: "check", job_ids: [first.job_id] })).rejects.toMatchObject({
      ...TOURNAMENT_REFUSED, details: { reason: "judge_unresolved", judge: "pick.judge" },
    });
    const judge = await runner.run({ plan_id: planId, subtask_id: "pick.judge" });
    expect(judge).toMatchObject({ status: "completed", result: { contract: "valid", structured: { winner: "none" } } });
    for (const job of [first, second]) {
      for (const action of ["check", "stage"] as const) {
        await expect(runner.integrate({ action, job_ids: [job.job_id] })).rejects.toMatchObject({
          ...TOURNAMENT_REFUSED, details: { job_id: job.job_id, reason: "no_winner", judge: "pick.judge" },
        });
      }
    }
  }, RUNNER_TEST_MS);

  it("refuses both candidates when two judge permutations disagree", async () => {
    const planId = "split";
    // Permutation 2 reverses the labels, so two judges answering "A" name two different candidates.
    const { first, second, judges } = await runTournament(planId, ["A", "A"]);
    const [mapOne, mapTwo] = await Promise.all(judges.map((judge) => runner.getJudgeLabelMap(judge.job_id)));
    expect(mapOne?.A).not.toBe(mapTwo?.A);
    for (const job of [first, second]) {
      await expect(runner.integrate({ action: "stage", job_ids: [job.job_id] })).rejects.toMatchObject({
        ...TOURNAMENT_REFUSED,
        details: { job_id: job.job_id, reason: "judges_disagree", winner_job_ids: expect.arrayContaining([first.job_id, second.job_id]) },
      });
    }
    await expect(runner.integrate({ action: "check", job_ids: [first.job_id] })).rejects.toMatchObject(TOURNAMENT_REFUSED);
  }, RUNNER_TEST_MS);

  it("passes check, stage and apply for the unanimous winner of two permutations, and a single open judge blocks it", async () => {
    const planId = "unanimous";
    runner.savePlan(tournamentPlan(planId, ["A", "B"]));
    const first = await runner.run({ plan_id: planId, subtask_id: "pick@1" });
    const second = await runner.run({ plan_id: planId, subtask_id: "pick@2" });
    const judgeOne = await runner.run({ plan_id: planId, subtask_id: "pick.judge" });
    const winnerId = (await runner.getJudgeLabelMap(judgeOne.job_id))!.A;
    const winner = [first, second].find((job) => job.job_id === winnerId)!;
    const loser = [first, second].find((job) => job.job_id !== winnerId)!;
    // One of two required judges is not enough, even though it already named this candidate.
    await expect(runner.integrate({ action: "check", job_ids: [winner.job_id] })).rejects.toMatchObject({
      ...TOURNAMENT_REFUSED, details: { reason: "judge_unresolved", judge: "pick.judge#2" },
    });
    const judgeTwo = await runner.run({ plan_id: planId, subtask_id: "pick.judge#2" });
    expect((await runner.getJudgeLabelMap(judgeTwo.job_id))!.B).toBe(winnerId);

    // The decision is bound to the digest and commit each judge was shown.
    const judgeState = (await runner.getPersistedPlan(planId))!.nodes["pick.judge#2"].state;
    expect(judgeState.reviewed_upstream?.[winner.subtask_id!]).toMatchObject({
      job_id: winner.job_id, result_commit: winner.worktree?.result_commit, artifact_fingerprint: winner.worktree?.artifact_digest,
    });
    await expect(runner.integrate({ action: "check", job_ids: [loser.job_id] })).rejects.toMatchObject({
      ...TOURNAMENT_REFUSED, details: { reason: "not_winner", winner_job_ids: [winnerId] },
    });
    expect(await runner.integrate({ action: "check", job_ids: [winner.job_id] })).toMatchObject({ check: { ok: true } });
    const staged = await runner.integrate({ action: "stage", job_ids: [winner.job_id] });
    expect(staged.stage).toMatchObject({ ok: true });
    const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
    expect(applied.apply).toMatchObject({ applied: true, changed_files: ["answer.txt"] });
    expect(await readFile(join(repo, "answer.txt"), "utf8")).toBe(winner.subtask_id === "pick@1" ? "first\n" : "second\n");
  }, RUNNER_TEST_MS);

  it.each([
    ["a judge that decided again for the other candidate", "judges_disagree"],
    ["a label map that is gone", "label_unmapped"],
    ["a judge decision bound to another digest than the winner's", "judge_unresolved"],
  ] as const)("re-checks a staged winner at apply and refuses on %s", async (change, reason) => {
    const planId = "stale-stage";
    const { judges, labelA: winner } = await runTournament(planId, ["A", "B"]);
    const staged = await runner.integrate({ action: "stage", job_ids: [winner.job_id] });
    expect(staged.stage).toMatchObject({ ok: true });

    if (change === "a judge that decided again for the other candidate") {
      const again = await runner.run({ plan_id: planId, subtask_id: "pick.judge#2", prompt: judgeDecision("A") });
      expect(again).toMatchObject({ status: "completed", result: { contract: "valid", structured: { winner: "A" } } });
    } else if (change === "a label map that is gone") {
      await rm(join(root, "runs", "plans", ".judge-maps", `${judges[1].job_id}.json`));
    } else {
      // The judge is recorded as having seen another artifact: its decision is stale and cannot be tied to what is being applied.
      const persisted = (await runner.getPersistedPlan(planId))!;
      persisted.nodes["pick.judge"].state.reviewed_upstream![winner.subtask_id!].artifact_fingerprint = "0".repeat(64);
      await plansLedger().savePlan(persisted);
    }
    await restart();

    const refused = { ...TOURNAMENT_REFUSED, details: { plan_id: planId, job_id: winner.job_id, reason } };
    await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject(refused);
    await expect(runner.integrate({ action: "check", job_ids: [winner.job_id] })).rejects.toMatchObject(refused);
    await expect(stat(join(repo, "answer.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, RUNNER_TEST_MS);

  it("keeps a continuation of a tournament candidate that candidate's attempt, so continuing the loser never gets around the judge", async () => {
    const planId = "cont-loser";
    const { labelA: winner, labelB: loser } = await runTournament(planId, ["A"], { context_id: "task-7" });
    expect(await runner.integrate({ action: "check", job_ids: [winner.job_id] })).toMatchObject({ check: { ok: true } });

    const more = script(writeFileCode("answer.txt", "revised\n") + say("more"));
    // With and without naming the task the plan belongs to: the continuation is the losing node's next attempt, in its worktree.
    const continuations: JobRecord[] = [];
    for (const call of [{}, { context_id: "task-7" }]) {
      const continued = await runner.run({ continue_from_job_id: loser.job_id, prompt: more, ...call });
      expect(continued, JSON.stringify(call)).toMatchObject({
        status: "completed", plan_id: planId, subtask_id: loser.subtask_id, integration_gated: true, worktree: { path: loser.worktree!.path },
      });
      continuations.push(continued);
      for (const action of ["check", "stage"] as const) {
        await expect(runner.integrate({ action, job_ids: [continued.job_id] }), action).rejects.toMatchObject({
          ...TOURNAMENT_REFUSED, details: { plan_id: planId, job_id: continued.job_id, tournament_group: "pick" },
        });
      }
    }
    await expect(stat(join(repo, "answer.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    // Each refused stage is a decision of the plan and is journaled; a check only asks and leaves no event.
    const denied = await deniedEvents(planId);
    expect(denied.map((event) => event.job_id)).toEqual(continuations.map((job) => job.job_id));
    expect(denied[0]).toMatchObject({ error_code: "TOURNAMENT_NOT_WINNER", subtask_id: loser.subtask_id });
  }, RUNNER_TEST_MS);

  /** A review-gated plan and an ungated one of the same task, so a job of the first can be continued under the second. */
  function saveGatedAndUngatedPlans(gatedPlanId: string, ungatedPlanId: string): void {
    runner.savePlan({ ...reviewedPlan(gatedPlanId), context_id: "task-9" });
    runner.savePlan({
      plan_id: ungatedPlanId, cwd: repo, context_id: "task-9",
      items: [writeItem("free", { prompt: script(writeFileCode("free.txt", "free\n") + say("built")) })],
    });
  }
  const MORE_WORK = script(writeFileCode("feature.txt", "second\n") + say("more"));

  it("gates a same-worktree continuation under an ungated plan or node on the review of the job it continues", async () => {
    const planId = "origin-gated";
    saveGatedAndUngatedPlans(planId, "origin-free");
    const author = await runner.run({ plan_id: planId, subtask_id: "author" });
    const pending = { code: "DEPENDENCY_PENDING", retryable: true } as const;
    // The original writer is refused: its required review has not run.
    await expect(runner.integrate({ action: "check", job_ids: [author.job_id] })).rejects.toMatchObject(pending);

    const origin = { plan_id: planId, subtask_id: "author", job_id: author.job_id };
    // Continued in the author's worktree under another, ungated plan, and under an ungated node of the same plan.
    const elsewhere = await runner.run({ plan_id: "origin-free", subtask_id: "free", continue_from_job_id: author.job_id, prompt: MORE_WORK });
    expect(elsewhere).toMatchObject({
      status: "completed", plan_id: "origin-free", subtask_id: "free", integration_gated: false, continued_from: author.job_id,
      worktree: { path: author.worktree!.path }, origin_gate_targets: [origin],
    });
    const sibling = await runner.run({ plan_id: planId, subtask_id: "docs", continue_from_job_id: author.job_id, prompt: MORE_WORK });
    expect(sibling).toMatchObject({
      status: "completed", plan_id: planId, subtask_id: "docs", integration_gated: false,
      worktree: { path: author.worktree!.path }, origin_gate_targets: [origin],
    });
    // A continuation of its own node inherits nothing: that node's gates decide it.
    const sameNode = await runner.run({ continue_from_job_id: sibling.job_id, prompt: MORE_WORK });
    expect(sameNode).toMatchObject({ plan_id: planId, subtask_id: "docs", origin_gate_targets: [origin] });

    for (const continued of [elsewhere, sibling]) {
      const refused = {
        ...pending,
        details: { job_id: continued.job_id, inherited_gate: true, origin_job_id: author.job_id, origin_plan_id: planId, origin_subtask_id: "author" },
      };
      for (const action of ["check", "stage"] as const) {
        await expect(runner.integrate({ action, job_ids: [continued.job_id] }), `${continued.subtask_id} ${action}`).rejects.toMatchObject(refused);
      }
    }
    // The refused stage of the ungated plan is journaled there, against the candidate that was named.
    expect(await deniedEvents("origin-free")).toMatchObject([{ error_code: "DEPENDENCY_PENDING", job_id: elsewhere.job_id, subtask_id: "free" }]);

    // Negative control: once the review approved the job they continue, the inherited gate no longer blocks the continuation.
    await runner.run({ plan_id: planId, subtask_id: "review" });
    expect(await runner.integrate({ action: "check", job_ids: [elsewhere.job_id] })).toMatchObject({ check: { ok: true } });
    const staged = await runner.integrate({ action: "stage", job_ids: [elsewhere.job_id] });
    expect(staged.stage).toMatchObject({ ok: true });

    // The inherited gate is judged again at apply: the review node is gone from the plan the stage never named.
    const persisted = (await runner.getPersistedPlan(planId))!;
    delete persisted.nodes.review;
    persisted.node_order = persisted.node_order.filter((id) => id !== "review");
    persisted.waves = persisted.waves.map((wave) => wave.filter((id) => id !== "review")).filter((wave) => wave.length > 0);
    await plansLedger().savePlan(persisted);
    await restart();
    await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toMatchObject({
      ...GATE_BLOCKED, details: { job_id: elsewhere.job_id, inherited_gate: true, origin_job_id: author.job_id, missing_gate: "review", reason: "gate_node_missing" },
    });
    await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, RUNNER_TEST_MS);

  it("judges a source worktree's quarantine and peer lease from one settled snapshot, whether the peer's owner is live or dead", async () => {
    runner.savePlan(reviewedPlan("peer-lease"));
    const docs = await runner.run({ plan_id: "peer-lease", subtask_id: "docs" });
    const key = await realpath(docs.worktree!.path);
    const claim = { key, git: true, job_id: "job-peer" };
    const settledReads = vi.spyOn(quarantineStore, "readSettledCheckoutState");
    const separateReads = [
      vi.spyOn(quarantineStore, "listCheckoutQuarantines"), vi.spyOn(quarantineStore, "findConflictingLease"),
      vi.spyOn(quarantineStore, "listCheckoutLeases"),
    ];
    const storeFile = join(root, QUARANTINE_FILE_NAME);
    const check = () => runner.integrate({ action: "check", job_ids: [docs.job_id] });
    // Negative control: nothing holds the worktree.
    expect(await check()).toMatchObject({ check: { ok: true } });

    // A peer runner that is alive holds a lease on it: refused as leased, and not as a quarantine.
    await acquireCheckoutLease(root, claim);
    settledReads.mockClear();
    const leased = { code: "CHECKOUT_QUARANTINED", retryable: true, details: { writer_lease_held: true, live_writer_job_id: "job-peer" } };
    await expect(check()).rejects.toMatchObject(leased);
    await expect(runner.integrate({ action: "stage", job_ids: [docs.job_id] })).rejects.toMatchObject(leased);
    expect(settledReads).toHaveBeenCalledTimes(2);

    // The same peer dies: its lease is read as a quarantine in that same snapshot, never as neither.
    await releaseCheckoutLease(root, key, "job-peer");
    await acquireCheckoutLease(root, claim, { owner: { pid: process.pid, host_id: currentHostId(), thread_id: threadId, process_origin: 1 } });
    const quarantined = { code: "CHECKOUT_QUARANTINED", retryable: false, details: { quarantined_job_id: "job-peer", checkout_key: key } };
    await expect(check()).rejects.toMatchObject(quarantined);
    expect(JSON.parse(await readFile(storeFile, "utf8"))).toMatchObject({ entries: [{ job_id: "job-peer", key }], leases: [] });
    // It stays refused (and as a quarantine) for every action, until the operator clears it.
    await expect(runner.integrate({ action: "stage", job_ids: [docs.job_id] })).rejects.toMatchObject(quarantined);
    await expect(check()).rejects.toMatchObject(quarantined);
    // Each admission read the store once through the settled snapshot, and through nothing else.
    expect(settledReads).toHaveBeenCalledTimes(5);
    for (const read of separateReads) expect(read).not.toHaveBeenCalled();

    // A dead owner's lease the store never promoted before is refused by the integration itself.
    await rm(storeFile);
    await writeFile(storeFile, JSON.stringify({
      version: 1, entries: [], leases: [{
        ...claim, pid: process.pid, host_id: currentHostId(), thread_id: threadId, process_origin: 1, acquired_at: "2001-01-01T00:00:00.000Z",
      }],
    }));
    await expect(runner.integrate({ action: "stage", job_ids: [docs.job_id] })).rejects.toMatchObject(quarantined);
    expect(JSON.parse(await readFile(storeFile, "utf8"))).toMatchObject({ entries: [{ job_id: "job-peer" }], leases: [] });
  }, RUNNER_TEST_MS);

  it("fails closed when the provenance of a continuation cannot be read, and rebuilds it for a record saved without it", async () => {
    const planId = "origin-lost";
    saveGatedAndUngatedPlans(planId, "origin-lost-free");
    const author = await runner.run({ plan_id: planId, subtask_id: "author" });
    const continued = await runner.run({ plan_id: "origin-lost-free", subtask_id: "free", continue_from_job_id: author.job_id, prompt: MORE_WORK });
    expect(continued).toMatchObject({ status: "completed", worktree: { path: author.worktree!.path } });
    const recordedTargets = continued.origin_gate_targets;
    const check = () => runner.integrate({ action: "check", job_ids: [continued.job_id] });

    // A record saved before the origin was persisted: the chain it continues is walked, and the unmet review still refuses it.
    await rewriteJobRecords([continued.job_id], (record) => { delete record.origin_gate_targets; });
    await expect(check()).rejects.toMatchObject({
      code: "DEPENDENCY_PENDING", retryable: true, details: { job_id: continued.job_id, inherited_gate: true, origin_job_id: author.job_id },
    });

    // The job it continues can no longer be read: the gates of the work it carries cannot be checked, so nothing passes.
    await rm(join(root, "runs", author.job_id, "meta.json"));
    const unavailable = { ...GATE_BLOCKED, details: { job_id: continued.job_id, continued_job_id: author.job_id, reason: "origin_provenance_unavailable" } };
    await expect(check()).rejects.toMatchObject(unavailable);
    await expect(runner.integrate({ action: "stage", job_ids: [continued.job_id] })).rejects.toMatchObject(unavailable);
    // The same holds for the origin the record itself names, and for a record whose origin list is not what the server writes.
    await rewriteJobRecords([continued.job_id], (record) => { record.origin_gate_targets = recordedTargets; });
    await expect(check()).rejects.toMatchObject({ ...unavailable, details: { ...unavailable.details, origin_job_id: author.job_id, origin_plan_id: planId } });
    await rewriteJobRecords([continued.job_id], (record) => { record.origin_gate_targets = [{ plan_id: planId }]; });
    await expect(check()).rejects.toMatchObject(unavailable);
    await expect(stat(join(repo, "feature.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, RUNNER_TEST_MS);

  it("refuses a plan job that names no node instead of skipping its gates, and gates it through the job it continues", async () => {
    const planId = "nameless";
    runner.savePlan(reviewedPlan(planId));
    const author = await runner.run({ plan_id: planId, subtask_id: "author" });
    const continued = await runner.run({ continue_from_job_id: author.job_id, prompt: script(writeFileCode("feature.txt", "second\n") + say("more")) });
    expect(continued).toMatchObject({ status: "completed", plan_id: planId, subtask_id: "author" });
    runner.savePlan({ plan_id: "solo", cwd: repo, items: [writeItem("only", { prompt: script(writeFileCode("solo.txt", "solo\n") + say("built")) })] });
    const only = await runner.run({ plan_id: "solo", subtask_id: "only" });
    const withoutSubtask = (record: Record<string, unknown>) => { delete record.subtask_id; };

    // A record saved before continuations kept their node: it is the attempt of the job it continues, whose review never ran.
    await rewriteJobRecords([continued.job_id, only.job_id], withoutSubtask);
    await expect(runner.integrate({ action: "check", job_ids: [continued.job_id] })).rejects.toMatchObject({ code: "DEPENDENCY_PENDING", retryable: true });
    // Negative control: in a plan of one node there is nothing to tell apart, so the nameless job is that node's.
    expect(await runner.integrate({ action: "check", job_ids: [only.job_id] })).toMatchObject({ check: { ok: true } });

    // No job in the chain names a node any more: which review gates it cannot be told, and it is not waved through.
    await rewriteJobRecords([author.job_id], withoutSubtask);
    for (const job of [author, continued]) {
      const blocked = { ...GATE_BLOCKED, details: { plan_id: planId, job_id: job.job_id, reason: "subtask_unidentified" } };
      await expect(runner.integrate({ action: "check", job_ids: [job.job_id] })).rejects.toMatchObject(blocked);
      await expect(runner.integrate({ action: "stage", job_ids: [job.job_id] })).rejects.toMatchObject(blocked);
    }
    expect(await deniedEvents(planId)).toMatchObject([author, continued].map((job) => ({
      error_code: "INTEGRATION_GATE_BLOCKED", reason: "subtask_unidentified", job_id: job.job_id,
    })));
    expect(await deniedEvents("solo")).toEqual([]);
  }, RUNNER_TEST_MS);

  it("reads the plan ledger again when it gates: one that turned unreadable since the call loaded it refuses, never the earlier copy", async () => {
    const planId = "mid-call";
    runner.savePlan(reviewedPlan(planId));
    const docs = await runner.run({ plan_id: planId, subtask_id: "docs" });
    await runner.getPersistedPlan(planId);
    const ledgerText = await readFile(ledgerFile(planId), "utf8");
    const check = () => runner.integrate({ action: "check", plan_id: planId, job_ids: [docs.job_id] });

    // The call has loaded the plan and is claiming the candidates' lineages when the ledger on disk becomes unreadable.
    const claim = LineageLedger.prototype.acquireIntegrationClaim;
    const corrupted = vi.spyOn(LineageLedger.prototype, "acquireIntegrationClaim")
      .mockImplementationOnce(async function (this: LineageLedger, ...args: Parameters<typeof claim>) {
        await writeFile(ledgerFile(planId), "{ not json");
        return claim.apply(this, args);
      });
    await expect(check()).rejects.toMatchObject({
      ...GATE_BLOCKED, details: { plan_id: planId, job_id: docs.job_id, reason: "plan_ledger_unreadable" },
    });
    expect(corrupted).toHaveBeenCalledTimes(1);

    // Negative control: the same call passes once the ledger can be read again.
    await writeFile(ledgerFile(planId), ledgerText);
    expect(await check()).toMatchObject({ check: { ok: true } });
  }, RUNNER_TEST_MS);

  it("never takes an ungoverned plan as proof that no gate bound a candidate once its ledger is gone or unreadable", async () => {
    const planId = "aged-out";
    runner.savePlan(reviewedPlan(planId));
    const author = await runner.run({ plan_id: planId, subtask_id: "author" });
    const docs = await runner.run({ plan_id: planId, subtask_id: "docs" });
    await runner.run({ plan_id: planId, subtask_id: "review" });
    const { labelA: winner } = await runTournament("aged-duel", ["A"]);
    // None of the plans has a budget, so every job is ungoverned; whether a gate binds its result is recorded separately.
    expect(author).toMatchObject({ plan_governed: false, integration_gated: true });
    expect(docs).toMatchObject({ plan_governed: false, integration_gated: false });
    expect(winner).toMatchObject({ plan_governed: false, integration_gated: true });
    const checkOf = (job: JobRecord) => runner.integrate({ action: "check", job_ids: [job.job_id] });
    for (const job of [author, docs, winner]) expect(await checkOf(job)).toMatchObject({ check: { ok: true } });

    // The ledger turns unreadable under the running server: the plan it loaded earlier never stands in for the one on disk.
    await runner.getPersistedPlan(planId);
    const ledgerText = await readFile(ledgerFile(planId), "utf8");
    await writeFile(ledgerFile(planId), "{ not json");
    for (const job of [author, docs]) {
      await expect(checkOf(job)).rejects.toMatchObject({
        ...GATE_BLOCKED, details: { plan_id: planId, job_id: job.job_id, reason: "plan_ledger_unreadable" },
      });
    }
    await writeFile(ledgerFile(planId), ledgerText);
    expect(await checkOf(author)).toMatchObject({ check: { ok: true } });

    // Both ledgers age out and the server restarts: no request, stage or process names the plans any more.
    await rm(ledgerFile(planId));
    await rm(ledgerFile("aged-duel"));
    await restart();
    for (const [job, ownPlan] of [[author, planId], [winner, "aged-duel"]] as const) {
      for (const action of ["check", "stage"] as const) {
        await expect(runner.integrate({ action, job_ids: [job.job_id] }), `${ownPlan} ${action}`).rejects.toMatchObject({
          ...GATE_BLOCKED, details: { plan_id: ownPlan, job_id: job.job_id, reason: "plan_ledger_missing" },
        });
      }
    }
    // Negative control: the job recorded as bound by no gate is still integrable.
    expect(await checkOf(docs)).toMatchObject({ check: { ok: true } });
    // A record that does not say (saved by an older version) proves nothing and fails closed like the gated ones.
    await rewriteJobRecords([docs.job_id], (record) => { delete record.integration_gated; });
    await expect(checkOf(docs)).rejects.toMatchObject({ ...GATE_BLOCKED, details: { plan_id: planId, job_id: docs.job_id, reason: "plan_ledger_missing" } });
  }, RUNNER_TEST_MS);
});
