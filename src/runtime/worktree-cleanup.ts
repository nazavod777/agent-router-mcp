import { createSecretRedactor } from "../logging.js";
import { inspectWorktrees, type TelemetryOptions } from "./telemetry.js";
import { removeWorktree } from "./worktree.js";

const MAX_REASON_CHARS = 500;

export interface CleanWorktreesResult {
  inspected: number;
  /** With `dryRun`: the worktrees that would be removed. */
  removed: Array<{ job_id: string; path: string }>;
  skipped: Array<{ job_id: string; path: string; reason: string }>;
  dry_run: boolean;
}

/** Removes inactive worktrees; captured, unintegrated results and unknown job states require `force`. */
export async function cleanWorktrees(
  opts: TelemetryOptions & { force?: boolean; dryRun?: boolean } = {},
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
        result.skipped.push({ ...entry, reason: message.length <= MAX_REASON_CHARS ? message : `${message.slice(0, MAX_REASON_CHARS - 1)}…` });
      }
    }
  }
  return result;
}
