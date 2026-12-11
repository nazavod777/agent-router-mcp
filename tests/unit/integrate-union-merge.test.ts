import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isolatedGitEnvironment } from "../../src/runtime/guard.js";
import { checkIntegration, stageIntegration, type IntegrationCandidate } from "../../src/runtime/integrate.js";
import { captureWorktreeArtifact, createWorktree } from "../../src/runtime/worktree.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", ...args], {
    cwd, encoding: "utf8", env: isolatedGitEnvironment(), stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, windowsHide: true,
  }).trim();
}

const CHANGELOG_BASE = "# Changelog\n- feat: base\n";
const NOTES_BASE = "shared line\n";

/**
 * Pins how `checkIntegration` (a pairwise `git merge-tree` dry run) and `stageIntegration` (real cherry-picks in a stage
 * worktree) treat a file marked `merge=union` in `.gitattributes`, where two candidates append different lines at the same spot.
 * The two entry points must never disagree: a check that says "clean" has to be followed by a stage that merges.
 */
describe("integration of candidates over a merge=union file", () => {
  let root: string;
  let repo: string;
  let gitCommonDir: string;
  let worktreesDir: string;
  let locksDir: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-union-merge-")));
    repo = join(root, "repo");
    gitCommonDir = join(repo, ".git");
    worktreesDir = join(root, "worktrees");
    locksDir = join(root, "locks");
    await mkdir(repo);
    git(repo, "init", "-q", "--template=");
    await Promise.all([
      writeFile(join(repo, ".gitattributes"), "CHANGELOG.md merge=union\n"),
      writeFile(join(repo, "CHANGELOG.md"), CHANGELOG_BASE),
      writeFile(join(repo, "notes.txt"), NOTES_BASE),
    ]);
    git(repo, "add", ".");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Initial");
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  function targetOptions() {
    return { targetCwd: repo, gitTopLevel: repo, gitCommonDir, worktreesDir, locksDir };
  }

  async function candidate(jobId: string, files: Record<string, string>): Promise<IntegrationCandidate> {
    const { worktree } = await createWorktree({ ...targetOptions(), realCwd: repo, jobId, mode: "write" });
    await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(worktree.path, name), content)));
    const { result_commit, artifact_digest, changed_files, diff_stat, has_binary_files } =
      await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
    expect(result_commit).toBeTruthy();
    return {
      job_id: jobId,
      worktree: { ...worktree, result_commit, artifact_digest, changed_files, diff_stat, has_binary_files, artifact_status: "complete" },
    };
  }

  it("check and stage agree that two appends to a merge=union file are clean, and the stage keeps both entries", async () => {
    const alpha = await candidate("alpha-job", { "CHANGELOG.md": `${CHANGELOG_BASE}- feat: alpha\n` });
    const beta = await candidate("beta-job", { "CHANGELOG.md": `${CHANGELOG_BASE}- feat: beta\n` });
    const head = git(repo, "rev-parse", "HEAD");

    const check = await checkIntegration({ ...targetOptions(), candidates: [alpha, beta] });
    const staged = await stageIntegration({ ...targetOptions(), integrationId: "union-stage", candidates: [alpha, beta] });

    // Both entry points honor `merge=union`: neither reports a conflict between the two appends.
    expect(check.conflicts).toEqual([]);
    expect(check.candidates.map((entry) => [entry.job_id, entry.ready, entry.conflicts_with_target])).toEqual([
      ["alpha-job", true, false], ["beta-job", true, false],
    ]);
    expect(check.ok).toBe(true);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.applied_job_ids).toEqual(["alpha-job", "beta-job"]);
    expect(staged.changed_files).toEqual(["CHANGELOG.md"]);

    // Union merge keeps the lines of both sides, so the staged file holds the base entry and both new entries once each.
    const merged = await readFile(join(staged.path, "CHANGELOG.md"), "utf8");
    expect(merged.startsWith(CHANGELOG_BASE)).toBe(true);
    expect(merged.split("\n").filter(Boolean).sort()).toEqual(
      ["# Changelog", "- feat: alpha", "- feat: base", "- feat: beta"].sort(),
    );
    expect(merged).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain=v1")).toBe("");
  });

  it("check and stage both report a conflict for a file without merge=union", async () => {
    const alpha = await candidate("alpha-job", { "notes.txt": "alpha replacement\n" });
    const beta = await candidate("beta-job", { "notes.txt": "beta replacement\n" });

    const check = await checkIntegration({ ...targetOptions(), candidates: [alpha, beta] });
    const staged = await stageIntegration({ ...targetOptions(), integrationId: "plain-stage", candidates: [alpha, beta] });

    expect(check.ok).toBe(false);
    expect(check.conflicts).toEqual([{ a: "alpha-job", b: "beta-job", paths: ["notes.txt"] }]);
    expect(staged).toMatchObject({
      ok: false, error_code: "INTEGRATION_CONFLICT", conflicting_job_id: "beta-job", applied_job_ids: ["alpha-job"],
      conflicting_paths: ["notes.txt"],
    });
  });

  it("keeps the union file clean while still conflicting on a plain file changed by the same pair of candidates", async () => {
    const alpha = await candidate("alpha-job", { "CHANGELOG.md": `${CHANGELOG_BASE}- feat: alpha\n`, "notes.txt": "alpha replacement\n" });
    const beta = await candidate("beta-job", { "CHANGELOG.md": `${CHANGELOG_BASE}- feat: beta\n`, "notes.txt": "beta replacement\n" });

    const check = await checkIntegration({ ...targetOptions(), candidates: [alpha, beta] });
    const staged = await stageIntegration({ ...targetOptions(), integrationId: "mixed-stage", candidates: [alpha, beta] });

    expect(check.ok).toBe(false);
    expect(check.conflicts).toEqual([{ a: "alpha-job", b: "beta-job", paths: ["notes.txt"] }]);
    expect(staged).toMatchObject({ ok: false, error_code: "INTEGRATION_CONFLICT", conflicting_paths: ["notes.txt"] });
  });
});
