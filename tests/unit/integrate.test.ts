import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isolatedGitEnvironment } from "../../src/runtime/guard.js";
import {
  applyIntegration, buildBlindJudgeBundle, checkIntegration, discardCandidates, stageIntegration,
  type IntegrationCandidate,
} from "../../src/runtime/integrate.js";
import { captureWorktreeArtifact, createWorktree, listWorktreeManifests } from "../../src/runtime/worktree.js";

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
});
