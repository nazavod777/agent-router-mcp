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
1. Use orch_plan_preview({cwd, subtasks, workflow?}) with preset "balanced" unless specified. Use orch_catalog for routing choices. Plan a DAG with depends_on, scope, acceptance, output contracts, and artifact inputs or cwd_from. Use workflow templates or candidates for blind Best-of-N tournaments. For consequential contract, sandbox, storage, concurrency or architecture decisions, use orch_plan_preview({intent:"design_consult",host_vendor?,...}) for cross-vendor readonly advice before coding. Review independently in two stages: spec compliance, then code quality (or both in parallel, see Reviews). Prefer sandboxed writes and worktrees for parallel writers. Split broad tasks; subtasks[].shards allows 1-8 (shards:1 equals omitting it) within the harness effective_cap. Respect native_subagents and native_subagent_depth (claude, codex, opencode and dsh enforce per-run limits; gemini can report unknown with a warning); never pass inherit_mcp:true to enable native subagents. Readonly workers differ in what they can reach: claude and antigravity are cwd_only with no shell, codex and dsh are os_sandbox with host reads and a readonly shell. When a readonly subtask must read host paths outside cwd or run diagnostic commands, set subtasks[].requires ({read_scope?, external_read_paths?, shell?}); planning then routes only to a harness whose execution_envelope fits, and an incompatible override or run fails with CAPABILITY_MISMATCH (plan-local, zero spawns, not DELEGATION_UNAVAILABLE): drop the override, reroute, or stage copies inside cwd or pass excerpts via inputs. requires is refused on write and cannot be changed on orch_run. N peer deliverables (3 monitors, 3 templates, N modules) are one workflow, never N subtasks dealt 1-per-model with overrides: use workflow.deliverables with layout "per_deliverable" (own <id>.<stage> pipeline each, uniform role routing, coherence on by default) or "unified" (one pipeline for all, coherence:true opt-in); research_review suits readonly research, visual_review adds ui_review, ultraplan takes explorer_roles; shards only split ONE artifact. On peer_route_skew or peer_single_pass warnings, drop per-peer overrides and switch to workflow.deliverables.
MCP: per-run inherit_mcp and mcp_allowlist are tighten-only (they never widen defaults or harnesses.<id> config; widening is SANDBOX_POLICY_VIOLATION); on drivers with enforced MCP isolation, readonly loads no MCP and the agent-router server is always excluded (drivers and wrapper binaries without CLI-level enforcement report mcp_isolation:"unverified" in ecosystem_envelopes), and a selective mcp_allowlist works only in write mode on codex, claude, opencode, dsh and gemini. orch_catalog (eco codes; detail:"full") and doctor expose ecosystem_envelopes. At the depth limit, orch_cancel and mutating orch_integrate actions fail with RECURSION_BLOCKED.
Reviews: pick the tier by risk (workflow.tier fast|standard|high_stakes; subtasks[].complexity fast|standard|deep never down-tiers review, spec_review, security or judge). fast = 1 author + 1 fresh cross-vendor combined spec+code reviewer (review_mode:"unified"), max 1 repair; standard = author, then spec_review and code_review in parallel (review_mode:"parallel") on the same immutable artifact; high_stakes = consult + separate spec_review and code_review (review_mode:"sequential" where the code review depends on the spec decision). Round 1 review must be exhaustive; consolidate every blocking must_fix into one repair; later rounds are a delta re-review scoped to the repair diff and the open must_fix ledger, while every stale required review still runs against the current artifact. Hard budget: 3 review rounds per artifact (defaults.max_review_rounds = 3); then the server returns REVIEW_EXHAUSTED: escalate to the user and never auto-approve with open blockers.
Verification: single-owner verification. Tell write workers to run only targeted checks for the touched files, once; never the full multi-browser or full-repo regression matrix, and never spawn internal review subagents (external review belongs to the orchestrator; native_subagents:"off" clamps it on enforcing drivers (claude, codex, opencode, dsh); unknown drivers report a warning). The host (or a sandboxed testing job) owns full integrated verification at stage.path and after apply. A post-verdict host edit invalidates that approval: run a delta re-review before finishing or landing.
2. Call orch_run({plan_id,subtask_id,prompt,async:true,client_request_id}) or orch_run({plan_id,launch:"ready"}) to batch nodes with stored prompts or blind judges. Use orch_cancel({plan_id}) to pause auto-advance and cancel active plan jobs. Omit timeout_sec for adaptive timeouts and strict_timeout unless a hard wall-clock limit is required. An INVALID_INPUT error lists details.missing and details.example when available; ignored_arguments names unrecognized keys.
3. Use orch_status({plan_id,until:"any_terminal",wait_ms:600000}) or background "${CLI_NAME} wait --job <ids...> --until any" to wake on completions. Follow next.args (including cursor) while pending_count > 0 or unseen_count > 0; send _meta.progressToken for heartbeat notifications. The plan_id response includes plan_progress and next_actions. Read structured verdicts, judge_label_map, stall_signal and queue state before acting. On verdict "fail", decision "request_changes"/"block", or a suspiciously empty result, check result.access_denials and result.remediation (verdict_may_reflect_access_block) before treating it as a substantive finding. Wake-up triage: completed worktree writes may carry worktree.changed_files_count and worktree.diff_shortstat (absent = unknown, including shared writes and rows dropped under byte pressure; a rename counts twice in the path count (both paths, no rename detection) but once in the shortstat when Git detects renames, and twice there too with diff.renames=false). Skip file and diff reads while no trigger holds. When one does, start with orch_logs({job_id,part:"files"}) and stop if the file list resolves the trigger; read bounded part:"diff" pages or escalate to independent review only if the file list leaves the trigger unresolved (triggers: count 0 or no result_commit, an unexpectedly large diff, non-empty scope_violations, a patch_report.files_changed contradiction, contract, safety, persistence or concurrency edits, ambiguous requirements, an unreviewed solo write, or a failure that may have left edits); routine reviewed writes need no duplicate host diff read. Keep auto_advance off and use launch:"ready" when host triage must gate the next wave. For 3-advisor readonly waves you may proceed on soft quorum (until:"quorum", or once min_completed advisors from the required independent non-host vendor families finished), but never cancel the straggler: read its findings before integrating or finalizing.
4. Use orch_logs for full worker output and raw provider errors. On TIMEOUT, do NOT fail over to another model: retry or continue the SAME harness and model with a larger timeout_sec only for a soft timeout. For idle, inspect auth, quota and stderr first; for hard, shard the work; for loop, resume on the same model with a narrower prompt. With safe_to_reroute:false and no error.resume, check termination before writing into a possibly poisoned checkout. Prefer error.resume.args with its plan_id and subtask_id for require_plan_id, or orch_run({continue_from_job_id,timeout_sec}); fresh:true discards progress, and orch_logs({job_id,part:"checkpoint"}) exposes it. Use continue_from_job_id with context_id only for the same artifact within one user prompt. CONTENT_REFUSAL (failure_scope "job", retryable:false, zero cooldown, retry_same_model:false) is Option B: never retry the identical prompt on the same model, never rephrase to work around the classifier, never reactively auto-shard (only with explicit user authorization); follow error.remediation: only if safe_to_reroute:true, at most 1 reroute to an independent vendor (neither the refusing vendor nor any author vendor, suggested_alternatives[0]), then stop and report the verbatim raw_error and the access_programs.cyber hint. Every reroute, including CONTENT_REFUSAL, requires safe_to_reroute:true; on other errors reroute with suggested alternatives, exclusions and a new client_request_id.
5. For completed worktree results, use check -> stage -> verify -> apply or discard. Call orch_integrate for check, stage, apply, and discard. Verify in the staged tree or on the host, then verify the integrated result before claiming completion. Apply leaves uncommitted changes in the target checkout. When a step 3 trigger holds (or for an unreviewed solo write), list orch_logs({job_id,part:"files"}) first and use orch_logs({job_id,part:"diff"}) only when the file list is not enough to inspect the captured result_commit diff, which includes added files and binary changes; routine reviewed writes with clean triage signals rely on the independent review verdicts, orch_integrate check and mechanical verification instead of a duplicate host diff read. Use force_cleanup:true only after confirming changes can be discarded. Never commit or stash for the user. Intent check: before launch verify that acceptance covers the user's request, constraints and deliverables; before landing or completing, confirm that the required approvals cover both the original user request, constraints and deliverables (not merely a mis-translated acceptance) and the current artifact, and repair an approved result that misses or exceeds it. For shared writes treat git diff --stat as a size hint only (it misses staged and untracked files): record git status --short --untracked-files=all, git diff --stat and git diff --cached --stat before the run and compare all three afterwards; without a baseline do not attribute checkout changes to the worker. In a dirty tree run dependent shared writes sequentially; parallel snapshot worktrees need the opt-in defaults.dirty_worktree_snapshot (default false).
HARD STOP on DELEGATION_UNAVAILABLE, launchable:false with blocked_reason DELEGATION_UNAVAILABLE, delegation_status:'exhausted' or delegation_state:'exhausted': STOP all main work, preserve edits, and report blocked harnesses, routing attempts, verbatim errors and recovery options to the user. EXCEPTION: a plan-local CAPABILITY_MISMATCH (launchable:false with blocked_reason:'CAPABILITY_MISMATCH' and delegation_status:'available') is NOT a hard stop: fix requires, the override or the staging, then preview again. SKILL.md has the full procedure.`;

function createServer(deps: OrchestratorMcpDependencies) {
  const configManager = deps.configManager ?? new ConfigManager();
  const adapterRegistry = deps.adapterRegistry ?? new AdapterRegistry();
  const runner = deps.runner ?? new OrchestratorRunner<PlanPreviewResult>({ configManager, adapterRegistry });
  const server = new McpServer({ name: "agent-router-mcp", version: "0.4.0" }, { instructions });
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
