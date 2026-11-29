import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AdapterRegistry } from "../adapters/registry.js";
import { ConfigManager } from "../config/resolver.js";
import { CLI_NAME } from "../cli/name.js";
import { logger } from "../logging.js";
import type { PlanPreviewResult } from "../planner/preview.js";
import { OrchestratorRunner } from "../runtime/runner.js";
import { registerOrchestratorTools, type ToolDependencies } from "./tools.js";

export type OrchestratorMcpDependencies = Partial<ToolDependencies>;

const instructions = `STRICT OPT-IN ONLY: NEVER call any orch_* tool unless the user explicitly asks to use the orchestrator, agent-router, multi-model routing, swarm, or /orchestrate.
When opted in, launch autonomously unless asked for a plan, dry run or estimate. Keep all model-to-model orchestration payloads (subtasks[].title, label, prompt, system_context, and worker replies) in English, and tell every worker in its prompt to reply in English; communicate with the user in the user's conversation language. Delegate a concrete deliverable and acceptance criteria, let workers read source and logs, and keep delegated work inside orch_*.
Progress: before every orch_run launch or orch_status/wait hold, write one short visible message to the user in their language naming what starts or is awaited (outside thinking/reasoning, never only after the step finishes, zero approval prompts); after each wake, report what finished, any reroute/stall, and what starts next, and skip duplicate lines.
1. Use orch_plan_preview({cwd, subtasks, workflow?}) with preset "balanced" unless specified. Use orch_catalog for routing choices. Plan a DAG with depends_on, scope, acceptance, output contracts, and artifact inputs or cwd_from. Use workflow templates or candidates for blind Best-of-N tournaments. For consequential contract, sandbox, storage, concurrency or architecture decisions, use orch_plan_preview({intent:"design_consult",host_vendor?,...}) for cross-vendor readonly advice before coding. Review independently in two stages: spec compliance, then code quality. Prefer sandboxed writes and worktrees for parallel writers. Split broad tasks; subtasks[].shards allows 1-8 (shards:1 equals omitting it) within the harness effective_cap. Respect native_subagents and native_subagent_depth (claude, codex, opencode and dsh enforce per-run limits; gemini can report unknown with a warning); never pass inherit_mcp:true to enable native subagents.
2. Call orch_run({plan_id,subtask_id,prompt,async:true,client_request_id}) or orch_run({plan_id,launch:"ready"}) to batch nodes with stored prompts or blind judges. Use orch_cancel({plan_id}) to pause auto-advance and cancel active plan jobs. Omit timeout_sec for adaptive timeouts and strict_timeout unless a hard wall-clock limit is required. An INVALID_INPUT error lists details.missing and details.example when available; ignored_arguments names unrecognized keys.
3. Use orch_status({plan_id,until:"any_terminal",wait_ms:600000}) or background "${CLI_NAME} wait --job <ids...> --until any" to wake on completions. Follow next.args (including cursor) while pending_count > 0 or unseen_count > 0; send _meta.progressToken for heartbeat notifications. The plan_id response includes plan_progress and next_actions. Read structured verdicts, judge_label_map, stall_signal and queue state before acting.
4. Use orch_logs for full worker output and raw provider errors. On TIMEOUT, do NOT fail over to another model: retry or continue the SAME harness and model with a larger timeout_sec only for a soft timeout. For idle, inspect auth, quota and stderr first; for hard, shard the work; for loop, resume on the same model with a narrower prompt. With safe_to_reroute:false and no error.resume, check termination before writing into a possibly poisoned checkout. Prefer error.resume.args with its plan_id and subtask_id for require_plan_id, or orch_run({continue_from_job_id,timeout_sec}); fresh:true discards progress, and orch_logs({job_id,part:"checkpoint"}) exposes it. Use continue_from_job_id with context_id only for the same artifact within one user prompt. On other errors, reroute only if safe_to_reroute allows it, using suggested alternatives, exclusions and a new client_request_id.
5. For completed worktree results, use check -> stage -> verify -> apply or discard. Call orch_integrate for check, stage, apply, and discard. Verify in the staged tree or on the host, then verify the integrated result before claiming completion. Apply leaves uncommitted changes in the target checkout. Use orch_logs({job_id,part:"diff"}) to inspect the captured result_commit diff, which includes added files and binary changes. Use force_cleanup:true only after confirming changes can be discarded. Never commit or stash for the user.
HARD STOP on DELEGATION_UNAVAILABLE, launchable:false, delegation_status:'exhausted' or delegation_state:'exhausted': STOP all main work, preserve edits, and report blocked harnesses, routing attempts, verbatim errors and recovery options to the user. SKILL.md has the full procedure.`;

function createServer(deps: OrchestratorMcpDependencies) {
  const configManager = deps.configManager ?? new ConfigManager();
  const adapterRegistry = deps.adapterRegistry ?? new AdapterRegistry();
  const runner = deps.runner ?? new OrchestratorRunner<PlanPreviewResult>({ configManager, adapterRegistry });
  const server = new McpServer({ name: "agent-router-mcp", version: "0.1.1" }, { instructions });
  registerOrchestratorTools(server, { ...deps, configManager, adapterRegistry, runner });
  return { server, runner };
}

export function createOrchestratorMcpServer(deps: OrchestratorMcpDependencies = {}): McpServer {
  return createServer(deps).server;
}

export async function runStdioMcpServer(deps: OrchestratorMcpDependencies = {}): Promise<void> {
  const { server, runner } = createServer(deps);
  const transport = new StdioServerTransport();
  let requestShutdown!: () => void;
  const requested = new Promise<void>((resolve) => { requestShutdown = resolve; });
  const shutdown = () => requestShutdown();
  const onProtocolError = (error: Error) => logger.error("MCP protocol error.", { message: error.message });
  const onOutputError = (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") logger.error("MCP stdout failed.", { message: error.message });
    shutdown();
  };
  const onStderrError = () => {
    // Swallow closed-stderr EPIPE so shutdown/cleanup never crashes mid-flight.
  };

  server.server.onclose = shutdown;
  server.server.onerror = onProtocolError;
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdout.on("error", onOutputError);
  process.stderr.on("error", onStderrError);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await server.connect(transport);
    if (process.stdin.readableEnded || process.stdin.destroyed) shutdown();
    await requested;
  } finally {
    try {
      // Closing MCP also aborts any outstanding status waits.
      const results = await Promise.allSettled([Promise.resolve().then(() => runner.shutdown()), server.close()]);
      for (const result of results) {
        if (result.status === "rejected") {
          logger.error("MCP shutdown failed.", {
            message: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
          process.exitCode = 1;
        }
      }
    } finally {
      process.stdin.off("end", shutdown);
      process.stdin.off("close", shutdown);
      process.stdout.off("error", onOutputError);
      process.stderr.off("error", onStderrError);
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
    }
  }
}
