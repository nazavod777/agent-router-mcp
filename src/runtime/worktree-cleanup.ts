import { realpath } from "node:fs/promises";
import { getLocksDir } from "../config/paths.js";
import { createSecretRedactor } from "../logging.js";
import { inspectWorktrees, type TelemetryOptions } from "./telemetry.js";
import {
  deleteOrchRef, listOrchRefRepositories, listOrchRefs, listWorktreeManifests, removeWorktree, SNAPSHOT_REF_PREFIX,
  unregisterOrchRefRepositories, withRepoLock,
} from "./worktree.js";

const MAX_REASON_CHARS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The schema default of `defaults.run_retention_days`, used when the caller passes none. */
const DEFAULT_RETENTION_DAYS = 7;

export interface CleanWorktreesResult {
  inspected: number;
  /** With `dryRun`: the worktrees that would be removed. */
  removed: Array<{ job_id: string; path: string }>;
  skipped: Array<{ job_id: string; path: string; reason: string }>;
  dry_run: boolean;
  /** Expired snapshot and undo refs deleted (with `dryRun`: that would be deleted); present only when there are some. */
  pruned_refs?: Array<{ git_common_dir: string; ref: string }>;
  /** Repositories whose refs could not be pruned; present only when there are some. */
  ref_errors?: string[];
}

export interface PruneOrchRefsOptions {
  gitCommonDir: string;
  /**
   * `defaults.run_retention_days`: a ref whose commit is younger than this is never deleted. 0 (or less) disables
   * age-based cleanup, as it does for run directories: nothing is deleted.
   */
  retentionDays?: number;
  /** Clock override (epoch milliseconds). */
  now?: number;
  dryRun?: boolean;
  locksDir?: string;
  /** Snapshot refs still named by a worktree manifest; they are kept whatever their age. */
  keepRefs?: ReadonlySet<string>;
}

interface PruneOutcome {
  pruned: string[];
  /** Orchestrator refs left in the repository afterwards; undefined when retention is disabled or in a dry run. */
  remaining?: number;
}

function retentionDaysOf(retentionDays: number | undefined): number {
  return retentionDays ?? DEFAULT_RETENTION_DAYS;
}

async function pruneRepositoryRefs(opts: PruneOrchRefsOptions): Promise<PruneOutcome> {
  const retentionDays = retentionDaysOf(opts.retentionDays);
  if (!(retentionDays > 0)) return { pruned: [] };
  const cutoff = (opts.now ?? Date.now()) - retentionDays * DAY_MS;
  const commonDir = await realpath(opts.gitCommonDir);
  return withRepoLock(commonDir, opts.locksDir ?? getLocksDir(), async () => {
    const pruned: string[] = [];
    const refs = await listOrchRefs(commonDir);
    for (const entry of refs) {
      if (entry.committedAt >= cutoff) continue;
      if (entry.ref.startsWith(SNAPSHOT_REF_PREFIX) && opts.keepRefs?.has(entry.ref)) continue;
      if (!opts.dryRun) await deleteOrchRef(commonDir, entry.ref, entry.commit);
      pruned.push(entry.ref);
    }
    return { pruned, ...(!opts.dryRun && { remaining: refs.length - pruned.length }) };
  });
}

/**
 * Deletes expired `refs/orch/snapshots/*` (once no worktree still starts from them) and `refs/orch/undo/*` refs whose
 * commit is older than `retentionDays`; `retentionDays` 0 disables this. Each deletion is atomic
 * (`git update-ref -d <ref> <expected>`), so a ref moved meanwhile survives. Runs under the repository lock.
 */
export async function pruneOrchRefs(opts: PruneOrchRefsOptions): Promise<string[]> {
  return (await pruneRepositoryRefs(opts)).pruned;
}

/**
 * Removes inactive worktrees; captured, unintegrated results and unknown job states require `force`. Afterwards the
 * expired snapshot and undo refs of every repository seen, passed or registered (see `registerOrchRefRepository`) are
 * pruned (see `pruneOrchRefs`).
 */
export async function cleanWorktrees(
  opts: TelemetryOptions & { force?: boolean; dryRun?: boolean; retentionDays?: number; gitCommonDirs?: readonly string[] } = {},
): Promise<CleanWorktreesResult> {
  const redact = createSecretRedactor();
  const inspected = await inspectWorktrees(opts);
  const result: CleanWorktreesResult = { inspected: inspected.length, removed: [], skipped: [], dry_run: opts.dryRun === true };
  for (const { manifest, integrated, disposition, reason } of inspected) {
    const entry = { job_id: manifest.jobId, path: redact(manifest.path) };
    if (disposition === "active" || (disposition === "needs_force" && !opts.force)) {
      const suffix = disposition === "active" ? "." : "; use force to discard it.";
      result.skipped.push({ ...entry, reason: redact(`Not removed: ${reason}${suffix}`) });
    } else if (opts.dryRun) {
      result.removed.push(entry);
    } else {
      const outcome = await removeWorktree(
        { path: manifest.path, branch: manifest.branch, base_commit: manifest.baseCommit },
        {
          gitCommonDir: manifest.gitCommonDir,
          worktreesDir: opts.worktreesDir,
          locksDir: opts.locksDir,
          force: Boolean(opts.force),
          allowCapturedCommit: integrated,
          // Re-checked under the repository lock: a capture since the inspection keeps the checkout.
          ...(integrated && manifest.resultCommit ? { integratedCommit: manifest.resultCommit } : {}),
        },
      );
      if (outcome.removed) {
        result.removed.push(entry);
      } else {
        const message = redact(outcome.reason ?? "Removal was refused.");
        result.skipped.push({ ...entry, reason: clip(message) });
      }
    }
  }
  await pruneExpiredRefs(opts, [...inspected.map(({ manifest }) => manifest.gitCommonDir), ...(opts.gitCommonDirs ?? [])], result);
  return result;
}

/**
 * Prunes the expired refs of every repository in the undo-ref registry: the automatic retention pass, which needs no
 * worktree manifest and no in-memory state, so it also covers repositories seen only before a restart.
 */
export async function pruneRegisteredOrchRefs(
  opts: Pick<TelemetryOptions, "worktreesDir" | "locksDir" | "now"> & { retentionDays?: number; dryRun?: boolean } = {},
): Promise<Pick<CleanWorktreesResult, "pruned_refs" | "ref_errors">> {
  const result: CleanWorktreesResult = { inspected: 0, removed: [], skipped: [], dry_run: opts.dryRun === true };
  await pruneExpiredRefs(opts, [], result);
  return {
    ...(result.pruned_refs !== undefined && { pruned_refs: result.pruned_refs }),
    ...(result.ref_errors !== undefined && { ref_errors: result.ref_errors }),
  };
}

function clip(message: string): string {
  return message.length <= MAX_REASON_CHARS ? message : `${message.slice(0, MAX_REASON_CHARS - 1)}…`;
}

async function pruneExpiredRefs(
  opts: Pick<TelemetryOptions, "worktreesDir" | "locksDir" | "now"> & { dryRun?: boolean; retentionDays?: number },
  seenDirs: readonly string[], result: CleanWorktreesResult,
): Promise<void> {
  if (!(retentionDaysOf(opts.retentionDays) > 0)) return;
  const redact = createSecretRedactor();
  const startedAt = Date.now();
  let registered: string[] = [];
  try {
    registered = await listOrchRefRepositories({ locksDir: opts.locksDir });
  } catch (error) {
    (result.ref_errors ??= []).push(clip(redact(error instanceof Error ? error.message : String(error))));
  }
  const commonDirs = [...new Set([...seenDirs, ...registered])];
  if (commonDirs.length === 0) return;
  const registeredSet = new Set(registered);
  const done: string[] = [];
  // Snapshot refs a remaining worktree (in a dry run: any listed worktree) still starts from are kept.
  const keepRefs = new Set((await listWorktreeManifests(opts.worktreesDir)).flatMap(({ snapshot }) => snapshot?.ref ? [snapshot.ref] : []));
  for (const gitCommonDir of commonDirs) {
    try {
      const { pruned, remaining } = await pruneRepositoryRefs({
        gitCommonDir, retentionDays: opts.retentionDays, now: opts.now, dryRun: opts.dryRun, locksDir: opts.locksDir, keepRefs,
      });
      for (const ref of pruned) (result.pruned_refs ??= []).push({ git_common_dir: redact(gitCommonDir), ref });
      if (remaining === 0 && registeredSet.has(gitCommonDir)) done.push(gitCommonDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        if (registeredSet.has(gitCommonDir)) done.push(gitCommonDir); // The repository itself is gone.
        continue;
      }
      (result.ref_errors ??= []).push(clip(redact(`${gitCommonDir}: ${error instanceof Error ? error.message : String(error)}`)));
    }
  }
  if (opts.dryRun || done.length === 0) return;
  try {
    await unregisterOrchRefRepositories(done, startedAt, { locksDir: opts.locksDir });
  } catch (error) {
    (result.ref_errors ??= []).push(clip(redact(error instanceof Error ? error.message : String(error))));
  }
}
