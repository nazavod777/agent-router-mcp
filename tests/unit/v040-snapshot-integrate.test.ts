import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildInvocationInput, CliAdapter } from "../../src/adapters/types.js";
import { runWorktreesCommand } from "../../src/cli/runs-cmd.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { isolatedGitEnvironment } from "../../src/runtime/guard.js";
import {
  applyIntegration, checkIntegration, stageIntegration, type IntegrationCandidate,
} from "../../src/runtime/integrate.js";
import { OrchestratorRunner } from "../../src/runtime/runner.js";
import { cleanWorktrees, pruneOrchRefs } from "../../src/runtime/worktree-cleanup.js";
import {
  captureWorktreeArtifact, createWorktree, deleteOrchRef, getWorktreeCargoTargetDir, listOrchRefRepositories, listOrchRefs,
  listWorktreeManifests, orchRefRegistryPath, prepareWorktreeSeed, readWorktreeManifest, reflinkCopy, registerOrchRefRepository,
  removeWorktree, seedSymlinkEscapes, SNAPSHOT_LIMITS, snapshotTree,
} from "../../src/runtime/worktree.js";
import type { RunMode, WorktreeInfo } from "../../src/types.js";

/**
 * Per-test overrides of a few `node:fs/promises` functions the runtime calls, to stage a race at an exact point. Every
 * function passes straight through to the real one unless a test installs a hook, which receives the real function first.
 */
type FsHook = (actual: (...args: any[]) => any, ...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
const fsHooks = vi.hoisted(() => ({}) as Partial<Record<"cp" | "symlink" | "realpath" | "rename" | "mkdir", FsHook>>);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const hooked = <K extends keyof typeof fsHooks>(name: K) => (...args: unknown[]) => {
    const real = actual[name as keyof typeof actual] as (...inner: unknown[]) => unknown;
    const hook = fsHooks[name];
    return hook ? hook(real, ...args) : real(...args);
  };
  return {
    ...actual, cp: hooked("cp"), symlink: hooked("symlink"), realpath: hooked("realpath"), rename: hooked("rename"), mkdir: hooked("mkdir"),
  };
});

const DAY_MS = 24 * 60 * 60 * 1000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", ...args], {
    cwd, encoding: "utf8", env: isolatedGitEnvironment(), stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, windowsHide: true,
  }).trim();
}

function gitBytes(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", args, { cwd, env: isolatedGitEnvironment(), stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Every file below `dir` except `.git`, as relative path -> content hash (symlinks by their target). */
async function workingFiles(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[relative(dir, path)] = entry.isSymbolicLink() ? `link` : sha256(await readFile(path));
    }
  };
  await walk(dir);
  return files;
}

describe("v0.4.0 dirty snapshots, snapshot-aware integration and seeding", () => {
  let root: string;
  let repo: string;
  let gitCommonDir: string;
  let worktreesDir: string;
  let locksDir: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-v040-")));
    repo = join(root, "repo");
    gitCommonDir = join(repo, ".git");
    worktreesDir = join(root, "worktrees");
    locksDir = join(root, "locks");
    await mkdir(repo);
    git(repo, "init", "-q", "--template=");
    await Promise.all([
      writeFile(join(repo, ".gitignore"), "*.ignored\nnode_modules\n.env\n"),
      writeFile(join(repo, "alpha.txt"), "base alpha\n"),
      writeFile(join(repo, "beta.txt"), "base beta\n"),
      writeFile(join(repo, "gone.txt"), "deleted in WIP\n"),
      writeFile(join(repo, "unrelated.txt"), "unrelated base\n"),
    ]);
    git(repo, "add", ".");
    git(repo, "commit", "--no-gpg-sign", "-qm", "Initial");
  });

  afterEach(async () => {
    for (const name of Object.keys(fsHooks) as (keyof typeof fsHooks)[]) delete fsHooks[name];
    await rm(root, { recursive: true, force: true });
  });

  /** HEAD, index bytes, stash, refs (except orchestrator-owned ones) and every working file: what must stay byte-identical. */
  async function repoState() {
    const refs = git(repo, "for-each-ref", "--format=%(refname) %(objectname)").split("\n")
      .filter((line) => line && !line.startsWith("refs/orch/") && !line.startsWith("refs/heads/orch/"));
    return {
      head: git(repo, "rev-parse", "HEAD"),
      symbolicHead: git(repo, "symbolic-ref", "HEAD"),
      index: sha256(await readFile(join(gitCommonDir, "index"))),
      stash: git(repo, "stash", "list", "--format=%H"),
      refs,
      wip: await workingFiles(repo),
    };
  }

  function orchRefs(namespace = "refs/orch"): string[] {
    return git(repo, "for-each-ref", "--format=%(refname)", namespace).split("\n").filter(Boolean);
  }

  async function makeWip(): Promise<void> {
    await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
    await writeFile(join(repo, "beta.txt"), "staged beta\n");
    git(repo, "add", "beta.txt");
    await rm(join(repo, "gone.txt"));
    await writeFile(join(repo, "notes.txt"), "untracked notes\n");
    await writeFile(join(repo, "scratch.ignored"), "ignored\n");
  }

  describe("snapshotTree (I1-I6)", () => {
    it("freezes the working state while HEAD, index, stash, refs and WIP stay byte-identical (I1-I3, I5)", async () => {
      await writeFile(join(repo, "unrelated.txt"), "stashed change\n");
      git(repo, "stash", "push", "-q");
      await makeWip();
      const before = await repoState();
      const indexBytes = await readFile(join(gitCommonDir, "index"));

      const result = await snapshotTree(repo, { locksDir, snapshotId: "snap-one" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.cleanHead).toBe(false);
      expect(await repoState()).toEqual(before);
      expect((await readFile(join(gitCommonDir, "index"))).equals(indexBytes)).toBe(true);
      expect(await readdir(locksDir)).toEqual([]);

      const { commit, tree, head, ref } = result.snapshot;
      expect(ref).toBe("refs/orch/snapshots/snap-one");
      expect(git(repo, "rev-parse", ref!)).toBe(commit);
      expect(git(repo, "rev-parse", `${commit}^{tree}`)).toBe(tree);
      expect(git(repo, "rev-parse", `${commit}^`)).toBe(head);
      expect(head).toBe(before.head);
      expect(git(repo, "show", `${commit}:alpha.txt`)).toBe("WIP alpha");
      expect(git(repo, "show", `${commit}:beta.txt`)).toBe("staged beta");
      expect(git(repo, "show", `${commit}:notes.txt`)).toBe("untracked notes");
      expect(git(repo, "ls-tree", "--name-only", commit).split("\n").sort()).toEqual([".gitignore", "alpha.txt", "beta.txt", "notes.txt", "unrelated.txt"]);
      expect(orchRefs()).toEqual(["refs/orch/snapshots/snap-one"]);
    });

    it("reuses HEAD for a clean checkout and writes no ref", async () => {
      const result = await snapshotTree(repo, { locksDir });
      expect(result).toMatchObject({ ok: true, cleanHead: true });
      if (!result.ok) return;
      expect(result.snapshot.commit).toBe(git(repo, "rev-parse", "HEAD"));
      expect(result.snapshot.ref).toBeUndefined();
      expect(orchRefs()).toEqual([]);
    });

    it("warns about untracked secret-like names that are not ignored", async () => {
      await Promise.all([
        writeFile(join(repo, ".env.local"), "TOKEN=x\n"), writeFile(join(repo, "id_ed25519"), "key\n"),
        writeFile(join(repo, "server.pem"), "pem\n"), writeFile(join(repo, ".env"), "ignored\n"),
      ]);
      const result = await snapshotTree(repo, { locksDir });
      expect(result.ok).toBe(true);
      const warning = result.warnings.join("\n");
      for (const name of [".env.local", "id_ed25519", "server.pem"]) expect(warning).toContain(name);
      expect(warning).not.toContain('".env"');
    });

    const fallbacks: Array<[string, string, () => Promise<void>, Record<string, number>?]> = [
      ["skip-worktree", "hidden_tracked_paths", async () => { git(repo, "update-index", "--skip-worktree", "alpha.txt"); }],
      ["assume-unchanged", "hidden_tracked_paths", async () => { git(repo, "update-index", "--assume-unchanged", "alpha.txt"); }],
      ["a merge in progress", "operation_in_progress", async () => { await writeFile(join(gitCommonDir, "MERGE_HEAD"), `${git(repo, "rev-parse", "HEAD")}\n`); }],
      ["a cherry-pick in progress", "operation_in_progress", async () => { await writeFile(join(gitCommonDir, "CHERRY_PICK_HEAD"), `${git(repo, "rev-parse", "HEAD")}\n`); }],
      ["a rebase in progress", "operation_in_progress", async () => { await mkdir(join(gitCommonDir, "rebase-merge")); }],
      ["an LFS filter on a changed path", "filter_attributes", async () => {
        await writeFile(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
        git(repo, "add", ".gitattributes");
        git(repo, "commit", "--no-gpg-sign", "-qm", "attributes");
        await writeFile(join(repo, "asset.bin"), "binary payload\n");
      }],
      ["too many untracked files", "too_many_untracked_files", async () => {
        await Promise.all([1, 2, 3, 4].map((index) => writeFile(join(repo, `new-${index}.txt`), "x\n")));
      }, { maxUntrackedFiles: 3 }],
      ["untracked files that are too large", "untracked_files_too_large", async () => {
        await writeFile(join(repo, "big.txt"), "x".repeat(64));
      }, { maxUntrackedBytes: 32 }],
    ];

    it.each(fallbacks)("falls back without writing anything on %s (I4)", async (_name, reason, arrange, limits) => {
      await arrange();
      await writeFile(join(repo, "notes.txt"), "WIP\n");
      const before = await repoState();
      const result = await snapshotTree(repo, { locksDir, ...limits });
      expect(result).toMatchObject({ ok: false, fallbackReason: reason, warning: expect.any(String) });
      expect(await repoState()).toEqual(before);
      expect(orchRefs()).toEqual([]);
    });

    it("keeps the default untracked limits at 5000 files and 64 MiB", () => {
      expect(SNAPSHOT_LIMITS).toEqual({ maxUntrackedFiles: 5000, maxUntrackedBytes: 64 * 1024 * 1024 });
    });

    it("falls back on an unmerged index (I4)", async () => {
      git(repo, "checkout", "-qb", "side");
      await writeFile(join(repo, "alpha.txt"), "side alpha\n");
      git(repo, "commit", "--no-gpg-sign", "-qam", "side");
      git(repo, "checkout", "-q", "-");
      await writeFile(join(repo, "alpha.txt"), "main alpha\n");
      git(repo, "commit", "--no-gpg-sign", "-qam", "main");
      expect(() => git(repo, "merge", "--no-gpg-sign", "side")).toThrow();
      await rm(join(gitCommonDir, "MERGE_HEAD"));
      await rm(join(gitCommonDir, "MERGE_MSG"), { force: true });
      await rm(join(gitCommonDir, "MERGE_MODE"), { force: true });
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: false, fallbackReason: "unmerged_index" });
      expect(orchRefs()).toEqual([]);
    });

    it("falls back on a dirty submodule (I4)", async () => {
      const sub = join(repo, "sub");
      await mkdir(sub);
      git(sub, "init", "-q", "--template=");
      await writeFile(join(sub, "inner.txt"), "inner\n");
      git(sub, "add", ".");
      git(sub, "commit", "--no-gpg-sign", "-qm", "inner");
      git(repo, "add", "sub");
      git(repo, "commit", "--no-gpg-sign", "-qm", "add gitlink");
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: true, cleanHead: true });
      await writeFile(join(sub, "inner.txt"), "changed inside the submodule\n");
      const before = await repoState();
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: false, fallbackReason: "dirty_submodules" });
      expect(await repoState()).toEqual(before);
      expect(orchRefs()).toEqual([]);
    });

    it("never replaces an explicit base_ref with a snapshot (I6)", async () => {
      await makeWip();
      expect(await snapshotTree(repo, { locksDir, baseRef: "HEAD" })).toMatchObject({ ok: false, fallbackReason: "explicit_base_ref" });
      const head = git(repo, "rev-parse", "HEAD");
      const created = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "explicit-base", mode: "write",
        baseRef: head, dirtyWorktreeSnapshot: true, worktreesDir, locksDir,
      });
      expect(created.worktree.base_commit).toBe(head);
      expect(created.worktree.snapshot).toBeUndefined();
      expect(created.warnings.join("\n")).toMatch(/explicit base_ref/);
      expect(orchRefs()).toEqual([]);
    });

    it("starts an opted-in worktree from the snapshot and records it, and keeps the HEAD default otherwise", async () => {
      await makeWip();
      const plain = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "plain", mode: "write", worktreesDir, locksDir,
      });
      expect(plain.worktree.snapshot).toBeUndefined();
      expect(plain.warnings).toEqual(["Uncommitted and untracked changes in the source checkout are not copied into the worktree."]);

      const before = await repoState();
      const snap = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "snap", mode: "write",
        dirtyWorktreeSnapshot: true, worktreesDir, locksDir,
      });
      expect(await repoState()).toEqual(before);
      expect(snap.worktree.snapshot).toMatchObject({ ref: "refs/orch/snapshots/snap", head: before.head });
      expect(snap.worktree.base_commit).toBe(snap.worktree.snapshot!.commit);
      expect(await readFile(join(snap.worktree.path, "alpha.txt"), "utf8")).toBe("WIP alpha\n");
      expect(await readFile(join(snap.worktree.path, "notes.txt"), "utf8")).toBe("untracked notes\n");
      await expect(lstat(join(snap.worktree.path, "scratch.ignored"))).rejects.toThrow();
      expect(git(snap.worktree.path, "status", "--porcelain")).toBe("");
      await expect(readWorktreeManifest(snap.worktree.path, "snap")).resolves.toMatchObject({
        baseCommit: snap.worktree.base_commit, snapshot: { commit: snap.worktree.base_commit },
      });
    });
    it("stores the exact working bytes of mixed CRLF/LF files under core.autocrlf=true (M2)", async () => {
      git(repo, "config", "core.autocrlf", "true");
      const mixed = Buffer.from("first\r\nsecond\nthird\r\n");
      const edited = Buffer.from("base alpha\r\nmixed edit\n");
      await writeFile(join(repo, "mixed.txt"), mixed);
      await writeFile(join(repo, "alpha.txt"), edited);
      const result = await snapshotTree(repo, { locksDir });
      expect(result).toMatchObject({ ok: true, cleanHead: false });
      if (!result.ok) return;
      expect(gitBytes(repo, "cat-file", "blob", `${result.snapshot.commit}:mixed.txt`).equals(mixed)).toBe(true);
      expect(gitBytes(repo, "cat-file", "blob", `${result.snapshot.commit}:alpha.txt`).equals(edited)).toBe(true);

      const { worktree } = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "crlf", mode: "readonly", snapshotBase: result.snapshot,
        worktreesDir, locksDir,
      });
      expect((await readFile(join(worktree.path, "mixed.txt"))).equals(mixed)).toBe(true);
      expect((await readFile(join(worktree.path, "alpha.txt"))).equals(edited)).toBe(true);
    });

    it.skipIf(process.platform === "win32")("records a mode-only chmod under core.filemode=false (M2)", async () => {
      git(repo, "config", "core.filemode", "false");
      await chmod(join(repo, "alpha.txt"), 0o755);
      expect(git(repo, "status", "--porcelain")).toBe("");
      const result = await snapshotTree(repo, { locksDir });
      expect(result).toMatchObject({ ok: true, cleanHead: false });
      if (!result.ok) return;
      expect(git(repo, "ls-tree", result.snapshot.commit, "alpha.txt")).toMatch(/^100755 blob /);
      expect(git(repo, "rev-parse", `${result.snapshot.commit}:alpha.txt`)).toBe(git(repo, "rev-parse", "HEAD:alpha.txt"));
    });

    it("checks a snapshot out and captures its worker's files byte for byte under core.autocrlf=true (M2a)", async () => {
      git(repo, "config", "core.autocrlf", "true");
      const lfOnly = Buffer.from("WIP alpha\nLF only\n");
      const mixed = Buffer.from("first\r\nsecond\nthird\r\n");
      await writeFile(join(repo, "alpha.txt"), lfOnly);
      await writeFile(join(repo, "mixed.txt"), mixed);
      const { worktree } = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "autocrlf", mode: "write",
        dirtyWorktreeSnapshot: true, worktreesDir, locksDir,
      });
      expect(worktree.snapshot).toBeDefined();
      // Checkout must not rewrite the LF-only snapshot blob to CRLF.
      expect((await readFile(join(worktree.path, "alpha.txt"))).equals(lfOnly)).toBe(true);
      expect((await readFile(join(worktree.path, "mixed.txt"))).equals(mixed)).toBe(true);

      const crlf = Buffer.from("worker line\r\nsecond\r\n");
      await writeFile(join(worktree.path, "worker.txt"), crlf);
      const capture = await captureWorktreeArtifact(worktree, { jobId: "autocrlf", gitCommonDir, locksDir });
      expect(gitBytes(repo, "cat-file", "blob", `${capture.result_commit}:worker.txt`).equals(crlf)).toBe(true);
      expect(gitBytes(repo, "cat-file", "blob", `${capture.result_commit}:alpha.txt`).equals(lfOnly)).toBe(true);
      expect(capture.changed_files).toEqual(["worker.txt"]);
    });

    it("falls back when an attribute normalizes CRLF working bytes into the blob HEAD already holds (M2b)", async () => {
      await writeFile(join(repo, ".gitattributes"), "*.txt text\n");
      git(repo, "add", ".gitattributes");
      git(repo, "commit", "--no-gpg-sign", "-qm", "attributes");
      // `text` stores "base beta\n", HEAD's own blob, for these CRLF bytes: the tree equals HEAD's though the bytes differ.
      await writeFile(join(repo, "beta.txt"), "base beta\r\n");
      const before = await repoState();
      const cleanHeadLookalike = await snapshotTree(repo, { locksDir });
      expect(cleanHeadLookalike).toMatchObject({ ok: false, fallbackReason: "content_fidelity" });
      // The same file next to a genuine edit is not dropped either.
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      const withOtherEdit = await snapshotTree(repo, { locksDir });
      expect(withOtherEdit).toMatchObject({ ok: false, fallbackReason: "content_fidelity" });
      expect(withOtherEdit.ok ? "" : withOtherEdit.warning).toContain("beta.txt");
      expect({ ...(await repoState()), wip: before.wip }).toEqual({ ...before, wip: before.wip });
      expect(orchRefs()).toEqual([]);
    });

    it("falls back when a plain git add made an attribute-normalized CRLF file look clean to status and diff (M2b)", async () => {
      await writeFile(join(repo, ".gitattributes"), "*.txt text\n");
      git(repo, "add", ".gitattributes");
      git(repo, "commit", "--no-gpg-sign", "-qm", "attributes");
      // `text` keeps HEAD's LF blob for these CRLF bytes and `add` refreshes the stat data: nothing is left to see.
      await writeFile(join(repo, "beta.txt"), "base beta\r\n");
      git(repo, "add", "beta.txt");
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(git(repo, "diff", "HEAD", "--stat")).toBe("");
      const before = await repoState();
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: false, fallbackReason: "content_fidelity" });
      // The same hidden file next to a genuine edit is not dropped either.
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      const withEdit = await snapshotTree(repo, { locksDir });
      expect(withEdit).toMatchObject({ ok: false, fallbackReason: "content_fidelity" });
      expect(withEdit.ok ? "" : withEdit.warning).toContain("beta.txt");
      expect({ ...(await repoState()), wip: before.wip }).toEqual({ ...before, wip: before.wip });
      expect(orchRefs()).toEqual([]);
    });

    it("captures a same-size edit made in the second the index was written, despite the index copy's newer mtime (racy git)", async () => {
      git(repo, "config", "core.trustctime", "false");
      const racySecond = Math.floor(Date.now() / 1000) - 3600;
      const pinMtime = async (path: string) => utimes(path, racySecond, racySecond);
      const tracked = join(repo, "tracked.txt");
      await writeFile(tracked, "one\n");
      await pinMtime(tracked);
      git(repo, "add", "tracked.txt");
      git(repo, "commit", "--no-gpg-sign", "-qm", "tracked");
      // The index and the entry share one timestamp, so only Git's racy check can notice an edit of identical size and mtime.
      await pinMtime(join(gitCommonDir, "index"));
      await writeFile(tracked, "two\n");
      await pinMtime(tracked);
      expect(git(repo, "status", "--porcelain")).toBe("M tracked.txt");
      // A copy of the index made now carries a newer mtime; the snapshot must not let that hide the edit from `git add`.
      await setTimeoutPromise(20);

      const result = await snapshotTree(repo, { locksDir, snapshotId: "racy" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.cleanHead).toBe(false);
      expect(git(repo, "show", `${result.snapshot.commit}:tracked.txt`)).toBe("two");
    });

    it("keeps a clean HEAD when attributes apply but every working file holds exactly its blob (M2b)", async () => {
      await writeFile(join(repo, ".gitattributes"), "*.txt text\n");
      git(repo, "add", ".gitattributes");
      git(repo, "commit", "--no-gpg-sign", "-qm", "attributes");
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: true, cleanHead: true });
    });

    it.each([
      ["before the snapshot starts", false],
      ["after the first submodule check", true],
    ])("falls back on an edit inside a NESTED submodule made %s (M3)", async (_name, late) => {
      const sub = join(repo, "sub");
      const nested = join(sub, "nested");
      await mkdir(nested, { recursive: true });
      git(nested, "init", "-q", "--template=");
      await writeFile(join(nested, "inner.txt"), "inner\n");
      git(nested, "add", ".");
      git(nested, "commit", "--no-gpg-sign", "-qm", "nested");
      git(sub, "init", "-q", "--template=");
      git(sub, "add", "nested");
      git(sub, "commit", "--no-gpg-sign", "-qm", "gitlink to nested");
      git(repo, "add", "sub");
      git(repo, "commit", "--no-gpg-sign", "-qm", "add sub");
      // `status --ignore-submodules=all` inside `sub` cannot see this edit.
      const edit = () => writeFile(join(nested, "inner.txt"), "edited inside the nested submodule\n");
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      if (!late) await edit();
      const result = await snapshotTree(repo, { locksDir, snapshotId: "nested-sub", ...(late && { beforeVerify: edit }) });
      expect(result).toMatchObject({ ok: false, fallbackReason: "dirty_submodules" });
      expect(result.ok ? "" : result.warning).toContain("sub");
      expect(orchRefs()).toEqual([]);
    });

    it("does not count staged additions deleted from disk against the new-file cap (M4)", async () => {
      for (const name of ["ghost-1", "ghost-2", "ghost-3"]) {
        await writeFile(join(repo, `${name}.txt`), `${name}\n`);
        git(repo, "add", `${name}.txt`);
        await rm(join(repo, `${name}.txt`));
      }
      await writeFile(join(repo, "real-1.txt"), "one\n");
      await writeFile(join(repo, "real-2.txt"), "two\n");
      expect(git(repo, "status", "--porcelain")).toContain("AD ghost-1.txt");
      // Five paths are listed as new, but `git add -A` captures only the two that exist.
      const result = await snapshotTree(repo, { locksDir, maxUntrackedFiles: 3 });
      expect(result).toMatchObject({ ok: true, cleanHead: false });
      if (!result.ok) return;
      expect(git(repo, "ls-tree", "--name-only", result.snapshot.commit).split("\n")).toEqual(
        expect.arrayContaining(["real-1.txt", "real-2.txt"]),
      );
      expect(git(repo, "ls-tree", "--name-only", result.snapshot.commit)).not.toContain("ghost");
    });

    it("keeps an oversized blob out of the shared object store when a file grows after the preflight size check (M4)", async () => {
      await writeFile(join(repo, "grow.txt"), "tiny\n");
      const before = await repoState();
      const result = await snapshotTree(repo, {
        locksDir, maxUntrackedBytes: 100,
        beforeCapture: async () => { await writeFile(join(repo, "grow.txt"), "x".repeat(500)); },
      });
      expect(result).toMatchObject({ ok: false, fallbackReason: "untracked_files_too_large" });
      // `hash-object` without -w only computes the ID: the blob the capture wrote must not be in the repository.
      expect(() => git(repo, "cat-file", "-e", git(repo, "hash-object", "grow.txt"))).toThrow();
      expect({ ...(await repoState()), wip: before.wip }).toEqual({ ...before, wip: before.wip });
      expect(orchRefs()).toEqual([]);
    });

    it("moves a successful snapshot's objects into the shared object store, byte for byte", async () => {
      await makeWip();
      const result = await snapshotTree(repo, { locksDir, snapshotId: "promoted" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(() => git(repo, "fsck", "--no-dangling", "--connectivity-only")).not.toThrow();
      expect(git(repo, "cat-file", "-p", `${result.snapshot.commit}:notes.txt`)).toBe("untracked notes");
      expect(await readdir(join(gitCommonDir, "objects")).then((names) => names.filter((name) => name.startsWith("tmp_obj_")))).toEqual([]);
    });

    it("checks gitlinks and submodules again right before it publishes the snapshot (M3)", async () => {
      const sub = join(repo, "sub");
      await mkdir(sub);
      git(sub, "init", "-q", "--template=");
      await writeFile(join(sub, "inner.txt"), "inner\n");
      git(sub, "add", ".");
      git(sub, "commit", "--no-gpg-sign", "-qm", "inner");
      git(repo, "add", "sub");
      git(repo, "commit", "--no-gpg-sign", "-qm", "add gitlink");
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      const result = await snapshotTree(repo, {
        locksDir, snapshotId: "late-submodule",
        // The first submodule check has passed by now; this edit is what the working-tree comparison cannot see.
        beforeVerify: async () => { await writeFile(join(sub, "inner.txt"), "edited after the first check\n"); },
      });
      expect(result).toMatchObject({ ok: false, fallbackReason: "dirty_submodules" });
      expect(orchRefs()).toEqual([]);
    });

    it.each([
      ["a staged file that grew on disk since it was staged", "too bytes"],
      ["intent-to-add files", "too many"],
    ])("applies the caps to %s before any blob is written (M4)", async (_name, kind) => {
      const unwritten: string[] = [];
      if (kind === "too bytes") {
        await writeFile(join(repo, "staged.txt"), "small\n");
        git(repo, "add", "staged.txt");
        await writeFile(join(repo, "staged.txt"), `grown on disk ${"x".repeat(200)}\n`);
        unwritten.push(git(repo, "hash-object", "staged.txt"));
      } else {
        for (const index of [1, 2, 3, 4]) {
          await writeFile(join(repo, `intent-${index}.txt`), `intent ${index}\n`);
          unwritten.push(git(repo, "hash-object", `intent-${index}.txt`));
        }
        git(repo, "add", "-N", "intent-1.txt", "intent-2.txt", "intent-3.txt", "intent-4.txt");
      }
      const before = await repoState();
      const result = await snapshotTree(repo, kind === "too bytes" ? { locksDir, maxUntrackedBytes: 100 } : { locksDir, maxUntrackedFiles: 3 });
      expect(result).toMatchObject({ ok: false, fallbackReason: kind === "too bytes" ? "untracked_files_too_large" : "too_many_untracked_files" });
      // `git add -A` never ran: none of the blobs it would have written is in the shared object store.
      for (const oid of unwritten) expect(() => git(repo, "cat-file", "-e", oid)).toThrow();
      expect(await repoState()).toEqual(before);
      expect(orchRefs()).toEqual([]);
    });

    it.each([
      ["a text attribute that rewrites CRLF", "*.txt text\n", "beta.txt", "converted\r\nlines\r\n"],
      ["an ident attribute", "*.txt ident\n", "beta.txt", "$Id$\nident\n"],
    ])("falls back instead of storing converted bytes for %s (M2)", async (_name, attributes, path, content) => {
      await writeFile(join(repo, ".gitattributes"), attributes);
      git(repo, "add", ".gitattributes");
      git(repo, "commit", "--no-gpg-sign", "-qm", "attributes");
      await writeFile(join(repo, path), content);
      const before = await repoState();
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: false, fallbackReason: "content_fidelity" });
      expect(await repoState()).toEqual(before);
      expect(orchRefs()).toEqual([]);
    });

    async function addSubmodule(): Promise<string> {
      const sub = join(repo, "sub");
      await mkdir(sub);
      git(sub, "init", "-q", "--template=");
      await writeFile(join(sub, "inner.txt"), "inner\n");
      git(sub, "add", ".");
      git(sub, "commit", "--no-gpg-sign", "-qm", "inner");
      git(repo, "add", "sub");
      git(repo, "commit", "--no-gpg-sign", "-qm", "add gitlink");
      return sub;
    }

    it("falls back on a staged gitlink deletion (M3)", async () => {
      await addSubmodule();
      git(repo, "rm", "--cached", "-q", "sub");
      const before = await repoState();
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: false, fallbackReason: "dirty_submodules" });
      expect(await repoState()).toEqual(before);
      expect(orchRefs()).toEqual([]);
    });

    it("falls back on an untracked nested Git checkout that git add would capture as a gitlink (M3)", async () => {
      const nested = join(repo, "nested");
      await mkdir(nested);
      git(nested, "init", "-q", "--template=");
      await writeFile(join(nested, "inner.txt"), "inner\n");
      git(nested, "add", ".");
      git(nested, "commit", "--no-gpg-sign", "-qm", "inner");
      expect(await snapshotTree(repo, { locksDir })).toMatchObject({ ok: false, fallbackReason: "dirty_submodules" });
      expect(orchRefs()).toEqual([]);
    });

    it.each([
      ["the count cap", "too_many_untracked_files", { maxUntrackedFiles: 3 }, ["a", "b", "c", "d"].map((name) => [`staged-${name}.txt`, "x\n"])],
      ["the byte cap", "untracked_files_too_large", { maxUntrackedBytes: 32 }, [["staged-big.txt", "x".repeat(64)]]],
    ] as const)("applies %s to the files actually captured, including staged new files (M4)", async (_name, reason, limits, files) => {
      for (const [path, content] of files) await writeFile(join(repo, path), content);
      git(repo, "add", ...files.map(([path]) => path));
      const before = await repoState();
      expect(await snapshotTree(repo, { locksDir, ...limits })).toMatchObject({ ok: false, fallbackReason: reason });
      expect(await repoState()).toEqual(before);
      expect(orchRefs()).toEqual([]);
    });

    it("falls back without writing anything when the checkout changes mid-capture", async () => {
      await makeWip();
      const before = await repoState();
      const result = await snapshotTree(repo, {
        locksDir, snapshotId: "mid-capture",
        beforeVerify: async () => { await writeFile(join(repo, "alpha.txt"), "changed while the snapshot was taken\n"); },
      });
      expect(result).toMatchObject({ ok: false, fallbackReason: "changed_during_snapshot" });
      expect(orchRefs()).toEqual([]);
      expect({ ...(await repoState()), wip: before.wip }).toEqual(before);
    });

    it("falls back on an unborn HEAD without writing anything", async () => {
      const fresh = join(root, "fresh");
      await mkdir(fresh);
      git(fresh, "init", "-q", "--template=");
      await writeFile(join(fresh, "first.txt"), "not committed yet\n");
      expect(await snapshotTree(fresh, { locksDir })).toMatchObject({ ok: false, fallbackReason: "no_head", warning: expect.any(String) });
      expect(git(fresh, "for-each-ref")).toBe("");
      expect(git(fresh, "status", "--porcelain")).toBe("?? first.txt");
    });

    it("honors an explicit non-HEAD base_ref instead of HEAD or a snapshot (I6)", async () => {
      const first = git(repo, "rev-parse", "HEAD");
      await writeFile(join(repo, "alpha.txt"), "second commit alpha\n");
      git(repo, "commit", "--no-gpg-sign", "-qam", "second");
      await makeWip();
      const created = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "older-base", mode: "write",
        baseRef: "HEAD~1", dirtyWorktreeSnapshot: true, worktreesDir, locksDir,
      });
      expect(created.worktree.base_commit).toBe(first);
      expect(created.worktree.snapshot).toBeUndefined();
      expect(await readFile(join(created.worktree.path, "alpha.txt"), "utf8")).toBe("base alpha\n");
      await expect(lstat(join(created.worktree.path, "notes.txt"))).rejects.toThrow();
      expect(created.warnings.join("\n")).toMatch(/explicit base_ref/);
      expect(orchRefs()).toEqual([]);
    });
  });

  describe("snapshot-aware integration (I7-I12)", () => {
    function targetOptions() {
      return { targetCwd: repo, gitTopLevel: repo, gitCommonDir, worktreesDir, locksDir };
    }

    async function snapshotCandidate(jobId: string, edit: (path: string) => Promise<void>): Promise<IntegrationCandidate> {
      const { worktree } = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId, mode: "write",
        dirtyWorktreeSnapshot: true, worktreesDir, locksDir,
      });
      expect(worktree.snapshot).toBeDefined();
      await edit(worktree.path);
      const capture = await captureWorktreeArtifact(worktree, { jobId, gitCommonDir, locksDir });
      return {
        job_id: jobId,
        worktree: {
          ...worktree, result_commit: capture.result_commit, artifact_digest: capture.artifact_digest,
          changed_files: capture.changed_files, artifact_status: "complete",
        },
      };
    }

    async function prepare() {
      await makeWip();
      return snapshotCandidate("snap-job", async (path) => {
        await writeFile(join(path, "alpha.txt"), "WIP alpha\ncandidate line\n");
        await writeFile(join(path, "added.txt"), "added by candidate\n");
      });
    }

    it("stages on S_now, applies without touching index or HEAD, and retains a restorable undo ref (I7, I9-I12)", async () => {
      const candidate = await prepare();
      const check = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      expect(check.candidates[0]).toMatchObject({ ready: true, dirty_overlap_paths: [] });
      expect(check.ok).toBe(true);

      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-one", candidates: [candidate] });
      expect(stage.ok).toBe(true);
      if (!stage.ok) return;
      const now = await snapshotTree(repo, { locksDir, createRef: false });
      expect(now.ok && now.snapshot.tree).toBe(stage.base_snapshot_tree);
      expect(stage.base_commit).toBe(stage.base_snapshot_commit);
      expect(stage.worktree.snapshot?.tree).toBe(stage.base_snapshot_tree);
      expect(stage.changed_files.sort()).toEqual(["added.txt", "alpha.txt"]);

      const before = await repoState();
      const indexBytes = await readFile(join(gitCommonDir, "index"));
      const apply = await applyIntegration({
        ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true, baseSnapshotTree: stage.base_snapshot_tree,
      });
      expect(apply.undo_ref).toBe("refs/orch/undo/stage-one");
      // I10/I11: no commit, same index bytes, the other WIP untouched, the new file untracked.
      expect(git(repo, "rev-parse", "HEAD")).toBe(before.head);
      expect((await readFile(join(gitCommonDir, "index"))).equals(indexBytes)).toBe(true);
      expect(git(repo, "stash", "list")).toBe("");
      expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("WIP alpha\ncandidate line\n");
      expect(await readFile(join(repo, "beta.txt"), "utf8")).toBe("staged beta\n");
      expect(git(repo, "diff", "--cached", "--name-only")).toBe("beta.txt");
      expect(git(repo, "status", "--porcelain", "--", "added.txt")).toBe("?? added.txt");
      const after = await workingFiles(repo);
      for (const [path, hash] of Object.entries(before.wip)) if (path !== "alpha.txt") expect(after[path]).toBe(hash);

      // I12: the undo ref restores the pre-apply working state byte for byte.
      const undo = apply.undo_ref!;
      expect(git(repo, "rev-parse", `${undo}^{tree}`)).toBe(stage.base_snapshot_tree);
      const undoFiles = git(repo, "ls-tree", "-r", "-z", "--name-only", undo).split("\0").filter(Boolean);
      for (const path of Object.keys(after)) if (!undoFiles.includes(path) && !path.endsWith(".ignored")) await rm(join(repo, path));
      for (const path of undoFiles) await writeFile(join(repo, path), gitBytes(repo, "show", `${undo}:${path}`));
      expect(await workingFiles(repo)).toEqual(before.wip);
    });

    it("registers the repository again once the undo ref is published, restoring an entry evicted in between (M10)", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-evicted", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      const registry = orchRefRegistryPath(locksDir);
      let evicted = false;
      fsHooks.rename = async (actual, from, to) => {
        const result = await actual(from, to);
        if (to === registry && !evicted) {
          // A concurrent registration at capacity evicts this repository before its undo ref exists.
          evicted = true;
          await writeFile(registry, JSON.stringify({ version: 1, repositories: [] }));
        }
        return result;
      };
      const apply = await applyIntegration({ ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true });
      expect(evicted).toBe(true);
      expect(apply.undo_ref).toBe("refs/orch/undo/stage-evicted");
      expect(await listOrchRefRepositories({ locksDir })).toEqual([await realpath(gitCommonDir)]);
    });

    it("checks a snapshot-aware batch without `ls-files -v`, so a huge index cannot fail the check before it freezes (M5)", async () => {
      const candidate = await prepare();
      // Long names make the index listing exceed the 4 MiB Git output buffer with a few thousand files.
      const directory = "d".repeat(250);
      await mkdir(join(repo, directory));
      const names = Array.from({ length: 8_600 }, (_, index) => `${"f".repeat(240)}${String(index).padStart(8, "0")}.txt`);
      for (let start = 0; start < names.length; start += 500) {
        await Promise.all(names.slice(start, start + 500).map((name) => writeFile(join(repo, directory, name), "same\n")));
      }
      git(repo, "add", directory);
      git(repo, "commit", "--no-gpg-sign", "-qm", "many files", "--", directory);
      const listing = execFileSync("git", ["ls-files", "-v", "-z"], { cwd: repo, env: isolatedGitEnvironment(), maxBuffer: 64 * 1024 * 1024 });
      expect(listing.length).toBeGreaterThan(4 * 1024 * 1024);

      const check = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      expect(check.candidates[0]).toMatchObject({ ready: true, dirty_overlap_paths: [] });
      expect(check.ok).toBe(true);
    }, 120_000);

    it("refuses with TARGET_DIRTY when a dirty overlapping blob differs from the candidate snapshot (I9)", async () => {
      const candidate = await prepare();
      await writeFile(join(repo, "alpha.txt"), "WIP alpha, edited again after the snapshot\n");
      const check = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      expect(check.candidates[0]).toMatchObject({ ready: false, dirty_overlap_paths: ["alpha.txt"] });
      await expect(stageIntegration({ ...targetOptions(), integrationId: "stage-dirty", candidates: [candidate] }))
        .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["alpha.txt"] } });
      expect(orchRefs("refs/orch/snapshots").filter((ref) => ref.endsWith("stage-dirty"))).toEqual([]);
    });

    it("refuses apply with TARGET_DIRTY when the target drifted after staging, even on unrelated paths (I8 TOCTOU)", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-race", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      await writeFile(join(repo, "unrelated.txt"), "changed between stage and apply\n");
      const before = await repoState();
      await expect(applyIntegration({ ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true }))
        .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["unrelated.txt"] } });
      expect(await repoState()).toEqual(before);
      expect(orchRefs("refs/orch/undo")).toEqual([]);
    });

    it("prunes undo and snapshot refs only after run_retention_days and keeps refs of live worktrees", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-prune", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      await applyIntegration({ ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true });
      expect(orchRefs("refs/orch/undo")).toEqual(["refs/orch/undo/stage-prune"]);

      expect(await pruneOrchRefs({ gitCommonDir, retentionDays: 7, locksDir })).toEqual([]);
      const later = Date.now() + 8 * DAY_MS;
      const keepRefs = new Set([candidate.worktree.snapshot!.ref!]);
      expect((await pruneOrchRefs({ gitCommonDir, retentionDays: 7, now: later, locksDir, dryRun: true, keepRefs })).sort())
        .toEqual(["refs/orch/snapshots/stage-prune", "refs/orch/undo/stage-prune"]);
      expect(orchRefs()).toHaveLength(3);
      // Both worktrees are still listed (their jobs are unknown, so cleanup keeps them): their snapshot refs survive.
      const cleaned = await cleanWorktrees({ worktreesDir, locksDir, runsDir: join(root, "runs"), now: later, retentionDays: 7, gitCommonDirs: [gitCommonDir] });
      expect(cleaned.pruned_refs?.map(({ ref }) => ref)).toEqual(["refs/orch/undo/stage-prune"]);
      expect(orchRefs().sort()).toEqual(["refs/orch/snapshots/snap-job", "refs/orch/snapshots/stage-prune"]);
    });

    /** The worktree fields the runner's persisted stage descriptor keeps (`saveStaged`): no snapshot. */
    function persistedStageWorktree(worktree: WorktreeInfo): WorktreeInfo {
      const { path, branch, base_commit, result_commit, artifact_digest, artifact_status } = worktree;
      return JSON.parse(JSON.stringify({ path, branch, base_commit, result_commit, artifact_digest, artifact_status })) as WorktreeInfo;
    }

    it("applies a reloaded stage from its manifest snapshot: TOCTOU check, then an undo ref (M1)", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-reload", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      const reloaded = persistedStageWorktree(stage.worktree);
      expect(reloaded.snapshot).toBeUndefined();

      await writeFile(join(repo, "unrelated.txt"), "drift after staging\n");
      await expect(applyIntegration({ ...targetOptions(), stagedWorktree: reloaded, allowApply: true }))
        .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["unrelated.txt"] } });
      expect(orchRefs("refs/orch/undo")).toEqual([]);

      await writeFile(join(repo, "unrelated.txt"), "unrelated base\n");
      const head = git(repo, "rev-parse", "HEAD");
      const apply = await applyIntegration({ ...targetOptions(), stagedWorktree: reloaded, allowApply: true });
      expect(apply.undo_ref).toBe("refs/orch/undo/stage-reload");
      expect(git(repo, "rev-parse", `${apply.undo_ref}^{tree}`)).toBe(stage.base_snapshot_tree);
      expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("WIP alpha\ncandidate line\n");
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    });

    it("refuses a stage descriptor whose snapshot disagrees with the stage manifest (M1)", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-forged", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      const forged = { ...stage.worktree, snapshot: { ...stage.worktree.snapshot!, tree: git(repo, "rev-parse", "HEAD^{tree}") } };
      await expect(applyIntegration({ ...targetOptions(), stagedWorktree: forged, allowApply: true }))
        .rejects.toMatchObject({ code: "WORKTREE_ERROR" });
      expect(orchRefs("refs/orch/undo")).toEqual([]);
    });

    it("treats an index-only edit whose working bytes equal HEAD as dirty in check and stage alike (M5)", async () => {
      await makeWip();
      const candidate = await snapshotCandidate("index-only", async (path) => {
        await writeFile(join(path, "beta.txt"), "staged beta\ncandidate\n");
      });
      // The index keeps "staged beta"; the working file goes back to HEAD's bytes, so the frozen tree equals HEAD there.
      await writeFile(join(repo, "beta.txt"), "base beta\n");
      expect(git(repo, "status", "--porcelain", "--", "beta.txt")).toBe("MM beta.txt");
      const check = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      expect(check.candidates[0]).toMatchObject({ ready: false, dirty_overlap_paths: ["beta.txt"] });
      expect(check.dirty_target_paths).toEqual(["beta.txt"]);
      await expect(stageIntegration({ ...targetOptions(), integrationId: "stage-index-only", candidates: [candidate] }))
        .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["beta.txt"] } });
    });

    it("folds path case where the target ignores case, in check and stage alike (M5, I9)", async () => {
      await makeWip();
      const candidate = await snapshotCandidate("case-fold", async (path) => {
        await writeFile(join(path, "notes.txt"), "untracked notes\ncandidate\n");
      });
      git(repo, "config", "core.ignorecase", "true");
      await rm(join(repo, "notes.txt"));
      await writeFile(join(repo, "NOTES.txt"), "different notes\n");
      const check = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      expect(check.candidates[0]).toMatchObject({ ready: false, dirty_overlap_paths: ["NOTES.txt"] });
      await expect(stageIntegration({ ...targetOptions(), integrationId: "stage-case", candidates: [candidate] }))
        .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { dirty_paths: ["NOTES.txt"] } });

      // The same path with the candidate snapshot's bytes is allowed, whatever its case.
      await writeFile(join(repo, "NOTES.txt"), "untracked notes\n");
      const allowed = await checkIntegration({ ...targetOptions(), candidates: [candidate] });
      expect(allowed.candidates[0].dirty_overlap_paths).toEqual([]);
    });

    it.skipIf(process.platform === "win32")(
      "judges a plain candidate in a snapshot-aware batch by the same frozen dirty paths in check and stage (M5)",
      async () => {
        await makeWip();
        const snapshotJob = await snapshotCandidate("m5-snapshot", async (path) => {
          await writeFile(join(path, "alpha.txt"), "WIP alpha\ncandidate line\n");
        });
        const plain = await createWorktree({
          realCwd: repo, gitTopLevel: repo, gitCommonDir, jobId: "m5-plain", mode: "write", baseRef: git(repo, "rev-parse", "HEAD"),
          worktreesDir, locksDir,
        });
        await writeFile(join(plain.worktree.path, "unrelated.txt"), "plain candidate edit\n");
        const capture = await captureWorktreeArtifact(plain.worktree, { jobId: "m5-plain", gitCommonDir, locksDir });
        const plainJob: IntegrationCandidate = {
          job_id: "m5-plain",
          worktree: {
            ...plain.worktree, result_commit: capture.result_commit, artifact_digest: capture.artifact_digest,
            changed_files: capture.changed_files, artifact_status: "complete",
          },
        };
        // Plain `git status` does not see a chmod under core.filemode=false; the frozen snapshot (which forces it on) does.
        git(repo, "config", "core.filemode", "false");
        await chmod(join(repo, "unrelated.txt"), 0o755);
        expect(git(repo, "status", "--porcelain", "--", "unrelated.txt")).toBe("");

        const check = await checkIntegration({ ...targetOptions(), candidates: [snapshotJob, plainJob] });
        expect(check.candidates[0]).toMatchObject({ ready: true, dirty_overlap_paths: [] });
        expect(check.candidates[1]).toMatchObject({ ready: false, dirty_overlap_paths: ["unrelated.txt"] });
        expect(check.dirty_target_paths).toEqual(["unrelated.txt"]);
        await expect(stageIntegration({ ...targetOptions(), integrationId: "m5-stage", candidates: [snapshotJob, plainJob] }))
          .rejects.toMatchObject({ code: "TARGET_DIRTY", details: { job_id: "m5-plain", dirty_paths: ["unrelated.txt"] } });
        expect(orchRefs("refs/orch/snapshots").filter((ref) => ref.endsWith("m5-stage"))).toEqual([]);
      },
    );

    it("never follows a symbolic ref when it writes the undo ref (R1)", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-symref", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      git(repo, "symbolic-ref", "refs/orch/undo/stage-symref", "refs/heads/ghost-undo");
      const apply = await applyIntegration({ ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true });
      expect(apply.undo_ref).toBe("refs/orch/undo/stage-symref");
      expect(() => git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/ghost-undo")).toThrow();
      expect(git(repo, "rev-parse", `${apply.undo_ref}^{tree}`)).toBe(stage.base_snapshot_tree);
    });

    it("dates undo and snapshot commits now despite an inherited GIT_COMMITTER_DATE, and keeps refs at retention 0 (M9)", async () => {
      const saved = { committer: process.env.GIT_COMMITTER_DATE, author: process.env.GIT_AUTHOR_DATE };
      process.env.GIT_COMMITTER_DATE = "2000-01-01T00:00:00Z";
      process.env.GIT_AUTHOR_DATE = "2000-01-01T00:00:00Z";
      let undoRef: string | undefined;
      try {
        const candidate = await prepare();
        const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-dated", candidates: [candidate] });
        if (!stage.ok) throw new Error(stage.message);
        undoRef = (await applyIntegration({ ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true })).undo_ref;
      } finally {
        for (const [name, value] of [["GIT_COMMITTER_DATE", saved.committer], ["GIT_AUTHOR_DATE", saved.author]] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      const refs = orchRefs();
      expect(refs.sort()).toEqual(["refs/orch/snapshots/snap-job", "refs/orch/snapshots/stage-dated", undoRef].sort());
      for (const ref of refs) expect(Math.abs(Date.now() - Number(git(repo, "log", "-1", "--format=%ct", ref)) * 1000)).toBeLessThan(DAY_MS);

      expect(await pruneOrchRefs({ gitCommonDir, retentionDays: 7, locksDir })).toEqual([]);
      expect(await pruneOrchRefs({ gitCommonDir, retentionDays: 0, now: Date.now() + 365 * DAY_MS, locksDir })).toEqual([]);
      const cleaned = await cleanWorktrees({
        worktreesDir, locksDir, runsDir: join(root, "runs"), now: Date.now() + 365 * DAY_MS, retentionDays: 0, gitCommonDirs: [gitCommonDir],
      });
      expect(cleaned.pruned_refs).toBeUndefined();
      expect(orchRefs().sort()).toEqual(refs);
    });

    it("prunes an expired undo ref after every manifest is gone and the process restarted (M10)", async () => {
      const candidate = await prepare();
      const stage = await stageIntegration({ ...targetOptions(), integrationId: "stage-orphan", candidates: [candidate] });
      if (!stage.ok) throw new Error(stage.message);
      await applyIntegration({ ...targetOptions(), stagedWorktree: stage.worktree, allowApply: true });
      for (const worktree of [candidate.worktree, stage.worktree]) {
        await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir, force: true })).resolves.toEqual({ removed: true });
      }
      expect(await listWorktreeManifests(worktreesDir)).toEqual([]);
      expect(await listOrchRefRepositories({ locksDir })).toEqual([await realpath(gitCommonDir)]);

      // A fresh module instance stands in for a restarted process: nothing in memory names the repository.
      vi.resetModules();
      const restarted = await import("../../src/runtime/worktree-cleanup.js");
      const options = { worktreesDir, locksDir, runsDir: join(root, "runs"), retentionDays: 7 };
      expect((await restarted.cleanWorktrees(options)).pruned_refs).toBeUndefined();
      expect(orchRefs("refs/orch/undo")).toEqual(["refs/orch/undo/stage-orphan"]);

      const later = Date.now() + 8 * DAY_MS;
      expect((await restarted.pruneRegisteredOrchRefs({ ...options, now: later, dryRun: true })).pruned_refs?.map(({ ref }) => ref))
        .toContain("refs/orch/undo/stage-orphan");
      const cleaned = await restarted.cleanWorktrees({ ...options, now: later });
      expect(cleaned.pruned_refs?.map(({ ref }) => ref).sort()).toEqual([
        "refs/orch/snapshots/snap-job", "refs/orch/snapshots/stage-orphan", "refs/orch/undo/stage-orphan",
      ]);
      expect(orchRefs()).toEqual([]);
      expect(await listOrchRefRepositories({ locksDir })).toEqual([]);
    });

    it("applies a snapshot-based stage through the public integration_id after a runner restart (M1, end to end)", async () => {
      const SCRIPT = "SCRIPT:";
      const adapter = {
        driver: "claude",
        securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
        mapEffort: (effort: string) => effort,
        async probe() { throw new Error("No live probe expected"); },
        async buildInvocation(input: BuildInvocationInput) {
          const code = input.prompt.slice(input.prompt.lastIndexOf(SCRIPT) + SCRIPT.length);
          return { command: process.execPath, args: ["-e", code], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode: "buffered" };
        },
        createStreamParser() {
          const lines: string[] = [];
          return {
            pushLine(line: string) { if (line) lines.push(line); },
            finish(input: { exitCode: number | null }) {
              return input.exitCode
                ? { ok: false, summary: lines.join("\n"), error: { code: "NON_ZERO_EXIT", message: "The mock CLI failed.", retryable: false } }
                : { ok: true, summary: lines.join("\n") };
            },
            checkpoint: () => ({ tool_trail: [], turns: 0 }),
            drainActionEvents: () => [],
            drainAssistantTurns: () => [],
          };
        },
      } as unknown as CliAdapter;
      const runners: OrchestratorRunner[] = [];
      const makeRunner = async (): Promise<OrchestratorRunner> => {
        const configPath = join(root, "override.toml");
        await writeFile(configPath, "[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 6\ndirty_worktree_snapshot = true\n");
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
          runsDir: join(root, "runs"), worktreesDir, locksDir, allowedCwdRoots: [root], env: {}, terminateGraceMs: 80,
          cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
        });
        runners.push(created);
        return created;
      };
      try {
        await makeWip();
        const first = await makeRunner();
        const code = `require("node:fs").writeFileSync("alpha.txt", ${JSON.stringify("WIP alpha\ncandidate line\n")}); console.log(JSON.stringify("ok"));`;
        const job = await first.run({ cwd: repo, model: "claude-sonnet", mode: "write", isolation: "worktree", prompt: `${SCRIPT}${code}` });
        expect(job.status).toBe("completed");
        const manifest = await readWorktreeManifest(job.worktree!.path, job.job_id);
        expect(manifest?.snapshot?.commit).toBe(job.worktree!.base_commit);
        const stage = await first.integrate({ action: "stage", job_ids: [job.job_id] });
        expect(stage.stage).toMatchObject({ ok: true });
        const integrationId = stage.integration_id!;
        const descriptor = JSON.parse(await readFile(join(root, "runs", "plans", ".stages", `${integrationId}.json`), "utf8"));
        // The staged descriptor persists the snapshot (validated on reload), so the apply below needs no manifest to rebuild it.
        expect(descriptor.worktree.snapshot).toMatchObject({ commit: expect.any(String), tree: expect.any(String), ref: expect.stringContaining("refs/orch/snapshots/") });
        await first.shutdown();

        const second = await makeRunner();
        await writeFile(join(repo, "unrelated.txt"), "drift after staging\n");
        await expect(second.integrate({ action: "apply", integration_id: integrationId })).rejects.toMatchObject({ code: "TARGET_DIRTY" });
        expect(orchRefs("refs/orch/undo")).toEqual([]);

        await writeFile(join(repo, "unrelated.txt"), "unrelated base\n");
        const head = git(repo, "rev-parse", "HEAD");
        const indexBytes = await readFile(join(gitCommonDir, "index"));
        const applied = await second.integrate({ action: "apply", integration_id: integrationId });
        expect(applied.apply).toMatchObject({ applied: true, undo_ref: `refs/orch/undo/${integrationId}` });
        expect(await readFile(join(repo, "alpha.txt"), "utf8")).toBe("WIP alpha\ncandidate line\n");
        expect(await readFile(join(repo, "beta.txt"), "utf8")).toBe("staged beta\n");
        expect(git(repo, "rev-parse", "HEAD")).toBe(head);
        expect((await readFile(join(gitCommonDir, "index"))).equals(indexBytes)).toBe(true);
        expect(await listOrchRefRepositories({ locksDir })).toEqual([await realpath(gitCommonDir)]);
      } finally {
        for (const created of runners) await created.shutdown();
      }
    });
  });

  describe("dependency seeding (T3-9)", () => {
    async function seededWorktree(jobId: string, mode: RunMode, paths: string[]) {
      return createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, jobId, mode, worktreesDir, locksDir,
        worktreeSeed: { paths, mode, sourceRoot: repo },
      });
    }

    beforeEach(async () => {
      await writeFile(join(repo, ".gitignore"), "*.ignored\nnode_modules\n.env\nvendor-cache\n");
      git(repo, "commit", "--no-gpg-sign", "-qam", "ignore the dependency cache");
      await mkdir(join(repo, "vendor-cache", "pkg"), { recursive: true });
      await writeFile(join(repo, "vendor-cache", "pkg", "index.js"), "module.exports = 1;\n");
    });

    it("never captures a seeded readonly path and excludes it per worktree", async () => {
      const { worktree, warnings } = await seededWorktree("seed-ro", "readonly", ["vendor-cache/"]);
      const seeded = join(worktree.path, "vendor-cache");
      const info = await lstat(seeded);
      if (info.isSymbolicLink()) expect(warnings).toEqual([]);
      else expect(info.isDirectory()).toBe(true);
      expect((await stat(join(seeded, "pkg", "index.js"))).nlink).toBe(1);
      await expect(readWorktreeManifest(worktree.path, "seed-ro")).resolves.toMatchObject({ seededPaths: ["vendor-cache"] });
      const exclude = join(git(worktree.path, "rev-parse", "--path-format=absolute", "--git-dir"), "info", "exclude");
      expect((await readFile(exclude, "utf8")).split("\n")).toContain("/vendor-cache");

      await writeFile(join(worktree.path, "result.txt"), "readonly notes\n");
      const capture = await captureWorktreeArtifact(worktree, { jobId: "seed-ro", gitCommonDir, locksDir });
      expect(capture.changed_files).toEqual(["result.txt"]);
      expect(git(worktree.path, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("vendor-cache");
    });

    it("fails capture closed when a seeded path shows up in status", async () => {
      const { worktree } = await seededWorktree("seed-leak", "readonly", ["vendor-cache"]);
      git(worktree.path, "add", "-f", "vendor-cache");
      await expect(captureWorktreeArtifact(worktree, { jobId: "seed-leak", gitCommonDir, locksDir }))
        .rejects.toThrow(/Seeded dependency paths/);
    });

    it("gives a write job a reflink copy or nothing, never a symlink or hard link", async () => {
      const { worktree, warnings } = await seededWorktree("seed-rw", "write", ["vendor-cache"]);
      const seeded = join(worktree.path, "vendor-cache");
      const info = await lstat(seeded).catch(() => undefined);
      if (info === undefined) {
        expect(warnings.join("\n")).toMatch(/copy-on-write/);
        expect((await readWorktreeManifest(worktree.path, "seed-rw"))?.seededPaths).toBeUndefined();
      } else {
        expect(info.isSymbolicLink()).toBe(false);
        expect((await stat(join(seeded, "pkg", "index.js"))).nlink).toBe(1);
      }
      const cargo = getWorktreeCargoTargetDir(worktree.path);
      expect(cargo.startsWith(`${worktree.path}/`)).toBe(false);
      expect(dirname(cargo)).toBe(dirname(join(dirname(worktree.path), ".metadata", "seed-rw", ".orch-worktree.json")));
      await mkdir(join(cargo, "debug"), { recursive: true });
      await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir })).resolves.toEqual({ removed: true });
    });

    it("removes verified seeded paths during a clean non-forced removal", async () => {
      const { worktree } = await seededWorktree("seed-remove", "readonly", ["vendor-cache"]);
      await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir })).resolves.toEqual({ removed: true });
      expect(await readFile(join(repo, "vendor-cache", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    });

    it("refuses a non-forced removal of a changed checkout before deleting any seeded path (M8)", async () => {
      const { worktree } = await seededWorktree("seed-keep", "readonly", ["vendor-cache"]);
      await writeFile(join(worktree.path, "alpha.txt"), "local edit\n");
      await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir }))
        .resolves.toMatchObject({ removed: false, reason: expect.stringMatching(/changes/) });
      await expect(lstat(join(worktree.path, "vendor-cache"))).resolves.toBeDefined();
      expect(await readFile(join(worktree.path, "alpha.txt"), "utf8")).toBe("local edit\n");
    });

    it("never deletes a seeded path that was replaced after seeding (M8)", async () => {
      const { worktree } = await seededWorktree("seed-replaced", "readonly", ["vendor-cache"]);
      await rm(join(worktree.path, "vendor-cache"), { recursive: true });
      await mkdir(join(worktree.path, "vendor-cache"));
      await writeFile(join(worktree.path, "vendor-cache", "user.txt"), "the user's own file\n");
      await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir }))
        .resolves.toMatchObject({ removed: false, reason: expect.stringMatching(/replaced/) });
      expect(await readFile(join(worktree.path, "vendor-cache", "user.txt"), "utf8")).toBe("the user's own file\n");
    });

    it("seeds only gitignored paths without tracked files, decided before the snapshot is taken (M7)", async () => {
      await mkdir(join(repo, "plain-cache"));
      await writeFile(join(repo, "plain-cache", "dep.js"), "dep\n");
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      const { worktree, warnings } = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, isDirty: true, jobId: "seed-eligible", mode: "readonly",
        dirtyWorktreeSnapshot: true, worktreesDir, locksDir,
        worktreeSeed: { paths: ["plain-cache", "alpha.txt", "vendor-cache"], mode: "readonly", sourceRoot: repo },
      });
      const joined = warnings.join("\n");
      expect(joined).toContain('Seed path "plain-cache" is not ignored by Git');
      expect(joined).toContain('Seed path "alpha.txt" is not ignored by Git');
      await expect(readWorktreeManifest(worktree.path, "seed-eligible")).resolves.toMatchObject({ seededPaths: ["vendor-cache"] });
      const snapshot = worktree.snapshot!;
      expect(git(repo, "ls-tree", "-r", "--name-only", snapshot.commit).split("\n")).not.toContain("vendor-cache/pkg/index.js");
      // The unignored directory is ordinary uncommitted work: it comes from the snapshot, never as a seed.
      expect((await lstat(join(worktree.path, "plain-cache"))).isDirectory()).toBe(true);
      expect(await readFile(join(worktree.path, "alpha.txt"), "utf8")).toBe("WIP alpha\n");
    });

    it("finds symbolic links inside a write seed copy that lead out of it (M6)", async () => {
      const copy = join(root, "copy");
      await mkdir(join(copy, "pkg", "bin"), { recursive: true });
      await writeFile(join(copy, "pkg", "index.js"), "module.exports = 1;\n");
      await symlink("../index.js", join(copy, "pkg", "bin", "tool"));
      await symlink(join(repo, "alpha.txt"), join(copy, "absolute"));
      await symlink("../../repo", join(copy, "pkg", "climbs-out"));
      await symlink("missing-target", join(copy, "dangling"));
      expect(await seedSymlinkEscapes(copy)).toEqual(["absolute", "dangling", join("pkg", "climbs-out")].sort());
      await rm(join(copy, "absolute"));
      await rm(join(copy, "dangling"));
      await rm(join(copy, "pkg", "climbs-out"));
      expect(await seedSymlinkEscapes(copy)).toEqual([]);
    });

    it("never creates seed parent directories through a symbolic link in the worktree (M6)", async () => {
      const outside = join(root, "elsewhere");
      await mkdir(outside);
      await symlink(outside, join(repo, "linkdir"));
      await writeFile(join(repo, ".gitignore"), "*.ignored\nnode_modules\n.env\nvendor-cache\ncache\n");
      git(repo, "add", "linkdir", ".gitignore");
      git(repo, "commit", "--no-gpg-sign", "-qm", "linkdir is a symlink in HEAD");
      // The source checkout replaced the link with a real directory holding an ignored cache.
      await rm(join(repo, "linkdir"));
      await mkdir(join(repo, "linkdir", "sub", "cache"), { recursive: true });
      await writeFile(join(repo, "linkdir", "sub", "cache", "dep.js"), "dep\n");
      git(repo, "rm", "--cached", "-q", "linkdir");
      await expect(seededWorktree("seed-through-link", "write", ["linkdir/sub/cache"])).rejects.toMatchObject({
        code: "WORKTREE_ERROR", message: expect.stringMatching(/symbolic link/),
      });
      expect(await readdir(outside)).toEqual([]);
    });

    it.each([["../outside"], ["/etc"], [".git/config"]])("rejects the seed path %s", async (path) => {
      await expect(seededWorktree("seed-bad", "readonly", [path])).rejects.toMatchObject({ code: "WORKTREE_ERROR" });
    });

    it.skipIf(process.platform === "win32")("skips an ignored alias whose resolved target is tracked, outside or not ignored (M7)", async () => {
      await mkdir(join(repo, "tracked_dir"));
      await writeFile(join(repo, "tracked_dir", "file.txt"), "tracked content\n");
      const outside = join(root, "outside-cache");
      await mkdir(outside);
      await writeFile(join(outside, "dep.js"), "outside\n");
      await mkdir(join(repo, "loose_dir"));
      await writeFile(join(repo, "loose_dir", "dep.js"), "not ignored\n");
      // An ignored directory that still holds one force-added (tracked) file.
      await mkdir(join(repo, "forced_dir"));
      await writeFile(join(repo, "forced_dir", "tracked.js"), "force-added\n");
      await writeFile(join(repo, ".gitignore"), "*.ignored\nnode_modules\n.env\nvendor-cache\nignored_alias\nignored_out\nignored_loose\nignored_forced\nreal_alias\nforced_dir\n");
      git(repo, "add", ".gitignore", "tracked_dir");
      git(repo, "add", "-f", "forced_dir/tracked.js");
      git(repo, "commit", "--no-gpg-sign", "-qm", "tracked directory and aliases");
      await symlink("tracked_dir", join(repo, "ignored_alias"));
      await symlink("forced_dir", join(repo, "ignored_forced"));
      await symlink(outside, join(repo, "ignored_out"));
      await symlink("loose_dir", join(repo, "ignored_loose"));
      await symlink("vendor-cache", join(repo, "real_alias"));
      const skipped = ["ignored_alias", "ignored_out", "ignored_loose", "ignored_forced"];

      const prepared = await prepareWorktreeSeed(repo, { paths: [...skipped, "real_alias", "vendor-cache"], sourceRoot: repo }, "readonly");
      expect(prepared.paths).toEqual(["real_alias", "vendor-cache"]);
      const prepareWarnings = prepared.warnings.join("\n");
      expect(prepareWarnings).toContain('resolves to "tracked_dir", which is not ignored by Git');
      expect(prepareWarnings).toContain('resolves to "forced_dir", which is not ignored by Git');
      expect(prepareWarnings).toContain("outside the seed root");
      expect(prepareWarnings).toContain("not ignored by Git");
      for (const path of skipped) expect(prepareWarnings).toContain(JSON.stringify(path));

      // A caller-supplied PreparedSeed is verified again where it is seeded: the paths below were never checked by prepare.
      const { worktree, warnings } = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, jobId: "seed-alias", mode: "readonly", worktreesDir, locksDir,
        preparedSeed: { sourceRoot: repo, paths: [...skipped, "vendor-cache"], symlinkAllowed: true, warnings: [] },
      });
      for (const path of skipped) {
        await expect(lstat(join(worktree.path, path))).rejects.toThrow();
        expect(warnings.join("\n")).toContain(JSON.stringify(path));
      }
      await expect(readWorktreeManifest(worktree.path, "seed-alias")).resolves.toMatchObject({ seededPaths: ["vendor-cache"] });
      expect(await readFile(join(worktree.path, "tracked_dir", "file.txt"), "utf8")).toBe("tracked content\n");
    });

    it("never deletes a destination another process created while a seed was being copied (M6)", async () => {
      const source = join(root, "seed-source");
      await mkdir(join(source, "pkg"), { recursive: true });
      await writeFile(join(source, "pkg", "dep.js"), "dep\n");
      for (const kind of ["directory", "file"] as const) {
        const destination = join(root, `raced-${kind}`);
        if (kind === "directory") {
          await mkdir(destination);
          await writeFile(join(destination, "other-process.txt"), "created concurrently\n");
        } else {
          await writeFile(destination, "created concurrently\n");
        }
        const outcome = await reflinkCopy(source, destination);
        expect(outcome).not.toBe("copied");
        expect(await readFile(kind === "directory" ? join(destination, "other-process.txt") : destination, "utf8"))
          .toBe("created concurrently\n");
        // Nothing the copy started is left behind either.
        expect((await readdir(root)).filter((name) => name.includes(".orch-seed-"))).toEqual([]);
      }
    });

    it("never replaces an empty directory another process created right before the copy is published (M6)", async () => {
      const source = join(root, "seed-source-race");
      await mkdir(join(source, "pkg"), { recursive: true });
      await writeFile(join(source, "pkg", "dep.js"), "dep\n");
      // A plain copy stands in for the clone, so publishing is exercised on file systems without reflinks too.
      fsHooks.cp = (actual, from, to, options) => actual(from, to, { ...options, mode: 0 });

      const free = join(root, "free-destination");
      expect(await reflinkCopy(source, free)).toBe("copied");
      expect(await readFile(join(free, "pkg", "dep.js"), "utf8")).toBe("dep\n");

      const destination = join(root, "raced-empty");
      let foreign: { ino: number; dev: number } | undefined;
      fsHooks.mkdir = async (actual, path, ...rest) => {
        // Another process wins the name right before the copy claims it.
        if (path === destination) { await actual(path); foreign = await lstat(path); }
        return actual(path, ...rest);
      };
      const outcome = await reflinkCopy(source, destination);
      expect(outcome).toBeInstanceOf(Error);
      const now = await lstat(destination);
      expect({ ino: now.ino, dev: now.dev }).toEqual({ ino: foreign!.ino, dev: foreign!.dev });
      expect(await readdir(destination)).toEqual([]);
      expect((await readdir(root)).filter((name) => name.includes(".orch-seed-"))).toEqual([]);
    });

    it("skips a seed path another process created while the symlink was being made, without rolling the worktree back (M6)", async () => {
      fsHooks.cp = async () => { throw Object.assign(new Error("no reflink"), { code: "ENOTSUP" }); };
      fsHooks.symlink = async (actual, target, path) => {
        await writeFile(path, "created by another process\n");
        return actual(target, path);
      };
      const { worktree, warnings } = await seededWorktree("seed-eexist", "readonly", ["vendor-cache"]);
      expect(warnings.join("\n")).toContain("created by another process");
      expect(await readFile(join(worktree.path, "vendor-cache"), "utf8")).toBe("created by another process\n");
      expect(await readFile(join(worktree.path, "alpha.txt"), "utf8")).toBe("base alpha\n");
      expect((await readWorktreeManifest(worktree.path, "seed-eexist"))?.seededPaths).toBeUndefined();
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(worktree.path);
    });

    it.skipIf(process.platform === "win32")("copies the place a seed alias was verified to resolve to, even if the link changes afterwards (M7)", async () => {
      await mkdir(join(repo, "tracked_dir"));
      await writeFile(join(repo, "tracked_dir", "file.txt"), "tracked content\n");
      await writeFile(join(repo, ".gitignore"), "*.ignored\nnode_modules\n.env\nvendor-cache\nreal_alias\n");
      git(repo, "add", ".gitignore", "tracked_dir");
      git(repo, "commit", "--no-gpg-sign", "-qm", "tracked directory");
      const alias = join(repo, "real_alias");
      await symlink("vendor-cache", alias);
      let resolutions = 0;
      fsHooks.realpath = async (actual, path, ...rest) => {
        // A second resolution of the alias would see it pointing at the tracked directory.
        if (path === alias && ++resolutions === 2) {
          await rm(alias);
          await symlink("tracked_dir", alias);
        }
        return actual(path, ...rest);
      };
      const { worktree } = await createWorktree({
        realCwd: repo, gitTopLevel: repo, gitCommonDir, jobId: "seed-swap", mode: "readonly", worktreesDir, locksDir,
        preparedSeed: { sourceRoot: repo, paths: ["real_alias"], symlinkAllowed: true, warnings: [] },
      });
      expect(resolutions).toBe(1);
      expect(await readFile(join(worktree.path, "real_alias", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
      await expect(lstat(join(worktree.path, "real_alias", "file.txt"))).rejects.toThrow();
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "puts a nested seeded dependency back although Git already deleted its emptied parent directory (M8)",
      async () => {
        await mkdir(join(repo, "tracked-dir"));
        await writeFile(join(repo, "tracked-dir", "file.txt"), "tracked\n");
        git(repo, "add", "tracked-dir");
        git(repo, "commit", "--no-gpg-sign", "-qm", "tracked directory");
        await mkdir(join(repo, "packages", "app", "node_modules"), { recursive: true });
        await writeFile(join(repo, "packages", "app", "node_modules", "dep.js"), "nested dependency\n");
        const { worktree } = await seededWorktree("seed-nested", "readonly", ["packages/app/node_modules"]);
        const nested = join(worktree.path, "packages", "app", "node_modules");
        expect(await readFile(join(nested, "dep.js"), "utf8")).toBe("nested dependency\n");
        fsHooks.rename = async (actual, from, to) => {
          const result = await actual(from, to);
          // What Git's partial removal leaves behind: the directories the stash emptied are gone before it is put back.
          if (String(to).includes("seed-removal-")) await rm(join(worktree.path, "packages"), { recursive: true, force: true });
          return result;
        };
        const locked = join(worktree.path, "tracked-dir");
        await chmod(locked, 0o555); // Git cannot delete the file inside, so `git worktree remove` fails half-way.
        try {
          const outcome = await removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir });
          expect(outcome.removed).toBe(false);
          expect(await readFile(join(nested, "dep.js"), "utf8")).toBe("nested dependency\n");
          expect((await readdir(join(dirname(worktree.path), ".metadata", "seed-nested"))).filter((name) => name.startsWith("seed-removal-"))).toEqual([]);
        } finally {
          await chmod(locked, 0o755);
        }
      },
    );

    it.skipIf(process.platform === "win32")("keeps seeded dependencies when a clean Git-locked worktree is not removed (M8)", async () => {
      const { worktree } = await seededWorktree("seed-locked", "readonly", ["vendor-cache"]);
      git(repo, "worktree", "lock", "--reason", "held by a test", worktree.path);
      await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir }))
        .resolves.toMatchObject({ removed: false, reason: expect.stringMatching(/locked.*held by a test/) });
      expect(await readFile(join(worktree.path, "vendor-cache", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
      await expect(readWorktreeManifest(worktree.path, "seed-locked")).resolves.toMatchObject({ seededPaths: ["vendor-cache"] });

      git(repo, "worktree", "unlock", worktree.path);
      await expect(removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir })).resolves.toEqual({ removed: true });
      expect(await readFile(join(repo, "vendor-cache", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "puts seeded dependencies back when Git refuses the removal after the checks passed (M8)",
      async () => {
        await mkdir(join(repo, "tracked-dir"));
        await writeFile(join(repo, "tracked-dir", "file.txt"), "tracked\n");
        git(repo, "add", "tracked-dir");
        git(repo, "commit", "--no-gpg-sign", "-qm", "tracked directory");
        const { worktree } = await seededWorktree("seed-refused", "readonly", ["vendor-cache"]);
        const locked = join(worktree.path, "tracked-dir");
        await chmod(locked, 0o555); // Git cannot delete the file inside, so `git worktree remove` fails half-way.
        try {
          const outcome = await removeWorktree(worktree, { gitCommonDir, worktreesDir, locksDir });
          expect(outcome.removed).toBe(false);
          expect(await readFile(join(worktree.path, "vendor-cache", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
          expect((await readdir(join(dirname(worktree.path), ".metadata", "seed-refused"))).filter((name) => name.startsWith("seed-removal-"))).toEqual([]);
        } finally {
          await chmod(locked, 0o755);
        }
      },
    );
  });

  describe("refs, registry and CLI cleanup (M9, M10, R1)", () => {
    const COMMITTER_OLD = { GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z" };

    function oldCommit(): string {
      return execFileSync("git", ["-c", "user.name=Orch Test", "-c", "user.email=orch@example.invalid", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "old"], {
        cwd: repo, encoding: "utf8", env: { ...isolatedGitEnvironment(), ...COMMITTER_OLD }, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    }

    async function configFor(name: string, toml: string): Promise<ConfigManager> {
      const userPath = join(root, `${name}.toml`);
      await writeFile(userPath, toml);
      return new ConfigManager({ userPath });
    }

    async function runClean(configManager: ConfigManager) {
      const out: string[] = [];
      const code = await runWorktreesCommand(["clean", "--json"], {
        runsDir: join(root, "runs"), worktreesDir, locksDir, configManager, stdout: (text) => { out.push(text); },
      });
      expect(code).toBe(0);
      return JSON.parse(out.join("")) as { pruned_refs?: Array<{ ref: string }> };
    }

    it("honors the configured run_retention_days in `worktrees clean`, 0 disabling ref pruning (M9)", async () => {
      git(repo, "update-ref", "refs/orch/undo/ancient", oldCommit());
      await registerOrchRefRepository(gitCommonDir, { locksDir });

      const disabled = await runClean(await configFor("retention-zero", "[defaults]\nrun_retention_days = 0\n"));
      expect(disabled.pruned_refs).toBeUndefined();
      expect(orchRefs()).toEqual(["refs/orch/undo/ancient"]);

      const enabled = await runClean(await configFor("retention-three", "[defaults]\nrun_retention_days = 3\n"));
      expect(enabled.pruned_refs?.map(({ ref }) => ref)).toEqual(["refs/orch/undo/ancient"]);
      expect(orchRefs()).toEqual([]);
    });

    const entryOf = (path: string, registeredAt: string, padding = ""): Record<string, string> => ({
      git_common_dir: path, registered_at: registeredAt, ...(padding && { padding }),
    });
    const MAX_REGISTRY_BYTES = 1024 * 1024;

    async function writeRegistry(entries: Array<Record<string, string>>): Promise<void> {
      const path = orchRefRegistryPath(locksDir);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify({ version: 1, repositories: entries }));
    }

    it.skipIf(process.platform === "win32")("never evicts a repository that still holds refs when the registry is full (M10)", async () => {
      git(repo, "update-ref", "refs/orch/undo/live", git(repo, "rev-parse", "HEAD"));
      const now = Date.now();
      const stale = Array.from({ length: 1000 }, (_, index) => entryOf(join(root, `gone-${index}`), new Date(now - index * 1000).toISOString()));
      // The repository with the live ref is the OLDEST entry: a plain cut-off at 1000 entries would drop exactly it.
      await writeRegistry([...stale, entryOf(await realpath(gitCommonDir), new Date(0).toISOString())]);
      const other = join(root, "other");
      await mkdir(other);
      git(other, "init", "-q", "--template=");
      await registerOrchRefRepository(join(other, ".git"), { locksDir });

      const registered = await listOrchRefRepositories({ locksDir });
      expect(registered.length).toBeLessThanOrEqual(1000);
      expect(registered[0]).toBe(await realpath(join(other, ".git")));
      expect(registered).toContain(await realpath(gitCommonDir));
      expect(registered).not.toContain(join(root, "gone-999"));
    });

    it("never evicts a repository registered moments ago to make room for a concurrent registration (M10)", async () => {
      const dirs = [await realpath(gitCommonDir)];
      for (const name of ["other-a", "other-b"]) {
        const other = join(root, name);
        await mkdir(other);
        git(other, "init", "-q", "--template=");
        dirs.push(await realpath(join(other, ".git")));
      }
      // Three repositories, room for two, none holding a ref yet: each one's undo ref is still to be published.
      const results = await Promise.allSettled(dirs.map((dir) => registerOrchRefRepository(dir, { locksDir, maxRepositories: 2 })));
      expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
      const refused = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      expect(String(refused?.reason)).toMatch(/registry is full/);
      const registered = await listOrchRefRepositories({ locksDir });
      expect(registered).toHaveLength(2);
      for (const [index, dir] of dirs.entries()) expect(registered.includes(dir)).toBe(results[index].status === "fulfilled");
    });

    it.skipIf(process.platform === "win32")("never writes a registry larger than the reader accepts (M10)", async () => {
      const size = (entries: unknown[]) => Buffer.byteLength(JSON.stringify({ version: 1, repositories: entries }));
      const entries: Array<Record<string, string>> = [];
      const filler = "x".repeat(1_100); // Few enough entries that only the byte limit, not the entry count, can be exceeded.
      while (size([...entries, entryOf(join(root, `gone-${entries.length}`), "2026-01-01T00:00:00.000Z", filler)]) <= MAX_REGISTRY_BYTES - 2_000) {
        entries.push(entryOf(join(root, `gone-${entries.length}`), "2026-01-01T00:00:00.000Z", filler));
      }
      // Pad the newest entry until the registry is exactly at the reader's limit: any further entry overflows it.
      const padded = entryOf(join(root, "gone-padded"), "2026-01-01T00:00:00.000Z");
      padded.padding = "p".repeat(MAX_REGISTRY_BYTES - size([padded, ...entries]) - `,"padding":""`.length);
      await writeRegistry([padded, ...entries]);
      expect(size([padded, ...entries])).toBe(MAX_REGISTRY_BYTES);
      expect(entries.length).toBeLessThan(900);
      expect(await listOrchRefRepositories({ locksDir })).toHaveLength(entries.length + 1);

      await registerOrchRefRepository(gitCommonDir, { locksDir });
      expect((await stat(orchRefRegistryPath(locksDir))).size).toBeLessThanOrEqual(MAX_REGISTRY_BYTES);
      const registered = await listOrchRefRepositories({ locksDir });
      expect(registered[0]).toBe(await realpath(gitCommonDir));
      expect(registered.length).toBeLessThanOrEqual(entries.length + 1);
    });

    it("never lists, deletes or follows a symbolic ref under refs/orch (R1)", async () => {
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "branch", "victim");
      git(repo, "symbolic-ref", "refs/orch/undo/evil", "refs/heads/victim");
      git(repo, "update-ref", "refs/orch/undo/real", oldCommit());

      expect((await listOrchRefs(gitCommonDir)).map(({ ref }) => ref)).toEqual(["refs/orch/undo/real"]);
      expect(await pruneOrchRefs({ gitCommonDir, retentionDays: 7, locksDir })).toEqual(["refs/orch/undo/real"]);
      expect(git(repo, "rev-parse", "refs/heads/victim")).toBe(head);

      // Even a direct delete of the symbolic ref removes the ref itself, never the branch behind it.
      await deleteOrchRef(gitCommonDir, "refs/orch/undo/evil", head).catch(() => undefined);
      expect(git(repo, "rev-parse", "refs/heads/victim")).toBe(head);

      // A snapshot never creates the branch a symbolic ref at its name points to.
      git(repo, "symbolic-ref", "refs/orch/snapshots/evil-snapshot", "refs/heads/ghost-snapshot");
      await writeFile(join(repo, "alpha.txt"), "WIP alpha\n");
      const result = await snapshotTree(repo, { locksDir, snapshotId: "evil-snapshot" }).catch(() => undefined);
      expect(result).toBeDefined();
      expect(() => git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/ghost-snapshot")).toThrow();
      expect(git(repo, "rev-parse", "refs/heads/victim")).toBe(head);
    });
  });
});
