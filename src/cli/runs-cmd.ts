import { parseArgs } from "node:util";
import { ConfigManager } from "../config/resolver.js";
import { redactSecrets } from "../logging.js";
import {
  collectPlans, collectRuns, collectStats, collectWorktrees,
  type TelemetryBreakdownRow, type TelemetryPlanItem, type TelemetryRunItem, type TelemetryStats, type TelemetryWorktreeEntry,
} from "../runtime/telemetry.js";
import { cleanWorktrees } from "../runtime/worktree-cleanup.js";
import { CLI_NAME } from "./name.js";
import { formatTable } from "./table.js";

const DEFAULT_RUN_LIMIT = 20;
const MAX_LIMIT = 1_000;
const DEFAULT_STATS_DAYS = 7;
const MAX_STATS_DAYS = 36_500;
const SHORT_ID_LENGTH = 8;
const MAX_MODEL_COLUMN = 28;
const NONE = "-";

const RUNS_USAGE = `Usage: ${CLI_NAME} runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]

Lists recent runs, newest first (default --limit ${DEFAULT_RUN_LIMIT}); --plans lists plan summaries instead.
  --plan <id>   only runs that belong to this plan
  --active      only queued or running runs
  --plans       plan DAG summaries (waves, progress, unintegrated work, cost)
  --json        structured output with full job IDs`;

const STATS_USAGE = `Usage: ${CLI_NAME} stats [--days <N>] [--json]

Totals and breakdowns by harness, model and role (default --days ${DEFAULT_STATS_DAYS}; --days 0 means all time).`;

const WORKTREES_USAGE = `Usage: ${CLI_NAME} worktrees [list|clean] [--force] [--dry-run] [--json]

  list       show worktrees and whether \`clean\` may remove them (default)
  clean      remove worktrees of finished jobs; never touches queued or running jobs
  --dry-run  with clean: show what would be removed, remove nothing
  --force    with clean: also discard worktrees holding captured work that was not integrated`;

/** Everything a command touches from outside, injectable so tests run against temporary directories. */
export interface RunsCommandDeps {
  runsDir?: string;
  worktreesDir?: string;
  locksDir?: string;
  /** Clock override (epoch milliseconds). */
  now?: number;
  /** Source of `defaults.run_retention_days` for `worktrees clean`; the user's configuration by default. */
  configManager?: ConfigManager;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface Output {
  out: (text: string) => void;
  err: (text: string) => void;
}

function outputOf(deps: RunsCommandDeps): Output {
  return {
    out: deps.stdout ?? ((text) => console.log(text)),
    err: deps.stderr ?? ((text) => { process.stderr.write(`${text}\n`); }),
  };
}

/** Runs a command body; an invalid argument or a failure becomes a one-line error and exit code 1. */
async function guarded(deps: RunsCommandDeps, body: (io: Output) => Promise<number>): Promise<number> {
  const io = outputOf(deps);
  try {
    return await body(io);
  } catch (error) {
    io.err(`${CLI_NAME}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}

function parseBoundedInteger(value: string | undefined, flag: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function printJson(io: Output, value: unknown): void {
  io.out(JSON.stringify(value, null, 2));
}

// ---------------------------------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------------------------------

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return NONE;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function formatCost(usd: number | undefined): string {
  if (usd === undefined) return NONE;
  return `$${usd.toFixed(usd > 0 && usd < 0.01 ? 4 : 2)}`;
}

function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function runBadges(run: TelemetryRunItem): string {
  const badges: string[] = [];
  if (run.contract && run.contract !== "valid") badges.push(`contract:${run.contract}`);
  else if (run.contract === "valid") badges.push("contract:ok");
  if (run.stall_signal) badges.push(`stall:${run.stall_signal.pattern}`);
  if (run.verification) badges.push(`verify:${run.verification.status}`);
  if (run.worktree?.integrated === true) badges.push("integrated");
  else if (run.worktree?.result_commit) badges.push("unintegrated");
  return badges.length > 0 ? badges.join(",") : NONE;
}

function formatRuns(runs: readonly TelemetryRunItem[]): string {
  if (runs.length === 0) return "No runs found.";
  return formatTable(
    ["JOB", "STATUS", "HARNESS/MODEL", "ROLE", "DURATION", "COST", "BADGES", "PLAN"],
    runs.map((run) => [
      run.job_id.slice(0, SHORT_ID_LENGTH), run.status, shorten(`${run.harness}/${run.model}`, MAX_MODEL_COLUMN), run.role ?? NONE,
      formatDuration(run.duration_ms), formatCost(run.usage?.cost_usd), runBadges(run),
      run.plan_id ? `${run.plan_id.slice(0, SHORT_ID_LENGTH)}${run.subtask_id ? `:${run.subtask_id}` : ""}` : NONE,
    ]),
  );
}

function formatPlans(plans: readonly TelemetryPlanItem[]): string {
  if (plans.length === 0) return "No plans found.";
  return formatTable(
    ["PLAN", "WORKFLOW", "WAVES", "PROGRESS", "RUNNING", "FAILED", "UNINTEGRATED", "UNVERIFIED", "COST"],
    plans.map((plan) => [
      plan.plan_id, plan.workflow_kind ?? NONE, String(plan.waves.length), `${plan.completed_nodes}/${plan.total_nodes}`,
      String(plan.running_nodes), String(plan.failed_nodes), String(plan.unintegrated_count), String(plan.unverified_count),
      formatCost(plan.total_cost_usd),
    ]),
  );
}

function formatBreakdown(title: string, rows: readonly TelemetryBreakdownRow[]): string {
  if (rows.length === 0) return `${title}\n  (none)`;
  const table = formatTable(
    ["KEY", "RUNS", "OK", "FAIL", "TIMEOUT", "CANCEL", "STALLS", "TOKENS IN/OUT", "COST", "AVG TIME"],
    rows.map((row) => [
      shorten(row.key, MAX_MODEL_COLUMN), String(row.runs), String(row.completed), String(row.failed), String(row.timed_out),
      String(row.cancelled), String(row.stalls), `${formatCount(row.input_tokens)}/${formatCount(row.output_tokens)}`,
      formatCost(row.cost_usd), formatDuration(row.avg_duration_ms),
    ]),
  );
  return `${title}\n${table.split("\n").map((line) => `  ${line}`).join("\n")}`;
}

export function formatStats(stats: TelemetryStats): string {
  const { totals } = stats;
  const finished = totals.completed + totals.failed + totals.timed_out + totals.cancelled;
  const successRate = finished > 0 ? `${((totals.completed / finished) * 100).toFixed(1)}%` : "n/a";
  const window = stats.window_days === null ? "all time" : `last ${stats.window_days} day(s)`;
  const lines = [
    `Window: ${window}`,
    `Runs: ${totals.runs} (${totals.active} active, ${totals.completed} completed, ${totals.failed} failed, ` +
      `${totals.timed_out} timed out, ${totals.cancelled} cancelled)`,
    `Success rate: ${successRate} of ${finished} finished`,
    `Stalls: ${totals.stalls}   Plans: ${totals.plans}`,
    `Tokens: ${formatCount(totals.input_tokens)} in (${formatCount(totals.cached_input_tokens)} cached), ` +
      `${formatCount(totals.output_tokens)} out`,
    `Cost: ${formatCost(totals.cost_usd)}   Total run time: ${formatDuration(totals.total_duration_ms)}`,
  ];
  if (stats.truncated) lines.push(`Note: only the newest ${stats.runs_scanned} stored runs were read.`);
  return [
    lines.join("\n"), formatBreakdown("By harness", stats.by_harness), formatBreakdown("By model", stats.by_model),
    formatBreakdown("By role", stats.by_role),
  ].join("\n\n");
}

function formatWorktrees(entries: readonly TelemetryWorktreeEntry[]): string {
  if (entries.length === 0) return "No worktrees found.";
  return formatTable(
    ["JOB", "JOB STATUS", "ON DISK", "INTEGRATED", "CLEANABLE", "PATH"],
    entries.map((entry) => [
      entry.job_id.slice(0, SHORT_ID_LENGTH), entry.job_status ?? "unknown", entry.exists_on_disk ? "yes" : "no",
      entry.integrated === undefined ? NONE : entry.integrated ? "yes" : "no",
      entry.cleanable ? "yes" : `no (${entry.blocked_reason ?? "blocked"})`, entry.path,
    ]),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------

/** `agrmcp runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]`; returns the process exit code. */
export async function runRunsCommand(args: string[], deps: RunsCommandDeps = {}): Promise<number> {
  return guarded(deps, async (io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        plan: { type: "string" },
        active: { type: "boolean" },
        plans: { type: "boolean" },
        limit: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      io.out(RUNS_USAGE);
      return 0;
    }
    if (positionals.length > 0) throw new Error(`Unexpected argument ${JSON.stringify(positionals[0])}. See ${CLI_NAME} runs --help.`);
    if (values.plans && (values.plan !== undefined || values.active)) throw new Error("--plans cannot be combined with --plan or --active.");
    const limit = parseBoundedInteger(values.limit, "--limit", 1, MAX_LIMIT, DEFAULT_RUN_LIMIT);

    if (values.plans) {
      const plans = await collectPlans({ runsDir: deps.runsDir, limit });
      if (values.json) printJson(io, { plans });
      else io.out(formatPlans(plans));
      return 0;
    }
    const runs = await collectRuns({ runsDir: deps.runsDir, planId: values.plan, activeOnly: values.active, limit });
    if (values.json) printJson(io, { runs });
    else io.out(formatRuns(runs));
    return 0;
  });
}

/** `agrmcp stats [--days <N>] [--json]`; returns the process exit code. */
export async function runStatsCommand(args: string[], deps: RunsCommandDeps = {}): Promise<number> {
  return guarded(deps, async (io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { days: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      io.out(STATS_USAGE);
      return 0;
    }
    if (positionals.length > 0) throw new Error(`Unexpected argument ${JSON.stringify(positionals[0])}. See ${CLI_NAME} stats --help.`);
    const days = parseBoundedInteger(values.days, "--days", 0, MAX_STATS_DAYS, DEFAULT_STATS_DAYS);
    const stats = await collectStats({ runsDir: deps.runsDir, days, now: deps.now });
    if (values.json) printJson(io, stats);
    else io.out(formatStats(stats));
    return 0;
  });
}

/** `agrmcp worktrees [list|clean] [--force] [--dry-run] [--json]`; returns the process exit code. */
export async function runWorktreesCommand(args: string[], deps: RunsCommandDeps = {}): Promise<number> {
  return guarded(deps, async (io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      io.out(WORKTREES_USAGE);
      return 0;
    }
    const [action = "list", ...extra] = positionals;
    if ((action !== "list" && action !== "clean") || extra.length > 0) {
      throw new Error(`Unknown worktrees action ${JSON.stringify(positionals.join(" "))}. See ${CLI_NAME} worktrees --help.`);
    }
    if (action === "list" && (values.force || values["dry-run"])) throw new Error("--force and --dry-run apply to clean only.");
    const paths = { runsDir: deps.runsDir, worktreesDir: deps.worktreesDir, locksDir: deps.locksDir };

    if (action === "list") {
      const worktrees = await collectWorktrees(paths);
      if (values.json) printJson(io, { worktrees });
      else io.out(formatWorktrees(worktrees));
      return 0;
    }
    // M9: the expiry of snapshot and undo refs is the configured `defaults.run_retention_days` (0 disables it), not a built-in 7.
    // An unusable user config file means the real setting is unknown: nothing is expired then.
    const config = (deps.configManager ?? new ConfigManager()).reloadIfChanged();
    const retentionDays = config.cold_start_fallback ? 0 : config.defaults.run_retention_days;
    const result = await cleanWorktrees({ ...paths, force: values.force, dryRun: values["dry-run"], retentionDays });
    if (values.json) {
      printJson(io, result);
    } else {
      const verb = result.dry_run ? "Would remove" : "Removed";
      io.out(`Inspected ${result.inspected} worktree(s). ${verb} ${result.removed.length}, skipped ${result.skipped.length}.`);
      for (const entry of result.removed) io.out(`  ${verb.toLowerCase()}: ${entry.job_id}  ${entry.path}`);
      for (const entry of result.skipped) io.out(`  skipped: ${entry.job_id}  ${entry.reason}`);
    }
    return 0;
  });
}
