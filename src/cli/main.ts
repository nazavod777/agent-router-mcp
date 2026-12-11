#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getLocksDir, getStateDir } from "../config/paths.js";
import { logger, redactSecrets } from "../logging.js";
import { runStdioMcpServer } from "../mcp/server.js";
import {
  clearCheckoutQuarantine, listCheckoutQuarantines, QUARANTINE_FILE_NAME, type CheckoutQuarantineEntry,
} from "../runtime/checkout-quarantine.js";
import { validateCwd } from "../runtime/guard.js";
import { startSettingsUi } from "../settings-ui/server.js";
import { runConfigCommand } from "./config-cmd.js";
import { runDoctorCommand } from "./doctor.js";
import { runMcpCommand, runSetupCommand } from "./mcp-cmd.js";
import { CLI_NAME } from "./name.js";
import { runRunsCommand, runStatsCommand, runWorktreesCommand } from "./runs-cmd.js";
import { runSkillCommand } from "./skill-cmd.js";
import { runWaitCommand } from "./wait-cmd.js";

const HELP = `Usage: ${CLI_NAME} <command> [options]

  mcp                                      Start the stdio MCP server
  mcp install|status|uninstall [--target <cli>|all] [--dry-run] [--force] [--check] [--json]
                                           Register the MCP server in CLI configs (see ${CLI_NAME} mcp --help)
  setup [--target <cli>|all] [--dry-run] [--force] [--json]
                                           Register the MCP server and install the skill in one step
  settings [--no-open] [--port <number>]   Start the local settings UI
  doctor [--json]                          Check CLI availability and configuration
  config path|show|get|set|reset           Inspect or change configuration
  models discover [--harness <id>] [--offline] [--all] [--apply --select <key>|--all-new] [--json]
                                           Find models the installed CLIs offer and import them (see ${CLI_NAME} models --help)
  skill print|path|install [--target <cli>|all] [--dir <dir>]
                                           Read or install the orchestration skill
  wait --job <id> [--until any|all]        Wait for jobs to finish (see ${CLI_NAME} wait --help)
  runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]
  runs timeline <plan_id> [--limit <N>] [--json]
                                           List recent runs or plans, or one plan's decision timeline (see ${CLI_NAME} runs --help)
  stats [--days <N>] [--json]              Token, cost and outcome totals (default: last 7 days)
  worktrees [list|clean] [--force] [--dry-run] [--json]
                                           List or clean up job worktrees (see ${CLI_NAME} worktrees --help)
  worktrees quarantine [list|clear --cwd <path> [--expect-job <id>] [--force]] [--json]
                                           List or release quarantined checkouts (see ${CLI_NAME} worktrees quarantine --help)

Options: -h, --help, -v, --version`;

const QUARANTINE_USAGE = `Usage: ${CLI_NAME} worktrees quarantine [list] [--json] [--state-dir <path>]
       ${CLI_NAME} worktrees quarantine clear --cwd <path> [--expect-job <id>] [--force] [--json] [--state-dir <path>]

A checkout is quarantined when a job that wrote into it could not be confirmed stopped: its processes may still be editing
files there, so every shared write, continuation and integration apply into that checkout is refused (CHECKOUT_QUARANTINED)
until an operator releases it here. Nothing else releases it: not time, not a restart, not an MCP tool argument.

  list                show quarantined checkouts (default)
  clear               release the quarantine of the checkout that contains --cwd
  --cwd <path>        the quarantined checkout, or any directory inside it
  --expect-job <id>   clear only the entry of this job; fails when the checkout is quarantined by another job
  --force             clear even though the recorded process still looks alive (stop it first whenever you can)
  --state-dir <path>  state directory holding ${QUARANTINE_FILE_NAME} (default: the orchestrator state directory)

Before clearing, make sure no process of the named job is still running and review the checkout (git status, git diff).
Exit codes: 0 done, 1 nothing cleared or an error.`;

/** Output and state location of the quarantine command, injectable so tests run against temporary directories. */
export interface QuarantineCommandDeps {
  stateDir?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Liveness probe override for `clear`. */
  isProcessAlive?: (pid: number) => boolean;
}

function formatQuarantineEntry(entry: CheckoutQuarantineEntry): string {
  return `${entry.key}\n  job ${entry.job_id}${entry.pid !== undefined ? `, pid ${entry.pid}` : ""}, since ${entry.quarantined_at}` +
    `, ${entry.git ? "git checkout" : "plain directory"}\n  ${redactSecrets(entry.reason)}`;
}

/**
 * The key the runner quarantines a working directory under: its Git top level, or its real path outside Git. A directory that
 * no longer exists is matched by its absolute path, so an entry of a deleted checkout can still be released.
 */
async function quarantineKeyOf(cwd: string): Promise<string> {
  try {
    const validated = await validateCwd(cwd, []);
    return validated.gitTopLevel ?? validated.realCwd;
  } catch (error) {
    const absolute = resolve(cwd);
    if (existsSync(absolute)) throw error;
    return absolute;
  }
}

/**
 * `agrmcp worktrees quarantine [list|clear]`: the local operator's view of durable checkout quarantines and the only way to
 * release one. Returns the process exit code.
 */
export async function runQuarantineCommand(args: string[], deps: QuarantineCommandDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((text: string) => console.log(text));
  const err = deps.stderr ?? ((text: string) => { process.stderr.write(`${text}\n`); });
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        cwd: { type: "string" },
        "expect-job": { type: "string" },
        force: { type: "boolean" },
        json: { type: "boolean" },
        "state-dir": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      out(QUARANTINE_USAGE);
      return 0;
    }
    const [action = "list", ...extra] = positionals;
    if ((action !== "list" && action !== "clear") || extra.length > 0) {
      throw new Error(`Unknown quarantine action ${JSON.stringify(positionals.join(" "))}. See ${CLI_NAME} worktrees quarantine --help.`);
    }
    if (values["state-dir"] !== undefined && !values["state-dir"].trim()) throw new Error("--state-dir must not be empty.");
    const stateDir = resolve(values["state-dir"] ?? deps.stateDir ?? getStateDir());

    if (action === "list") {
      if (values.cwd !== undefined || values["expect-job"] !== undefined || values.force) {
        throw new Error("--cwd, --expect-job and --force apply to clear only.");
      }
      const quarantined = await listCheckoutQuarantines(stateDir);
      if (values.json) out(JSON.stringify({ state_dir: stateDir, quarantined }, null, 2));
      else out(quarantined.length === 0 ? "No quarantined checkouts." : quarantined.map(formatQuarantineEntry).join("\n"));
      return 0;
    }

    if (values.cwd === undefined || !values.cwd.trim()) throw new Error("clear needs --cwd <path> (the quarantined checkout).");
    const expectJobId = values["expect-job"];
    if (expectJobId !== undefined && !expectJobId.trim()) throw new Error("--expect-job must not be empty.");
    const key = await quarantineKeyOf(values.cwd);
    const result = await clearCheckoutQuarantine(stateDir, {
      key, expectJobId, force: values.force === true, isProcessAlive: deps.isProcessAlive,
    });
    const cleared = result.cleared.length > 0 && result.refused.length === 0;
    if (values.json) {
      out(JSON.stringify({ state_dir: stateDir, checkout_key: key, ...result }, null, 2));
      return cleared ? 0 : 1;
    }
    for (const entry of result.cleared) out(`Cleared quarantine of ${entry.key} (job ${entry.job_id}).`);
    for (const { entry } of result.refused) {
      err(`${CLI_NAME}: kept the quarantine of ${entry.key} (job ${entry.job_id}): process ${entry.pid} still looks alive. ` +
        "Stop it and retry, or pass --force.");
    }
    const others = result.remaining.filter((entry) => !result.refused.some((refused) => refused.entry === entry));
    if (result.cleared.length === 0 && result.refused.length === 0) {
      err(others.length > 0
        ? `${CLI_NAME}: ${key} is quarantined by job ${others.map((entry) => entry.job_id).join(", ")}, not by ${expectJobId}. Nothing cleared.`
        : `${CLI_NAME}: no quarantine entry for ${key}. See ${CLI_NAME} worktrees quarantine list.`);
    } else if (others.length > 0) {
      out(`Still quarantined by job ${others.map((entry) => entry.job_id).join(", ")}.`);
    }
    return cleared ? 0 : 1;
  } catch (error) {
    err(`${CLI_NAME}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}

async function runSettings(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { "no-open": { type: "boolean" }, port: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(`Usage: ${CLI_NAME} settings [--no-open] [--port <0-65535>]`);
    return;
  }
  let port: number | undefined;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65_535) {
      throw new Error("--port must be an integer between 0 and 65535.");
    }
  }

  const handle = await startSettingsUi({ port, openBrowser: !values["no-open"], lockDir: getLocksDir() });
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void handle.close().catch((error: unknown) => {
      logger.error("Could not close settings UI.", { message: error instanceof Error ? error.message : String(error) });
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  try {
    console.log(`Settings UI: ${handle.url}\nPress Ctrl+C to stop`);
    await handle.waitUntilClosed;
  } finally {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  }
}

/**
 * `forcedCommand` is set only by the quiet `dist/cli/mcp.js` entrypoint (kept for hand-written `node .../mcp.js` configs):
 * it always runs `mcp` and treats every argument as an error instead of a subcommand.
 */
export async function runCli(rawArgs: string[], forcedCommand?: string): Promise<void> {
  const [first, ...rest] = rawArgs;
  const command = forcedCommand ?? first;
  const args = forcedCommand !== undefined ? rawArgs : rest;

  try {
    switch (command) {
      case "mcp":
        // Bare `mcp` (and the legacy mcp.js entrypoint) must stay a pure stdio server.
        if (args.length === 0) await runStdioMcpServer();
        else if (forcedCommand !== undefined) throw new Error(`Usage: ${CLI_NAME} mcp`);
        else process.exitCode = await runMcpCommand(args);
        break;
      case "setup":
        process.exitCode = await runSetupCommand(args);
        break;
      case "settings":
        await runSettings(args);
        break;
      case "doctor":
        await runDoctorCommand(args);
        break;
      case "config":
        await runConfigCommand(args);
        break;
      case "models": {
        // Loaded on demand: the MCP server process (`mcp`) must never load model discovery.
        const { runModelsCommand } = await import("./models-cmd.js");
        process.exitCode = await runModelsCommand(args);
        break;
      }
      case "skill":
        process.exitCode = await runSkillCommand(args);
        break;
      case "wait":
        process.exitCode = await runWaitCommand(args);
        break;
      case "runs":
        process.exitCode = await runRunsCommand(args);
        break;
      case "stats":
        process.exitCode = await runStatsCommand(args);
        break;
      case "worktrees":
        // Quarantine recovery is a local operator action: it exists here and in no MCP tool.
        process.exitCode = args[0] === "quarantine" ? await runQuarantineCommand(args.slice(1)) : await runWorktreesCommand(args);
        break;
      case "-v":
      case "--version": {
        const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
        console.log(version);
        break;
      }
      case "-h":
      case "--help":
      case undefined:
        console.log(HELP);
        break;
      default:
        throw new Error(`Unknown command ${JSON.stringify(command)}. See ${CLI_NAME} --help.`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (command === "mcp" && (args.length === 0 || forcedCommand !== undefined)) logger.error("MCP server failed.", { message });
    else process.stderr.write(`${CLI_NAME}: ${redactSecrets(message)}\n`);
    process.exitCode = 1;
  }
}

function isDirectEntrypoint(): boolean {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  void runCli(process.argv.slice(2));
}
