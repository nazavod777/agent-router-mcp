import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolatedGitEnvironment, validateCwd } from "../../src/runtime/guard.js";
import { GIT_OPTIONS as INTEGRATION_GIT_OPTIONS } from "../../src/runtime/integrate.js";
import {
  captureWorktreeArtifact, createWorktree, GIT_OPTIONS, inspectWorktree, listWorktreeManifests, readWorktreeManifest, removeStaleRepoLock,
  removeWorktree, withRepoLock,
} from "../../src/runtime/worktree.js";
import type { RunMode, WorktreeInfo } from "../../src/types.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("runtime worktrees", () => {
  let root: string;
  let repo: string;
  let worktreesDir: string;
  let locksDir: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-worktree-")));
    repo = join(root, "source");
    worktreesDir = join(root, "worktrees");
    locksDir = join(root, "locks");
    await mkdir(join(repo, "nested"), { recursive: true });
    git(repo, "init", "-q");
    await Promise.all([
      writeFile(join(repo, ".gitignore"), "*.ignored\n"),
      writeFile(join(repo, "nested", "tracked ✨.txt"), "base content\n"),
    ]);
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function create(jobId: string, mode: RunMode, cwd = repo, baseRef?: string) {
    return createWorktree({ ...await validateCwd(cwd, []), jobId, mode, baseRef, worktreesDir, locksDir });
  }

  function removal(force?: boolean) {
    return { gitCommonDir: join(repo, ".git"), worktreesDir, locksDir, force };
  }

  it("creates detached and writable checkouts concurrently with an external manifest", async () => {
    const [detached, writable] = await Promise.all([create("reader", "readonly"), create("writer", "write")]);
    expect(git(detached.worktree.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(git(writable.worktree.path, "branch", "--show-current")).toBe("orch/writer");
    expect(writable.worktree.base_commit).toBe(git(repo, "rev-parse", "HEAD"));
    expect(git(writable.worktree.path, "status", "--porcelain", "--ignored")).toBe("");
    const metadata = join(dirname(writable.worktree.path), ".metadata", "writer", ".orch-worktree.json");
    expect(JSON.parse(await readFile(metadata, "utf8"))).toMatchObject({ path: writable.worktree.path, jobId: "writer" });
    await expect(Promise.all([
      removeWorktree(detached.worktree, removal()), removeWorktree(writable.worktree, removal()),
    ])).resolves.toEqual([{ removed: true }, { removed: true }]);
    expect(git(repo, "branch", "--list", "orch/*")).toBe("");
    expect(await readdir(locksDir)).toEqual([]);
    await expect(stat(metadata)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves nested cwd and warns that dirty and untracked source files are excluded", async () => {
    const nested = join(repo, "nested");
    await Promise.all([
      writeFile(join(nested, "tracked ✨.txt"), "dirty"),
      writeFile(join(nested, "untracked.md"), "source only"),
    ]);
    const { worktree, effectiveCwd, warnings } = await create("nested", "readonly", nested);
    expect(effectiveCwd).toBe(join(worktree.path, "nested"));
    expect(warnings.join(" ")).toMatch(/not copied/);
    expect(await readFile(join(effectiveCwd, "tracked ✨.txt"), "utf8")).toBe("base content\n");
    await expect(stat(join(effectiveCwd, "untracked.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects non-Git, unborn and invalid refs without creating a checkout", async () => {
    await expect(create("nongit", "readonly", root)).rejects.toMatchObject({ code: "WORKTREE_ERROR" });
    const unborn = join(root, "unborn");
    await mkdir(unborn);
    git(unborn, "init", "-q");
    await expect(create("unborn", "readonly", unborn)).rejects.toMatchObject({ code: "WORKTREE_ERROR" });
    await expect(create("invalid", "write", repo, "--help")).rejects.toMatchObject({ code: "WORKTREE_ERROR" });
    await expect(stat(worktreesDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls back checkout and branch when the requested cwd is missing from the base ref", async () => {
    const nested = join(repo, "newly-created");
    await mkdir(nested);
    await writeFile(join(nested, "untracked.txt"), "outside base");
    await expect(create("rollback", "write", nested)).rejects.toMatchObject({ code: "WORKTREE_ERROR" });
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("rollback");
    expect(git(repo, "branch", "--list", "orch/*")).toBe("");
  });

  it("records tracked, renamed and untracked paths, refusing dirty cleanup", async () => {
    const { worktree } = await create("changed", "write");
    const cwd = worktree.path;
    git(cwd, "mv", "nested/tracked ✨.txt", "nested/renamed ✨.txt");
    await Promise.all([
      writeFile(join(cwd, "nested", "renamed ✨.txt"), "changed line\n"),
      writeFile(join(cwd, "untracked.txt"), "only in worktree"),
    ]);
    const inspection = await inspectWorktree(worktree);
    expect(inspection).toMatchObject({ dirty: true, has_ignored_files: false, head_moved: false });
    expect(inspection.changed_files).toEqual(expect.arrayContaining([
      "nested/tracked ✨.txt", "nested/renamed ✨.txt", "untracked.txt",
    ]));
    expect(inspection.diff_stat).toContain("file");
    expect(inspection.diff).toContain("+changed line");
    expect(inspection.diff).toContain('Untracked files: "untracked.txt"');
    await expect(removeWorktree(worktree, removal())).resolves.toMatchObject({
      removed: false, reason: expect.stringMatching(/tracked or untracked/),
    });
    await expect(removeWorktree(worktree, removal(true))).resolves.toEqual({ removed: true });
  });

  it("protects ignored files and a moved HEAD unless forced", async () => {
    const { worktree } = await create("protected", "write");
    const ignored = join(worktree.path, "private.ignored");
    await writeFile(ignored, "preserve me");
    await expect(inspectWorktree(worktree)).resolves.toMatchObject({ dirty: false, has_ignored_files: true, head_moved: false });
    await expect(removeWorktree(worktree, removal())).resolves.toMatchObject({
      removed: false, reason: expect.stringMatching(/ignored files/),
    });
    expect(await readFile(ignored, "utf8")).toBe("preserve me");
    await rm(ignored);
    git(worktree.path, "commit", "--allow-empty", "-qm", "Result commit");
    await expect(inspectWorktree(worktree)).resolves.toMatchObject({ dirty: false, head_moved: true });
    await expect(removeWorktree(worktree, removal())).resolves.toMatchObject({
      removed: false, reason: expect.stringMatching(/HEAD moved/),
    });
    await expect(removeWorktree(worktree, removal(true))).resolves.toEqual({ removed: true });
    expect(git(repo, "branch", "--list", "orch/*")).toBe("");
  });

  it("refuses even forced cleanup without a matching ownership manifest", async () => {
    const { worktree } = await create("owned", "readonly");
    await expect(removeWorktree({ ...worktree, base_commit: "0".repeat(40) }, removal(true)))
      .resolves.toMatchObject({ removed: false, reason: expect.stringMatching(/ownership/i) });
    expect((await stat(worktree.path)).isDirectory()).toBe(true);
  });

  it("removes a clean write worktree branched from an unmerged feature branch without force", async () => {
    git(repo, "checkout", "-qb", "feature-unmerged");
    await writeFile(join(repo, "feat.txt"), "feature\n");
    git(repo, "add", "feat.txt");
    git(repo, "commit", "-qm", "Feature commit");
    git(repo, "checkout", "-q", "-");

    const { worktree } = await create("unmerged-base", "write", repo, "feature-unmerged");
    await expect(removeWorktree(worktree, removal(false))).resolves.toEqual({ removed: true });
    expect(git(repo, "branch", "--list", "orch/unmerged-base")).toBe("");
  });

  describe("repository lock takeover", () => {
    const STALE_AGE_MS = 11 * 60_000;

    async function lockPath(): Promise<string> {
      const commonDir = await realpath(join(repo, ".git"));
      return join(locksDir, `${createHash("sha256").update(commonDir).digest("hex").slice(0, 24)}.lock`);
    }

    async function writeLock(path: string, pid: number, ageMs: number): Promise<void> {
      await mkdir(locksDir, { recursive: true });
      await writeFile(path, JSON.stringify({ pid, created_at: Date.now() - ageMs }));
      const when = new Date(Date.now() - ageMs);
      await utimes(path, when, when);
    }

    /** A PID that is certainly not running: a child that already exited. */
    function deadPid(): number {
      const result = spawnSync(process.execPath, ["-e", ""]);
      return result.pid;
    }

    it("takes over a lock whose owner process is gone, whatever its age", async () => {
      await writeLock(await lockPath(), deadPid(), 1_000);
      const { worktree } = await create("after-dead-owner", "readonly");
      expect((await stat(worktree.path)).isDirectory()).toBe(true);
      expect(await readdir(locksDir)).toEqual([]);
    }, 10_000);

    it("never removes the lock of a live owner, even one older than ten minutes", async () => {
      const path = await lockPath();
      await writeLock(path, process.pid, STALE_AGE_MS);
      const before = await readFile(path, "utf8");
      await expect(removeStaleRepoLock(path)).resolves.toBe(false);
      expect(await readFile(path, "utf8")).toBe(before);
      expect(await readdir(locksDir)).toEqual([basename(path)]);
    });

    it("takes over a lock without a readable owner once it is older than a minute", async () => {
      const path = await lockPath();
      await mkdir(locksDir, { recursive: true });
      await writeFile(path, "");
      const when = new Date(Date.now() - STALE_AGE_MS);
      await utimes(path, when, when);
      const { worktree } = await create("after-ownerless-lock", "readonly");
      expect((await stat(worktree.path)).isDirectory()).toBe(true);
    }, 10_000);

    it("removes a stale lock through a tombstone and leaves nothing behind", async () => {
      const path = await lockPath();
      await writeLock(path, deadPid(), STALE_AGE_MS);
      await expect(removeStaleRepoLock(path)).resolves.toBe(true);
      expect(await readdir(locksDir)).toEqual([]);
      // Already gone counts as removed, so the caller simply retries acquiring the lock.
      await expect(removeStaleRepoLock(path)).resolves.toBe(true);
    });

    it("does not delete a lock another process took over while this one held an older token", async () => {
      const path = await lockPath();
      const gate = Promise.withResolvers<void>();
      const holding = withRepoLock(await realpath(join(repo, ".git")), locksDir, () => gate.promise);
      await vi.waitFor(async () => { expect(await readdir(locksDir)).toEqual([basename(path)]); });
      // Someone replaces the lock file (as a stale-lock breaker would after wrongly judging us dead).
      await rm(path);
      await writeLock(path, process.pid, 1_000);
      const foreign = await readFile(path, "utf8");
      gate.resolve();
      await holding;
      expect(await readFile(path, "utf8")).toBe(foreign);
    });

    it("puts back a live lock that replaced the stale one before it was moved", async () => {
      const path = await lockPath();
      await writeLock(path, process.pid, 1_000);
      const before = await readFile(path, "utf8");
      await expect(removeStaleRepoLock(path)).resolves.toBe(false);
      expect(await readFile(path, "utf8")).toBe(before);
      expect(await readdir(locksDir)).toEqual([basename(path)]);
    });
  });

  it("redacts a secret before the diff is clipped, even when the clip lands inside it", async () => {
    const secret = "synthetic-diff-secret-0123456789";
    const { worktree } = await create("secret-diff", "write");
    await writeFile(join(worktree.path, "nested", "tracked ✨.txt"), `base content\nkey = ${secret}\n`);
    const full = (await inspectWorktree(worktree, undefined, [secret])).diff;
    expect(full).not.toContain(secret);
    expect(full).toContain("key = [REDACTED]");
    // The unredacted diff places the secret here; cut a few bytes into it (the notice reserves 19 bytes).
    const unredacted = (await inspectWorktree(worktree)).diff;
    const cut = Buffer.byteLength(unredacted.slice(0, unredacted.indexOf(secret))) + 6 + Buffer.byteLength("\n[Diff truncated.]\n");
    const clipped = (await inspectWorktree(worktree, cut, [secret])).diff;
    expect(clipped).toContain("key = ");
    expect(clipped).not.toContain("synthe");
  });

  it("removes a worktree whose registered path differs only in its spelling", async () => {
    const { worktree } = await create("spelled", "readonly");
    const gitdir = join(repo, ".git", "worktrees", "spelled", "gitdir");
    // Git then lists the checkout as `<path>/`, as it lists `C:/dir` on Windows where the target is `C:\dir`.
    await writeFile(gitdir, `${worktree.path}//.git\n`);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${worktree.path}/`);
    await expect(removeWorktree(worktree, removal())).resolves.toEqual({ removed: true });
    await expect(stat(worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
  });
  describe("artifact capture", () => {
    const TEST_TIMEOUT_MS = 30_000;
    const ZERO_COMMIT = "0".repeat(40);

    function capture(worktree: WorktreeInfo, extra: { extraSecrets?: string[]; maxDiffBytes?: number } = {}) {
      return captureWorktreeArtifact(worktree, { gitCommonDir: join(repo, ".git"), jobId: basename(worktree.path), locksDir, ...extra });
    }

    function capturedRemoval() {
      return { ...removal(), allowCapturedCommit: true };
    }

    function commitCount(cwd: string, base: string): number {
      return Number(git(cwd, "rev-list", "--count", `${base}..HEAD`));
    }

    function metadataDir(worktree: WorktreeInfo): string {
      return join(dirname(worktree.path), ".metadata", basename(worktree.path));
    }

    it("captures untracked, modified and deleted files in one isolated commit with full contents in the diff", async () => {
      const { worktree } = await create("cap-basic", "write");
      const cwd = worktree.path;
      await mkdir(join(cwd, "new", "dir"), { recursive: true });
      await Promise.all([
        writeFile(join(cwd, "new", "dir", "fresh ✨.txt"), "brand new line\n"),
        writeFile(join(cwd, "nested", "tracked ✨.txt"), "base content\nchanged line\n"),
        rm(join(cwd, ".gitignore")),
      ]);

      const result = await capture(worktree);

      expect(result).toMatchObject({
        dirty: true, head_moved: true, has_ignored_files: false, has_binary_files: false, untracked_files: ["new/dir/fresh ✨.txt"],
      });
      expect(result.result_commit).toBe(git(cwd, "rev-parse", "HEAD"));
      expect(result.result_commit).not.toBe(worktree.base_commit);
      expect(result.artifact_digest).toBe(git(cwd, "rev-parse", "HEAD^{tree}"));
      expect(result.changed_files.sort()).toEqual([".gitignore", "nested/tracked ✨.txt", "new/dir/fresh ✨.txt"]);
      expect(result.diff_stat).toContain("3 files changed");
      expect(result.diff).toContain("+brand new line");
      expect(result.diff).toContain("+changed line");
      expect(result.diff).toContain("-*.ignored");
      expect(git(cwd, "log", "-1", "--format=%an|%ae|%cn|%ce|%s")).toBe(
        "agent-router-mcp|agent-router-mcp@local|agent-router-mcp|agent-router-mcp@local|orch: capture artifact for cap-basic",
      );
      expect(commitCount(cwd, worktree.base_commit)).toBe(1);
      expect(git(cwd, "status", "--porcelain")).toBe("");
      expect(git(repo, "rev-parse", "refs/heads/orch/cap-basic")).toBe(result.result_commit);

      // The manifest records the result, atomically: no temporary file is left behind.
      await expect(readWorktreeManifest(cwd, "cap-basic")).resolves.toMatchObject({
        jobId: "cap-basic", baseCommit: worktree.base_commit, resultCommit: result.result_commit, artifactDigest: result.artifact_digest,
      });
      expect(await readdir(metadataDir(worktree))).toEqual([".orch-worktree.json"]);

      // Capturing again changes nothing and creates no further commit.
      await expect(capture(worktree)).resolves.toMatchObject({ result_commit: result.result_commit, artifact_digest: result.artifact_digest });
      expect(commitCount(cwd, worktree.base_commit)).toBe(1);
    }, TEST_TIMEOUT_MS);

    it("lists both the removed and the added path of a rename", async () => {
      const { worktree } = await create("cap-rename", "write");
      await rename(join(worktree.path, "nested", "tracked ✨.txt"), join(worktree.path, "nested", "moved ✨.txt"));

      const result = await capture(worktree);

      expect(result.changed_files.sort()).toEqual(["nested/moved ✨.txt", "nested/tracked ✨.txt"]);
      const tree = git(worktree.path, "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", result.result_commit ?? "");
      expect(tree).toContain("nested/moved ✨.txt");
      expect(tree).not.toContain("tracked ✨.txt");
    }, TEST_TIMEOUT_MS);

    it("flags binary files and keeps them in the commit", async () => {
      const { worktree } = await create("cap-binary", "write");
      await writeFile(join(worktree.path, "blob.bin"), Buffer.from([0, 1, 2, 255, 0, 128]));
      await writeFile(join(worktree.path, "notes.txt"), "plain text\n");

      const result = await capture(worktree);

      expect(result.has_binary_files).toBe(true);
      expect(result.changed_files.sort()).toEqual(["blob.bin", "notes.txt"]);
      expect(result.untracked_files?.sort()).toEqual(["blob.bin", "notes.txt"]);
      const stored = execFileSync("git", ["show", `${result.result_commit}:blob.bin`], { cwd: worktree.path });
      expect([...stored]).toEqual([0, 1, 2, 255, 0, 128]);
    }, TEST_TIMEOUT_MS);

    it.skipIf(process.platform === "win32")("keeps the executable bit of new and existing files", async () => {
      const { worktree } = await create("cap-mode", "write");
      await writeFile(join(worktree.path, "run.sh"), "#!/bin/sh\necho hi\n");
      await chmod(join(worktree.path, "run.sh"), 0o755);
      await chmod(join(worktree.path, "nested", "tracked ✨.txt"), 0o755);

      const result = await capture(worktree);

      expect(git(worktree.path, "ls-tree", result.result_commit ?? "", "run.sh")).toMatch(/^100755 blob /);
      expect(git(worktree.path, "-c", "core.quotepath=false", "ls-tree", "-r", result.result_commit ?? "")).toMatch(/^100755 blob \w+\tnested\/tracked ✨\.txt$/m);
    }, TEST_TIMEOUT_MS);

    it("keeps commits the worker made on its branch and adds a second commit for later edits", async () => {
      const { worktree } = await create("cap-mixed", "write");
      const cwd = worktree.path;
      await writeFile(join(cwd, "pre.txt"), "committed by the worker\n");
      git(cwd, "add", "pre.txt");
      git(cwd, "commit", "-qm", "Worker commit");
      const workerCommit = git(cwd, "rev-parse", "HEAD");
      await writeFile(join(cwd, "late.txt"), "left uncommitted\n");
      await writeFile(join(cwd, "nested", "tracked ✨.txt"), "edited after the commit\n");

      const result = await capture(worktree);

      expect(result.result_commit).not.toBe(workerCommit);
      expect(git(cwd, "rev-parse", "HEAD~1")).toBe(workerCommit);
      expect(commitCount(cwd, worktree.base_commit)).toBe(2);
      expect(result.changed_files.sort()).toEqual(["late.txt", "nested/tracked ✨.txt", "pre.txt"]);
      expect(result.untracked_files).toEqual(["late.txt"]);
      expect(result.diff).toContain("+committed by the worker");
      expect(result.diff).toContain("+left uncommitted");
    }, TEST_TIMEOUT_MS);

    it("reports a worker commit on a clean tree without adding a commit", async () => {
      const { worktree } = await create("cap-precommitted", "write");
      await writeFile(join(worktree.path, "only.txt"), "committed\n");
      git(worktree.path, "add", "only.txt");
      git(worktree.path, "commit", "-qm", "Worker commit");
      const workerCommit = git(worktree.path, "rev-parse", "HEAD");

      const result = await capture(worktree);

      expect(result).toMatchObject({ dirty: true, head_moved: true, result_commit: workerCommit, changed_files: ["only.txt"] });
      expect(commitCount(worktree.path, worktree.base_commit)).toBe(1);
    }, TEST_TIMEOUT_MS);

    it("creates no empty commit for a clean worktree and leaves the manifest untouched", async () => {
      const { worktree } = await create("cap-clean", "write");
      await writeFile(join(worktree.path, "kept.ignored"), "ignored files are never captured");

      const result = await capture(worktree);

      expect(result).toEqual({
        dirty: false, diff_stat: "", changed_files: [], diff: "", has_ignored_files: true, head_moved: false,
        has_binary_files: false, untracked_files: [],
      });
      expect(git(worktree.path, "rev-parse", "HEAD")).toBe(worktree.base_commit);
      const manifest = await readWorktreeManifest(worktree.path, "cap-clean");
      expect(manifest).toBeDefined();
      expect(manifest?.resultCommit).toBeUndefined();
      expect(manifest?.artifactDigest).toBeUndefined();
    }, TEST_TIMEOUT_MS);

    it("does not commit ignored files together with other changes", async () => {
      const { worktree } = await create("cap-ignored", "write");
      await writeFile(join(worktree.path, "secret.ignored"), "stay out");
      await writeFile(join(worktree.path, "shipped.txt"), "go in\n");

      const result = await capture(worktree);

      expect(result).toMatchObject({ has_ignored_files: true, changed_files: ["shipped.txt"] });
      expect(git(worktree.path, "ls-tree", "-r", "--name-only", result.result_commit ?? "")).not.toContain("secret.ignored");
    }, TEST_TIMEOUT_MS);

    it("redacts secrets and clips the diff to the size limit", async () => {
      const secret = "synthetic-capture-secret-0123456789";
      const { worktree } = await create("cap-redact", "write");
      await writeFile(join(worktree.path, "config.txt"), `token = ${secret}\n${"filler line\n".repeat(200)}`);

      const full = await capture(worktree, { extraSecrets: [secret] });
      expect(full.diff).not.toContain(secret);
      expect(full.diff).toContain("token = [REDACTED]");

      const clipped = await capture(worktree, { extraSecrets: [secret], maxDiffBytes: 300 });
      expect(Buffer.byteLength(clipped.diff)).toBeLessThanOrEqual(300);
      expect(clipped.diff).toContain("[Diff truncated.]");
      expect(clipped.result_commit).toBe(full.result_commit);
    }, TEST_TIMEOUT_MS);

    it("refuses a worktree whose identity does not match and commits nothing", async () => {
      const { worktree } = await create("cap-identity", "write");
      await writeFile(join(worktree.path, "work.txt"), "unsaved\n");

      await expect(capture({ ...worktree, base_commit: ZERO_COMMIT })).rejects.toThrow(/identity check failed/);
      await expect(capture({ ...worktree, path: join(dirname(worktree.path), "missing"), branch: "HEAD" }))
        .rejects.toThrow(/identity check failed/);
      expect(git(worktree.path, "rev-parse", "HEAD")).toBe(worktree.base_commit);
      expect(git(worktree.path, "status", "--porcelain")).toBe("?? work.txt");
    }, TEST_TIMEOUT_MS);

    it("refuses to commit when HEAD left the job branch", async () => {
      const { worktree } = await create("cap-branch", "write");
      git(worktree.path, "checkout", "-qb", "somewhere-else");
      await writeFile(join(worktree.path, "work.txt"), "unsaved\n");

      await expect(capture(worktree)).rejects.toThrow(/not on the branch/);
      await expect(capture({ ...worktree, branch: "orch/other" })).rejects.toThrow(/does not belong/);
      expect(git(repo, "rev-parse", "refs/heads/somewhere-else")).toBe(worktree.base_commit);
    }, TEST_TIMEOUT_MS);

    it("removes a captured worktree only when the captured commit is allowed, deleting its branch", async () => {
      const { worktree } = await create("cap-remove", "write");
      await writeFile(join(worktree.path, "result.txt"), "result\n");
      await capture(worktree);

      await expect(removeWorktree(worktree, removal())).resolves.toMatchObject({
        removed: false, reason: expect.stringMatching(/HEAD moved/),
      });
      expect(git(repo, "branch", "--list", "orch/cap-remove")).toContain("orch/cap-remove");

      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toEqual({ removed: true });
      expect(git(repo, "branch", "--list", "orch/*")).toBe("");
      await expect(stat(worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(metadataDir(worktree))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(locksDir)).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it("refuses a captured removal when a continuation captured a newer commit than the integrated one", async () => {
      const { worktree } = await create("cap-continued", "write");
      await writeFile(join(worktree.path, "result.txt"), "first result\n");
      const integrated = await capture(worktree);
      // A continuation job reuses the checkout and captures its own, not yet integrated, work on top.
      await writeFile(join(worktree.path, "follow-up.txt"), "newer work\n");
      const newer = await capture(worktree);
      expect(newer.result_commit).not.toBe(integrated.result_commit);

      await expect(removeWorktree(worktree, { ...capturedRemoval(), integratedCommit: integrated.result_commit }))
        .resolves.toMatchObject({ removed: false, reason: expect.stringMatching(/newer captured result/) });
      expect(await readFile(join(worktree.path, "follow-up.txt"), "utf8")).toBe("newer work\n");
      expect(git(repo, "rev-parse", "refs/heads/orch/cap-continued")).toBe(newer.result_commit);

      await expect(removeWorktree(worktree, { ...capturedRemoval(), integratedCommit: newer.result_commit })).resolves.toEqual({ removed: true });
    }, TEST_TIMEOUT_MS);

    it("accepts the captured-commit option for an untouched worktree too", async () => {
      const { worktree } = await create("cap-untouched", "write");
      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toEqual({ removed: true });
      expect(git(repo, "branch", "--list", "orch/*")).toBe("");
    }, TEST_TIMEOUT_MS);

    it("still refuses a commit made after the capture, and keeps the worktree and branch", async () => {
      const { worktree } = await create("cap-extra", "write");
      await writeFile(join(worktree.path, "result.txt"), "result\n");
      const { result_commit } = await capture(worktree);
      git(worktree.path, "commit", "--allow-empty", "-qm", "Sneaky extra commit");

      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toMatchObject({
        removed: false, reason: expect.stringMatching(/HEAD moved beyond the captured/),
      });
      expect((await stat(worktree.path)).isDirectory()).toBe(true);
      expect(git(repo, "rev-parse", "refs/heads/orch/cap-extra")).not.toBe(result_commit);
      await expect(removeWorktree(worktree, { ...capturedRemoval(), force: true })).resolves.toEqual({ removed: true });
    }, TEST_TIMEOUT_MS);

    it("still refuses uncommitted and ignored files after the capture", async () => {
      const { worktree } = await create("cap-dirty", "write");
      await writeFile(join(worktree.path, "result.txt"), "result\n");
      await capture(worktree);

      await writeFile(join(worktree.path, "after.txt"), "written after capture\n");
      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toMatchObject({
        removed: false, reason: expect.stringMatching(/tracked or untracked/),
      });
      await rm(join(worktree.path, "after.txt"));

      await writeFile(join(worktree.path, "keep.ignored"), "preserve me");
      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toMatchObject({
        removed: false, reason: expect.stringMatching(/ignored files/),
      });
      expect(await readFile(join(worktree.path, "keep.ignored"), "utf8")).toBe("preserve me");

      await rm(join(worktree.path, "keep.ignored"));
      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toEqual({ removed: true });
    }, TEST_TIMEOUT_MS);

    it("does not run automatic maintenance or garbage collection when capture commits", async () => {
      const packDir = join(repo, ".git", "objects", "pack");
      const packCount = async () => (await readdir(packDir)).filter((name) => name.endsWith(".pack")).length;
      // Two packs and a pack limit of one make any automatic `gc --auto` after a commit repack them into one, in the foreground.
      git(repo, "repack", "-q", "-d");
      await writeFile(join(repo, "second.txt"), "second pack\n");
      git(repo, "add", "second.txt");
      git(repo, "commit", "-qm", "Second");
      git(repo, "repack", "-q", "-d");
      git(repo, "config", "gc.autoPackLimit", "1");
      git(repo, "config", "gc.autoDetach", "false");
      expect(await packCount()).toBe(2);
      const { worktree } = await create("cap-no-gc", "write");
      await writeFile(join(worktree.path, "result.txt"), "result\n");

      const result = await capture(worktree);

      expect(result.result_commit).toBe(git(worktree.path, "rev-parse", "HEAD"));
      expect(await packCount()).toBe(2);
    }, TEST_TIMEOUT_MS);

    it.each([
      ["assume-unchanged", "--assume-unchanged"],
      ["skip-worktree", "--skip-worktree"],
    ])("captures an edit the worker hid with the %s flag", async (_name, flag) => {
      const { worktree } = await create(`cap-hidden${flag}`, "write");
      const tracked = "nested/tracked ✨.txt";
      await writeFile(join(worktree.path, tracked), "hidden edit\n");
      git(worktree.path, "update-index", flag, "--", tracked);
      expect(git(worktree.path, "status", "--porcelain")).toBe("");

      const result = await capture(worktree);

      expect(result).toMatchObject({ dirty: true, head_moved: true, changed_files: [tracked] });
      expect(result.diff).toContain("+hidden edit");
      expect(execFileSync("git", ["show", `${result.result_commit}:${tracked}`], { cwd: worktree.path, encoding: "utf8" })).toBe("hidden edit\n");
      expect(git(worktree.path, "-c", "core.quotepath=false", "ls-files", "-v", "--", tracked)).toBe(`H ${tracked}`);
      expect(git(worktree.path, "status", "--porcelain")).toBe("");
    }, TEST_TIMEOUT_MS);

    it.each([
      ["assume-unchanged", "--assume-unchanged"],
      ["skip-worktree", "--skip-worktree"],
    ])("refuses an unforced removal while a tracked file carries the %s flag", async (_name, flag) => {
      const { worktree } = await create(`rm-hidden${flag}`, "write");
      const tracked = join(worktree.path, "nested", "tracked ✨.txt");
      await writeFile(tracked, "hidden edit\n");
      git(worktree.path, "update-index", flag, "--", "nested/tracked ✨.txt");
      expect(git(worktree.path, "status", "--porcelain", "--ignored")).toBe("");

      for (const options of [removal(), capturedRemoval()]) {
        await expect(removeWorktree(worktree, options)).resolves.toMatchObject({
          removed: false, reason: expect.stringMatching(/assume-unchanged or skip-worktree/),
        });
      }
      expect(await readFile(tracked, "utf8")).toBe("hidden edit\n");
      await expect(removeWorktree(worktree, removal(true))).resolves.toEqual({ removed: true });
    }, TEST_TIMEOUT_MS);

    it("keeps sparse-checkout exclusions out of the capture while capturing present files", async () => {
      await mkdir(join(repo, "excluded"));
      await writeFile(join(repo, "excluded", "kept.txt"), "outside the sparse cone\n");
      git(repo, "add", "excluded/kept.txt");
      git(repo, "commit", "-qm", "Excluded directory");
      git(repo, "sparse-checkout", "set", "--cone", "nested");
      const { worktree } = await create("cap-sparse", "write");
      await expect(stat(join(worktree.path, "excluded"))).rejects.toMatchObject({ code: "ENOENT" });

      // Excluded files are absent, not deleted: an untouched sparse worktree has nothing to capture.
      await expect(capture(worktree)).resolves.toMatchObject({ dirty: false, changed_files: [] });
      expect(git(worktree.path, "rev-parse", "HEAD")).toBe(worktree.base_commit);

      await writeFile(join(worktree.path, "nested", "tracked ✨.txt"), "sparse edit\n");
      const result = await capture(worktree);

      expect(result.changed_files).toEqual(["nested/tracked ✨.txt"]);
      expect(git(worktree.path, "ls-tree", "-r", "--name-only", result.result_commit ?? "")).toContain("excluded/kept.txt");
    }, TEST_TIMEOUT_MS);

    it("removes a clean or captured sparse worktree, but still refuses one whose present file is flagged skip-worktree", async () => {
      await mkdir(join(repo, "excluded"));
      await writeFile(join(repo, "excluded", "kept.txt"), "outside the sparse cone\n");
      git(repo, "add", "excluded/kept.txt");
      git(repo, "commit", "-qm", "Excluded directory");
      git(repo, "sparse-checkout", "set", "--cone", "nested");

      // Sparse exclusions carry skip-worktree but are absent from disk: they hide nothing.
      const { worktree: clean } = await create("rm-sparse-clean", "readonly");
      await expect(removeWorktree(clean, removal())).resolves.toEqual({ removed: true });

      const { worktree: written } = await create("rm-sparse-captured", "write");
      await writeFile(join(written.path, "nested", "tracked ✨.txt"), "sparse edit\n");
      await expect(capture(written)).resolves.toMatchObject({ dirty: true });
      await expect(removeWorktree(written, capturedRemoval())).resolves.toEqual({ removed: true });

      const { worktree: hiding } = await create("rm-sparse-hidden", "write");
      const tracked = join(hiding.path, "nested", "tracked ✨.txt");
      await writeFile(tracked, "hidden edit\n");
      git(hiding.path, "update-index", "--skip-worktree", "--", "nested/tracked ✨.txt");
      // Git may itself un-skip a present file in a sparse checkout (then `status` reports it dirty); either way it stays.
      await expect(removeWorktree(hiding, removal())).resolves.toMatchObject({ removed: false });
      expect(await readFile(tracked, "utf8")).toBe("hidden edit\n");
    }, TEST_TIMEOUT_MS);

    it.skipIf(process.platform === "win32")("captures a mode-only change when the repository sets core.filemode=false", async () => {
      git(repo, "config", "core.filemode", "false");
      const { worktree } = await create("cap-filemode", "write");
      await chmod(join(worktree.path, "nested", "tracked ✨.txt"), 0o755);
      expect(git(worktree.path, "status", "--porcelain")).toBe("");

      const result = await capture(worktree);

      expect(result).toMatchObject({ dirty: true, head_moved: true, changed_files: ["nested/tracked ✨.txt"] });
      expect(git(worktree.path, "-c", "core.quotepath=false", "ls-tree", "-r", result.result_commit ?? ""))
        .toMatch(/^100755 blob \w+\tnested\/tracked ✨\.txt$/m);
      expect(await readdir(metadataDir(worktree))).toEqual([".orch-worktree.json"]);
    }, TEST_TIMEOUT_MS);

    it("refuses when the branch moved even though HEAD still shows the captured commit", async () => {
      const { worktree } = await create("cap-branch-moved", "write");
      await writeFile(join(worktree.path, "result.txt"), "result\n");
      await capture(worktree);
      // HEAD detaches at the captured commit, while the job branch is pointed at an unrelated commit.
      git(worktree.path, "checkout", "-q", "--detach");
      const unrelated = git(repo, "commit-tree", "-m", "unrelated", `${worktree.base_commit}^{tree}`);
      git(repo, "update-ref", "refs/heads/orch/cap-branch-moved", unrelated);

      await expect(removeWorktree(worktree, capturedRemoval())).resolves.toMatchObject({
        removed: false, reason: expect.stringMatching(/branch moved beyond/),
      });
      expect((await stat(worktree.path)).isDirectory()).toBe(true);
    }, TEST_TIMEOUT_MS);
  });

  describe("worktree manifests", () => {
    const TEST_TIMEOUT_MS = 30_000;

    it("discovers manifests of every worktree and ignores broken entries", async () => {
      const [writer, reader] = await Promise.all([create("list-writer", "write"), create("list-reader", "readonly")]);
      await writeFile(join(writer.worktree.path, "result.txt"), "result\n");
      const captured = await captureWorktreeArtifact(writer.worktree, { gitCommonDir: join(repo, ".git"), jobId: "list-writer", locksDir });

      const metadataRoot = join(dirname(writer.worktree.path), ".metadata");
      const writeEntry = async (name: string, content: string) => {
        await mkdir(join(metadataRoot, name));
        await writeFile(join(metadataRoot, name, ".orch-worktree.json"), content);
      };
      await writeEntry("broken-json", "{not json");
      await writeEntry("wrong-shape", JSON.stringify({ jobId: "wrong-shape", path: 42 }));
      const real = await readFile(join(metadataRoot, "list-reader", ".orch-worktree.json"), "utf8");
      await writeEntry("misplaced", real);
      await mkdir(join(metadataRoot, "empty"));
      await writeFile(join(metadataRoot, "stray-file"), "not a directory");
      await mkdir(join(metadataRoot, ".hidden"));
      if (process.platform !== "win32") {
        await symlink(join(metadataRoot, "list-reader"), join(metadataRoot, "linked-dir"));
        await mkdir(join(metadataRoot, "linked-file"));
        await symlink(join(metadataRoot, "list-reader", ".orch-worktree.json"), join(metadataRoot, "linked-file", ".orch-worktree.json"));
      }

      const manifests = await listWorktreeManifests(worktreesDir);

      expect(manifests.map((manifest) => manifest.jobId)).toEqual(["list-reader", "list-writer"]);
      expect(manifests[0]).toMatchObject({ path: reader.worktree.path, branch: "HEAD", baseCommit: reader.worktree.base_commit });
      expect(manifests[0].resultCommit).toBeUndefined();
      expect(manifests[1]).toMatchObject({
        path: writer.worktree.path, branch: "orch/list-writer", resultCommit: captured.result_commit, artifactDigest: captured.artifact_digest,
      });
    }, TEST_TIMEOUT_MS);

    it("returns an empty list for missing storage and rejects unsafe job IDs when reading one manifest", async () => {
      await expect(listWorktreeManifests(join(root, "no-such-storage"))).resolves.toEqual([]);
      const { worktree } = await create("single", "readonly");
      await expect(readWorktreeManifest(worktree.path, "single")).resolves.toMatchObject({ jobId: "single" });
      await expect(readWorktreeManifest(worktree.path, "other")).resolves.toBeUndefined();
      await expect(readWorktreeManifest(worktree.path, "../single")).resolves.toBeUndefined();
    }, TEST_TIMEOUT_MS);
  });
});

describe("Git remote lockdown", () => {
  it("isolatedGitEnvironment refuses every transport, disables lazy fetch and drops SSH command overrides", () => {
    const base = {
      PATH: process.env.PATH, GIT_SSH: "/tmp/evil-ssh", GIT_SSH_COMMAND: "touch /tmp/pwned", GIT_ALLOW_PROTOCOL: "file:ssh:https",
    };
    const env = isolatedGitEnvironment("job-lockdown", "linux", base);
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env).not.toHaveProperty("GIT_SSH");
    expect(env).not.toHaveProperty("GIT_SSH_COMMAND");
    // Windows names are case-insensitive: a differently-cased override is dropped too, and one spelling is set.
    const windows = isolatedGitEnvironment("job-lockdown", "win32", { Path: "C:\\bin", Git_Ssh_Command: "evil", git_allow_protocol: "file" });
    expect(Object.keys(windows).filter((key) => key.toUpperCase() === "GIT_SSH_COMMAND")).toEqual([]);
    expect(Object.keys(windows).filter((key) => key.toUpperCase() === "GIT_ALLOW_PROTOCOL")).toEqual(["GIT_ALLOW_PROTOCOL"]);
    expect(windows.GIT_ALLOW_PROTOCOL).toBe("");
  });

  it("makes Git refuse even a local file:// remote", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orch-lockdown-")));
    try {
      git(root, "init", "-q");
      const result = spawnSync("git", ["ls-remote", `file://${root}`], { cwd: root, encoding: "utf8", env: isolatedGitEnvironment() });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/transport 'file' not allowed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("every worktree Git call disables all protocols through its -c options", () => {
    const pairs = GIT_OPTIONS.flatMap((option, index) => GIT_OPTIONS[index - 1] === "-c" ? [option] : []);
    expect(pairs).toEqual(expect.arrayContaining(["protocol.allow=never", "core.sshCommand=false", "core.fsmonitor=false"]));
  });

  it("every worktree and integration Git call disables automatic maintenance and garbage collection", () => {
    for (const options of [GIT_OPTIONS, INTEGRATION_GIT_OPTIONS]) {
      const pairs = options.flatMap((option, index) => options[index - 1] === "-c" ? [option] : []);
      expect(pairs).toEqual(expect.arrayContaining(["maintenance.auto=false", "gc.auto=0"]));
    }
  });
});
