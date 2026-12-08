import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, opendir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";
import { z } from "zod";
import { redactSecrets } from "../logging.js";
import type { ArtifactInputEdge, PlanPreviewItem, PlanPreviewResult } from "../planner/preview.js";
import { MAX_EXTERNAL_READ_PATHS } from "../planner/capabilities.js";
import type { NativeSubagentPolicy } from "../config/schema.js";
import { COHERENCE_NODE_ID, WORKFLOW_KINDS, type WorkflowKind } from "../planner/workflows.js";
import { getRoleDefinition } from "../roles/registry.js";
import type {
  ContractKind, ContractStatus, IsolationMode, JobRecord, JobStatus, RunMode, SelectionSource, SubtaskRequirements,
} from "../types.js";
import { CONTRACT_KINDS, VERDICT_DECISIONS } from "./contracts.js";
import { JobStore, currentHostId } from "./job-store.js";
import { truncateUtf8 } from "./output.js";

export interface PlanNodeState {
  latest_job_id?: string;
  job_ids?: string[];
  status?: JobStatus;
  contract?: ContractStatus;
  verdict_decision?: "approve" | "request_changes" | "block";
  verification_status?: "passed" | "failed" | "blocked" | "unverified";
  integrated?: boolean;
  cleaned?: boolean;
  attempts?: number;
  reroutes?: number;
  /** Refusal reroutes already spent on this logical subtask (CONTENT_REFUSAL allows one); survives attempts and restarts. */
  refusal_reroutes?: number;
  /** Blocking must_fix items the latest verdict left open (0 for an approval; absent when no verdict was recorded). */
  open_blocking?: number;
  blocked_reason?: string;
  updated_at?: string;
  /** Commit the latest attempt's worktree result was captured into; survives a restart that forgot the live job. */
  captured_commit?: string;
  /** Tree digest of that captured commit (`worktree.artifact_digest`); the artifact fingerprint of a worktree author. */
  artifact_digest?: string;
  /** Whether the latest attempt left changes to integrate; when absent, a `captured_commit` counts as changes. */
  has_changes?: boolean;
  /**
   * What a review approved: per upstream subtask, the job and captured commit it saw. When any of them changes, the
   * review is stale and no longer approves anything.
   */
  reviewed_upstream?: Record<string, ReviewedUpstream>;
  /**
   * Set while the latest attempt ended in CONTENT_REFUSAL: what the reroute admission needs even when that attempt's `meta.json` is
   * gone, so a deleted file can never bypass the refusal gate. Cleared by the next attempt.
   */
  refusal?: PersistedRefusal;
  /** Repo-scoped review lineage (`LineageLedger`) this node's artifact belongs to; absent in plans saved before lineages existed. */
  lineage_id?: string;
  /** Evidence class of the latest verdict (`verdictApprovalEvidence`): checks ran, could not run, or were not stated. */
  approval_evidence?: "verified" | "unverified" | "unspecified";
  /** Repository paths the latest attempt changed (normalized, forward slashes); the shared-checkout counterpart of a worktree diff. */
  touched_paths?: string[];
  /** Redacted, bounded excerpt of the shared-checkout diff the latest attempt produced. */
  shared_diff_excerpt?: string;
}

/** The durable part of a CONTENT_REFUSAL failure: enough to apply the reroute rules without the job's metadata. */
export interface PersistedRefusal {
  job_id: string;
  harness: string;
  model: string;
  /** The refused job's `error.safe_to_reroute` / `error.remediation` (a missing value means "not cleared for a reroute"). */
  safe_to_reroute?: boolean;
  remediation?: string;
  hint?: string;
}

export interface ReviewedUpstream {
  job_id?: string;
  /** The route (harness and model) of that exact job and its vendor family, as resolved when the review was admitted. */
  harness?: string;
  model?: string;
  vendor?: string;
  result_commit?: string;
  /**
   * Fingerprint of the artifact the review saw: `worktree.artifact_digest` for a worktree author, the tree of the shared
   * checkout (`snapshotTree`) for a shared author. A later edit, including a host edit, changes it and makes the approval stale.
   */
  artifact_fingerprint?: string;
}

/** The review rounds spent on one logical artifact (an author subtask): one entry per artifact version that was reviewed. */
export interface ReviewRoundEntry {
  /** Version keys (`<job_id>|<commit>|<fingerprint>`) in the order they were first reserved; the 1-based position is the round number. */
  versions: string[];
  /**
   * Per version key: the admitted job IDs holding it (peer reviewers of one artifact share a version), so rolling back one
   * admission never removes a version another admitted job still uses. A version reserved before holders were tracked lists
   * {@link UNTRACKED_HOLDER}, which a rollback never removes.
   */
  holders?: Record<string, string[]>;
  /** Set once a new round was requested beyond the cap: the artifact is out of rounds whatever its reviews say. */
  refused?: boolean;
}

/** Placeholder holder of a version whose admitted jobs were not tracked (or were committed without a job ID). */
export const UNTRACKED_HOLDER = "*";

/** Result of reserving a review round for one artifact version. */
export interface ReviewRoundReservation {
  /** 1-based round the version holds; for an exhausted artifact, the round it would have needed. */
  round: number;
  max_rounds: number;
  /** True when the version was already reserved (a duplicate launch or a restart) and no new round was used. */
  already_reserved: boolean;
  /** True when a new round was needed but the cap was reached, or a relaunch would overwrite the final blocking verdict; nothing was reserved. */
  exhausted: boolean;
  /** Why `exhausted` is set: the round cap, or the preserved final blocking verdict of the same artifact version. */
  reason?: "round_cap" | "final_verdict";
  /** True when this call added the version (so a rollback may remove it again). */
  added?: boolean;
  /** True when this call recorded the caller's job as a holder of the version (new or shared), so a rollback may give it back. */
  held?: boolean;
  /** The artifact's `refused` flag before this call, for a rollback. */
  previously_refused?: boolean;
}

/** The workflow tier a plan was previewed with; its repair allowance caps the review rounds of the plan's artifacts. */
export interface PersistedWorkflowPolicy {
  tier: string;
  /** Repair rounds after the first review: the artifact gets `repair_allowance + 1` review rounds in total. */
  repair_allowance: number;
  review_mode?: string;
}

/** Default `defaults.max_review_rounds`. */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

export interface PersistedPlanNode {
  id: string;
  title: string;
  task_type: string;
  mode: RunMode;
  isolation: IsolationMode;
  harness: string;
  model: string;
  effort: string;
  wave: number;
  depends_on?: string[];
  scope?: string[];
  acceptance?: string[];
  output?: ContractKind;
  inputs?: ArtifactInputEdge[];
  /** `depends_on` edges that only an `inputs` edge asked for: their verdict artifact is evidence, never an approval gate. */
  evidence_only_inputs?: string[];
  cwd_from?: string;
  prompt?: string;
  tournament_group?: string;
  candidate_index?: number;
  is_judge?: boolean;
  judge_candidates?: string[];
  judge_permutation?: number;
  /** Explicit readonly access the subtask needs (normalized at preview time); absent in plans saved before it existed. */
  requires?: SubtaskRequirements;
  /** Per-subtask override of `defaults.native_subagents` (tighten-only). */
  native_subagents?: NativeSubagentPolicy;
  /** Why this route was chosen when the plan was previewed. */
  selection_source?: SelectionSource;
  /** The subtask pinned its effort with `override.effort` (absent in plans saved before it existed, and for unpinned efforts). */
  effort_pinned?: boolean;
  /** F10a: the routed effort a `delta_review` node was right-sized from; restored while the review still holds a round-1 lineage. */
  base_effort?: string;
  state: PlanNodeState;
}

interface PlanIntegration {
  integration_id: string;
  path?: string;
  candidate_sha?: string;
  job_ids: string[];
  status: "staged" | "applied" | "discarded" | "conflict";
  created_at: string;
}

export interface PersistedPlanRecord {
  schema_version: 1;
  plan_id: string;
  cwd?: string;
  context_id?: string;
  preset: string;
  /** Revision of the configuration the plan was previewed with; a run under a changed config can be refused. */
  config_revision?: string;
  created_at: string;
  updated_at: string;
  expires_at?: string;
  workflow_kind?: WorkflowKind;
  auto_advance?: boolean;
  auto_advance_paused?: boolean;
  intent?: string;
  host_vendor?: string;
  exclude_harnesses?: string[];
  exclude_models?: string[];
  explicit_harnesses?: string[];
  explicit_models?: string[];
  waves: string[][];
  tournament_groups?: PlanPreviewResult["tournament_groups"];
  nodes: Record<string, PersistedPlanNode>;
  node_order: string[];
  integrations?: PlanIntegration[];
  /** Review rounds per logical artifact, reserved under the ledger lock. */
  review_rounds?: Record<string, ReviewRoundEntry>;
  /** Workflow tier policy of the plan (absent for plans previewed without a tier); caps the review rounds. */
  workflow_policy?: PersistedWorkflowPolicy;
}

const SAFE_PLAN_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const PLAN_SUFFIX = ".json";
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
/** Largest serialized plan record; 16 subtasks with the maximum 64 KiB prompt each must fit with room to spare. */
export const MAX_PLAN_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_BYTES = 64 * 1024;
/** Largest stored `shared_diff_excerpt` of one plan node. */
const MAX_SHARED_DIFF_EXCERPT_BYTES = 16 * 1024;
/** Most `touched_paths` kept on one plan node. */
const MAX_NODE_TOUCHED_PATHS = 1_000;
/** Directory inside the ledger that holds the interprocess write locks; it never holds plan records. */
const LOCKS_DIR_NAME = ".locks";
/**
 * Directory inside the ledger that holds the repo-scoped review lineages (`LineageLedger`). It never holds plan records, and
 * `pruneOldPlans` never enters it: a lineage must outlive the plans (and their TTL) that reviewed its artifact.
 */
export const LINEAGE_DIR_NAME = "lineage";
const LOCK_SUFFIX = ".lock";
/** How long a ledger write waits for another process by default; a ledger write holds its lock for milliseconds. */
const DEFAULT_LOCK_WAIT_MS = 10_000;
const LOCK_BACKOFF_MIN_MS = 5;
const LOCK_BACKOFF_MAX_MS = 100;
/** A lock with no readable owner (its writer died between creating and filling it) is stale after this long. */
const UNKNOWN_OWNER_LOCK_STALE_MS = 30_000;
/** Largest lock file whose owner is read; anything larger is not a ledger lock and is never judged by its content. */
const MAX_LOCK_OWNER_BYTES = 4_096;
/** Suffix of the short-lived guard file only whose holder may delete a stale lock. */
const RECLAIM_GUARD_SUFFIX = ".reclaim";
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 1_000;
const DAY_MS = 86_400_000;
const MAX_NEXT_ACTIONS = 8;
const FAILED_STATUSES = new Set<JobStatus>(["failed", "timed_out", "cancelled"]);
const VERIFIED_OR_SKIPPED = new Set<string>(["passed", "skipped"]);

const stringList = z.array(z.string());
const stateSchema = z.object({
  latest_job_id: z.string().optional(),
  job_ids: stringList.optional(),
  status: z.enum(["queued", "running", "completed", "failed", "timed_out", "cancelled"]).optional(),
  contract: z.enum(["valid", "invalid", "missing"]).optional(),
  verdict_decision: z.enum(VERDICT_DECISIONS).optional(),
  verification_status: z.enum(["passed", "failed", "blocked", "unverified"]).optional(),
  integrated: z.boolean().optional(),
  cleaned: z.boolean().optional(),
  attempts: z.number().optional(),
  reroutes: z.number().optional(),
  refusal_reroutes: z.number().optional(),
  open_blocking: z.number().optional(),
  blocked_reason: z.string().optional(),
  updated_at: z.string().optional(),
  captured_commit: z.string().optional(),
  artifact_digest: z.string().optional(),
  has_changes: z.boolean().optional(),
  refusal: z.object({
    job_id: z.string(),
    harness: z.string(),
    model: z.string(),
    safe_to_reroute: z.boolean().optional(),
    remediation: z.string().optional(),
    hint: z.string().optional(),
  }).optional(),
  reviewed_upstream: keyedSchema(z.object({
    job_id: z.string().optional(),
    harness: z.string().optional(),
    model: z.string().optional(),
    vendor: z.string().optional(),
    result_commit: z.string().optional(),
    artifact_fingerprint: z.string().optional(),
  })).optional(),
  lineage_id: z.string().optional(),
  approval_evidence: z.enum(["verified", "unverified", "unspecified"]).optional(),
  touched_paths: stringList.optional(),
  shared_diff_excerpt: z.string().optional(),
});

/** Strict on values so a damaged `requires` fails the load instead of silently dropping a capability requirement. */
const requiresSchema = z.object({
  read_scope: z.enum(["cwd_only", "host_readable"]).optional(),
  external_read_paths: z.array(z.string().max(4_096)).max(MAX_EXTERNAL_READ_PATHS).optional(),
  shell: z.enum(["none", "readonly"]).optional(),
});

const nodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  task_type: z.string(),
  mode: z.enum(["readonly", "write"]),
  isolation: z.enum(["shared", "worktree"]),
  harness: z.string(),
  model: z.string(),
  effort: z.string(),
  wave: z.number(),
  depends_on: stringList.optional(),
  scope: stringList.optional(),
  acceptance: stringList.optional(),
  output: z.enum(CONTRACT_KINDS).optional(),
  inputs: z.array(z.object({ from: z.string(), part: z.enum(["structured", "summary", "diff"]) })).optional(),
  evidence_only_inputs: stringList.optional(),
  cwd_from: z.string().optional(),
  prompt: z.string().optional(),
  tournament_group: z.string().optional(),
  candidate_index: z.number().optional(),
  is_judge: z.boolean().optional(),
  judge_candidates: stringList.optional(),
  judge_permutation: z.number().optional(),
  requires: requiresSchema.optional(),
  native_subagents: z.enum(["cli_limit", "off"]).optional(),
  selection_source: z.enum(["override", "preset", "catalog_match", "fallback"]).optional(),
  effort_pinned: z.boolean().optional(),
  base_effort: z.string().optional(),
  state: stateSchema,
});

// Subtask and tournament names are opaque keys, including JavaScript property names.
function keyedSchema<T extends z.ZodType>(value: T) {
  return z.preprocess((input) =>
    input && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : null,
  z.array(z.tuple([z.string(), value])).transform((entries) => Object.fromEntries(entries)));
}

const planSchema: z.ZodType<PersistedPlanRecord> = z.object({
  schema_version: z.literal(1),
  plan_id: z.string().regex(SAFE_PLAN_ID),
  cwd: z.string().optional(),
  context_id: z.string().optional(),
  preset: z.string(),
  config_revision: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  expires_at: z.string().optional(),
  workflow_kind: z.enum(WORKFLOW_KINDS).optional(),
  auto_advance: z.boolean().optional(),
  auto_advance_paused: z.boolean().optional(),
  intent: z.string().optional(),
  host_vendor: z.string().optional(),
  exclude_harnesses: stringList.optional(),
  exclude_models: stringList.optional(),
  explicit_harnesses: stringList.optional(),
  explicit_models: stringList.optional(),
  waves: z.array(stringList),
  tournament_groups: keyedSchema(z.object({
    candidates: stringList,
    judge_ids: stringList,
    diversity: z.enum(["vendor", "model", "same"]),
    cost_multiplier: z.number(),
  })).optional(),
  nodes: keyedSchema(nodeSchema),
  node_order: stringList,
  integrations: z.array(z.object({
    integration_id: z.string(),
    path: z.string().optional(),
    candidate_sha: z.string().optional(),
    job_ids: stringList,
    status: z.enum(["staged", "applied", "discarded", "conflict"]),
    created_at: z.string(),
  })).optional(),
  review_rounds: keyedSchema(z.object({
    versions: stringList, holders: keyedSchema(stringList).optional(), refused: z.boolean().optional(),
  })).optional(),
  workflow_policy: z.object({
    tier: z.string(),
    repair_allowance: z.number().int().min(0),
    review_mode: z.string().optional(),
  }).optional(),
}).refine((plan) => {
  const ids = new Set(plan.node_order);
  return ids.size === plan.node_order.length && ids.size === Object.keys(plan.nodes).length &&
    plan.node_order.every((id) => Object.hasOwn(plan.nodes, id) && plan.nodes[id].id === id);
});

function assertPlanId(planId: string): void {
  if (typeof planId !== "string" || !SAFE_PLAN_ID.test(planId)) throw new Error("Invalid plan ID.");
}

function persistedNode(item: PlanPreviewItem): PersistedPlanNode {
  const {
    id, title, task_type, mode, isolation, harness, model, effort, wave, depends_on, scope, acceptance,
    output, inputs, cwd_from, prompt, tournament_group, candidate_index, is_judge, judge_candidates, judge_permutation, requires,
    selection_source, evidence_only_inputs,
  } = item;
  // `native_subagents` is a per-subtask override the MCP layer attaches to a saved plan item; the planner itself does not know it.
  const native_subagents = (item as { native_subagents?: NativeSubagentPolicy }).native_subagents;
  return {
    id, title, task_type, mode, isolation, harness, model, effort, wave, depends_on, scope, acceptance,
    output, inputs, cwd_from, prompt, tournament_group, candidate_index, is_judge, judge_candidates, judge_permutation, requires,
    native_subagents, selection_source,
    ...(item.effort_pinned === true ? { effort_pinned: true } : {}),
    ...(item.base_effort !== undefined ? { base_effort: item.base_effort } : {}),
    ...(evidence_only_inputs?.length ? { evidence_only_inputs: [...evidence_only_inputs] } : {}),
    state: {},
  };
}

export function buildPersistedPlanRecord(
  plan: PlanPreviewResult,
  opts: { cwd?: string; context_id?: string; expires_at?: string } = {},
): PersistedPlanRecord {
  const {
    plan_id, preset, config_revision, created_at, workflow_kind, auto_advance, intent, host_vendor, exclude_harnesses,
    exclude_models, explicit_harnesses, explicit_models, waves, tournament_groups, workflow_policy,
  } = plan;
  const policy = workflow_policy === undefined ? undefined : {
    tier: workflow_policy.tier, repair_allowance: workflow_policy.repair_allowance,
    ...(workflow_policy.review_mode !== undefined ? { review_mode: workflow_policy.review_mode } : {}),
  };
  return structuredClone({
    schema_version: 1 as const, plan_id, preset, config_revision, created_at, updated_at: created_at, ...opts, workflow_kind,
    auto_advance, intent, host_vendor, exclude_harnesses, exclude_models, explicit_harnesses, explicit_models,
    waves, tournament_groups, nodes: Object.fromEntries(plan.items.map((item) => [item.id, persistedNode(item)])),
    node_order: plan.items.map((item) => item.id),
    ...(policy ? { workflow_policy: policy } : {}),
  });
}

function sanitizePlan(record: PersistedPlanRecord, extraSecrets: string[]): PersistedPlanRecord {
  const plan = planSchema.parse(record);
  const redact = (text: string) => redactSecrets(text, extraSecrets);
  if (plan.cwd !== undefined) plan.cwd = redact(plan.cwd);
  for (const node of Object.values(plan.nodes)) {
    node.title = redact(node.title);
    if (node.prompt !== undefined) node.prompt = truncateUtf8(redact(node.prompt), MAX_PROMPT_BYTES).text;
    if (node.acceptance !== undefined) node.acceptance = node.acceptance.map(redact);
    if (node.scope !== undefined) node.scope = node.scope.map(redact);
    if (node.state.blocked_reason !== undefined) node.state.blocked_reason = redact(node.state.blocked_reason);
    if (node.state.touched_paths !== undefined) {
      node.state.touched_paths = node.state.touched_paths.slice(0, MAX_NODE_TOUCHED_PATHS).map(redact);
    }
    if (node.state.shared_diff_excerpt !== undefined) {
      node.state.shared_diff_excerpt = truncateUtf8(redact(node.state.shared_diff_excerpt), MAX_SHARED_DIFF_EXCERPT_BYTES).text;
    }
  }
  for (const entry of plan.integrations ?? []) {
    if (entry.path !== undefined) entry.path = redact(entry.path);
  }
  return plan;
}

function sameFileVersion(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function timestamp(date: string | undefined): number | undefined {
  const time = Date.parse(date ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function planTimestamp(plan: PersistedPlanRecord | undefined, fallback: number): number {
  return timestamp(plan?.updated_at) ?? timestamp(plan?.created_at) ?? fallback;
}

function compareNewest(a: PersistedPlanRecord, b: PersistedPlanRecord): number {
  return planTimestamp(b, 0) - planTimestamp(a, 0) ||
    (timestamp(b.created_at) ?? 0) - (timestamp(a.created_at) ?? 0) || a.plan_id.localeCompare(b.plan_id);
}

/**
 * The file content a plan record is stored as. Throws when it is over `MAX_PLAN_BYTES`, so an oversized plan is refused
 * up front instead of being written as a file the ledger would later refuse to read.
 */
export function validateSerializedPlanSize(record: PersistedPlanRecord): string {
  const content = JSON.stringify(record) + "\n";
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_PLAN_BYTES) {
    throw new Error(
      `Plan ledger record ${record.plan_id} is ${bytes} bytes, over the ${MAX_PLAN_BYTES}-byte storage limit; ` +
      "shorten the subtask prompts or split the plan.",
    );
  }
  return content;
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/**
 * False only when nothing is at `path` (`ENOENT`); true for a real directory. A symlink, a regular file or anything else in its
 * place throws: a ledger directory that was replaced is never silently read as empty.
 */
async function existingRealDirectory(path: string, label: string): Promise<boolean> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`${label} must be a real directory, not a ${info.isSymbolicLink() ? "symlink" : "file"}.`);
  return true;
}

/**
 * Codes with which a filesystem refuses the fsync of an opened directory (it does not support it); the rename is then as durable as
 * that filesystem allows. Permission errors (`EACCES`, `EPERM`) are never among them on POSIX: they mean the fsync did not run.
 */
const DIRECTORY_FSYNC_UNSUPPORTED_CODES = ["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS", "EBADF"];
/** Windows cannot open (or fsync) a directory handle at all; only there are these failures a platform limitation. */
const WINDOWS_DIRECTORY_SYNC_CODES = ["EISDIR", "EPERM", "EACCES"];

/**
 * fsync of a directory, so a rename inside it survives a crash. Strict: on POSIX every failure to open the directory (including
 * `EACCES` and `EPERM`) propagates, and of the fsync itself only a filesystem's genuine "unsupported" answer is tolerated. Only on
 * Windows, which cannot open a directory for fsync, are `EISDIR`, `EPERM` and `EACCES` tolerated. Shared by the plan and lineage
 * ledgers (and the runner's recovery markers), so no caller can acknowledge a write as durable after a skipped fsync.
 */
export async function syncDirectory(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const windowsLimitation = (error: unknown) => platform === "win32" && WINDOWS_DIRECTORY_SYNC_CODES.some((code) => hasCode(error, code));
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  } catch (error) {
    if (windowsLimitation(error)) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!DIRECTORY_FSYNC_UNSUPPORTED_CODES.some((code) => hasCode(error, code)) && !windowsLimitation(error)) throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Owner record of a ledger lock file. `host_id`, `thread_id` and `process_origin` are absent in locks of older versions. */
interface PlanLockOwner { pid?: number; token?: string; host_id?: string; thread_id?: number; process_origin?: number }

/** What a lock file is, read without following links: its identity, age, and owner (undefined when unreadable). */
interface PlanLockSnapshot { dev: number; ino: number; mtimeMs: number; owner?: PlanLockOwner }

/** This process's start time; with the PID and thread it tells a live writer from an earlier process that had the same PID. */
const PROCESS_ORIGIN = performance.timeOrigin;

function lockOwnerRecord(token: string): string {
  return JSON.stringify({
    pid: process.pid, token, host_id: currentHostId(), thread_id: threadId, process_origin: PROCESS_ORIGIN, created_at: Date.now(),
  });
}

function parseLockOwner(text: string): PlanLockOwner | undefined {
  try {
    const parsed = JSON.parse(text.trim()) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    const { pid, token, host_id: hostId, thread_id: thread, process_origin: origin } = parsed;
    return {
      ...(typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
      ...(typeof token === "string" ? { token } : {}),
      ...(typeof hostId === "string" && hostId !== "" ? { host_id: hostId } : {}),
      ...(typeof thread === "number" && Number.isInteger(thread) && thread >= 0 ? { thread_id: thread } : {}),
      ...(typeof origin === "number" && Number.isFinite(origin) ? { process_origin: origin } : {}),
    };
  } catch {
    return undefined; // Empty or partial content: the owner is unknown.
  }
}

/**
 * Reads a lock file without following a link (`O_NOFOLLOW`), only as a regular file of at most `MAX_LOCK_OWNER_BYTES`, so a
 * substituted symlink, FIFO or huge file can neither redirect nor stall owner inspection: such a lock has no readable owner.
 * Undefined when nothing is at `path`; anything else unexpected is reported as an owner-less lock that is never stale yet.
 */
async function readPlanLock(path: string): Promise<PlanLockSnapshot | undefined> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (missing(error)) return undefined;
    return { dev: -1, ino: -1, mtimeMs: Date.now() };
  }
  const snapshot: PlanLockSnapshot = { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs };
  if (!info.isFile() || info.size > MAX_LOCK_OWNER_BYTES) return snapshot;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, SAFE_READ_FLAGS);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > MAX_LOCK_OWNER_BYTES) return snapshot;
    const bytes = Buffer.alloc(Math.min(opened.size, MAX_LOCK_OWNER_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const owner = parseLockOwner(bytes.subarray(0, bytesRead).toString("utf8"));
    return { ...snapshot, ...(owner ? { owner } : {}) };
  } catch (error) {
    if (missing(error)) return undefined;
    return snapshot;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** True only when the owner is proven gone: it ran on this host and its PID is gone, or it was an earlier process with our PID. */
function lockOwnerIsDead(owner: PlanLockOwner & { pid: number }): boolean {
  // Another host's PID proves nothing here; a lock without a host was written by an older version on this host.
  if (owner.host_id !== undefined && owner.host_id !== currentHostId()) return false;
  if (owner.pid === process.pid) {
    // Same PID: dead only when the record proves an earlier process (same thread ID, another start time).
    return owner.thread_id === threadId && owner.process_origin !== undefined && owner.process_origin !== PROCESS_ORIGIN;
  }
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}

/**
 * The identity of a lock that is proven stale, or undefined. A lock naming its owner is stale only when that owner is proven
 * dead (see `lockOwnerIsDead`); its age is never consulted, so a live but paused owner keeps its lock however long it holds
 * it. Only a lock without a readable owner (left empty by a crash, or not a ledger lock at all) falls back to its age.
 */
/**
 * One exact instance of a lock file: its identity (`dev`, `ino`) plus its content version (`mtimeMs`) and owner token, so a file
 * that reuses a deleted lock's inode is never mistaken for it.
 */
export interface PlanLockInstance { dev: number; ino: number; mtimeMs: number; token?: string }

function staleLockIdentity(snapshot: PlanLockSnapshot | undefined): PlanLockInstance | undefined {
  if (!snapshot || snapshot.dev < 0) return undefined;
  const identity: PlanLockInstance = {
    dev: snapshot.dev, ino: snapshot.ino, mtimeMs: snapshot.mtimeMs, ...(snapshot.owner?.token !== undefined ? { token: snapshot.owner.token } : {}),
  };
  const owner = snapshot.owner;
  if (owner?.pid === undefined) return Date.now() - snapshot.mtimeMs > UNKNOWN_OWNER_LOCK_STALE_MS ? identity : undefined;
  return lockOwnerIsDead(owner as PlanLockOwner & { pid: number }) ? identity : undefined;
}

function sameIdentity(snapshot: PlanLockSnapshot | undefined, identity: { dev: number; ino: number }): boolean {
  return snapshot !== undefined && snapshot.dev === identity.dev && snapshot.ino === identity.ino;
}

function sameInstance(snapshot: PlanLockSnapshot | undefined, instance: PlanLockInstance): boolean {
  return sameIdentity(snapshot, instance) && snapshot!.mtimeMs === instance.mtimeMs && snapshot!.owner?.token === instance.token;
}

/** Reclaim guards one stale lock instance may need: each crashed reclaimer leaves one behind; past them nobody reclaims it. */
const MAX_RECLAIM_GUARD_GENERATIONS = 16;
const RECLAIM_GUARD_KEY_CHARS = 24;

/**
 * Guard file `<lock>.reclaim.<instance key>.<generation>` of one stale lock instance. Its name is unique to that instance (never
 * reused by a later lock), so a guard is only ever created exclusively and deleted by its own holder, or once its instance is
 * gone: no guard name a live contender may hold is ever unlinked by somebody else.
 */
export function reclaimGuardPath(lockPath: string, instance: PlanLockInstance, generation: number): string {
  const key = createHash("sha256").update(JSON.stringify([instance.dev, instance.ino, instance.mtimeMs, instance.token ?? ""]))
    .digest("hex").slice(0, RECLAIM_GUARD_KEY_CHARS);
  return `${lockPath}${RECLAIM_GUARD_SUFFIX}.${key}.${generation}`;
}

/**
 * Deletes the stale lock `instance` at `path`, ownership-safely for any number of contenders. Only the holder of a reclaim guard
 * of that exact instance may delete it. Guards are tried in generation order: one held by a live (or not yet readable) owner
 * means a reclaim is in progress, so this contender backs off; one whose owner is proven dead (a crashed reclaimer) is passed
 * over, never deleted while a reclaim may still need it, so there is no check-then-unlink race on a guard. The holder deletes
 * the lock only while it is still the exact instance judged stale and still judged stale; while it exists nobody can create a
 * new lock in its place. Once that instance is gone, the holder also clears the dead guards before its own. Returns true when
 * the stale lock is gone.
 *
 * A guard is published atomically with its owner record inside (`publishReclaimGuard`), so a paused contender's guard is never an
 * empty file another contender could judge stale. Right before the unlink, the holder re-verifies that its guard is still the
 * exact `(dev, ino)` it published with its token, and the lock still the exact `(dev, ino)` and instance it judged stale; if either
 * changed (a contender took over, a newer lock replaced the stale one) it backs off without unlinking anything.
 */
export async function reclaimStalePlanLock(
  path: string, instance: PlanLockInstance, hooks: ReclaimTestHooks = {},
): Promise<boolean> {
  const token = randomUUID();
  let guard: { dev: number; ino: number } | undefined;
  let guardPath = "";
  let generation = 0;
  for (; generation < MAX_RECLAIM_GUARD_GENERATIONS; generation++) {
    guardPath = reclaimGuardPath(path, instance, generation);
    guard = await publishReclaimGuard(guardPath, token);
    if (guard !== undefined) break;
    if (staleLockIdentity(await readPlanLock(guardPath)) === undefined) return false;
  }
  if (guard === undefined) return false;
  let instanceGone = false;
  try {
    const current = await readPlanLock(path);
    if (current === undefined || !sameInstance(current, instance)) {
      instanceGone = true;
      return current === undefined;
    }
    if (staleLockIdentity(current) === undefined) return false;
    const staleLock = { dev: current.dev, ino: current.ino };
    await hooks.beforeUnlink?.();
    // Immediately before the unlink: our guard is still the exact file we published (a contender that judged it stale and took
    // over would hold another one), and the lock is still the exact file judged stale (never a newer lock in its place).
    const guardNow = await readPlanLock(guardPath);
    if (!sameIdentity(guardNow, guard) || guardNow?.owner?.token !== token) return false;
    const lockNow = await readPlanLock(path);
    if (lockNow === undefined) {
      instanceGone = true;
      return true;
    }
    if (!sameIdentity(lockNow, staleLock) || !sameInstance(lockNow, instance)) {
      instanceGone = true;
      return false;
    }
    await unlink(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    instanceGone = true;
    return true;
  } finally {
    await releaseReclaimGuard(guardPath, guard, token);
    if (instanceGone) {
      for (let earlier = 0; earlier < generation; earlier++) await unlink(reclaimGuardPath(path, instance, earlier)).catch(() => undefined);
    }
  }
}

/** Test seam of `reclaimStalePlanLock`: runs after the lock was judged stale, right before the guard and lock are re-verified. */
export interface ReclaimTestHooks { beforeUnlink?: () => Promise<void> }

/** `link` failures meaning the filesystem cannot hard-link here, so a guard cannot be published atomically. */
const LINK_UNSUPPORTED_CODES = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"];

/**
 * Publishes a reclaim guard atomically with its complete owner record already inside: the record is written and fsynced to a
 * private temporary file, which is then hard-linked into place (`link` fails with `EEXIST` when the guard exists), so no contender
 * ever sees an empty guard. Returns the guard's `(dev, ino)`, or undefined when the guard already exists.
 *
 * M28: where hard links are unsupported the takeover fails closed with an explicit error: a guard is never created in place, since
 * an exclusive create is visible as an empty file before its owner record is written, and a paused contender's empty guard would
 * read as stale to every other contender.
 */
async function publishReclaimGuard(guardPath: string, token: string): Promise<{ dev: number; ino: number } | undefined> {
  const tempPath = `${guardPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const temp = await open(tempPath, "wx", 0o600);
    let identity: { dev: number; ino: number };
    try {
      await temp.writeFile(lockOwnerRecord(token));
      await temp.sync();
      const info = await temp.stat();
      identity = { dev: info.dev, ino: info.ino };
    } finally {
      await temp.close();
    }
    try {
      await link(tempPath, guardPath);
      return identity;
    } catch (error) {
      if (hasCode(error, "EEXIST")) return undefined;
      const code = LINK_UNSUPPORTED_CODES.find((candidate) => hasCode(error, candidate));
      if (code === undefined) throw error;
      throw Object.assign(new Error(
        `Cannot reclaim the stale lock behind ${guardPath}: this filesystem refused a hard link (${code}), so its reclaim guard ` +
        "cannot be published atomically; refusing the takeover. Remove the stale lock by hand once its owner is confirmed gone.",
        { cause: error },
      ), { code: "RECLAIM_UNSUPPORTED" });
    }
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

/** Deletes the reclaim guard only while it is still the exact file we published, holding our token. */
async function releaseReclaimGuard(guardPath: string, guard: { dev: number; ino: number }, token: string): Promise<void> {
  const onDisk = await readPlanLock(guardPath).catch(() => undefined);
  if (sameIdentity(onDisk, guard) && onDisk?.owner?.token === token) await unlink(guardPath).catch(() => undefined);
}

/** Deletes the lock only while it still is our file holding our token, never a lock another process took over. */
async function releasePlanLock(lock: FileHandle, path: string, token: string): Promise<void> {
  try {
    const [onDisk, mine] = await Promise.all([readPlanLock(path), lock.stat()]);
    if (sameIdentity(onDisk, mine) && onDisk?.owner?.token === token) {
      await unlink(path).catch(() => undefined);
    }
  } catch {
    // The lock is already gone or was replaced; nothing of ours is left to delete.
  } finally {
    await lock.close().catch(() => undefined);
  }
}

/**
 * Creates the lock file exclusively, reclaiming stale locks and backing off (with jitter) until `deadline`. On timeout it
 * throws `Timed out waiting for the <lockDescription>.`.
 */
async function acquirePlanLock(path: string, token: string, deadline: number, lockDescription: string): Promise<FileHandle> {
  let delay = LOCK_BACKOFF_MIN_MS;
  for (;;) {
    try {
      const lock = await open(path, "wx", 0o600);
      try {
        await lock.writeFile(lockOwnerRecord(token));
      } catch (writeError) {
        await lock.close();
        await unlink(path).catch(() => undefined);
        throw writeError;
      }
      return lock;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const stale = staleLockIdentity(await readPlanLock(path));
      if (stale && await reclaimStalePlanLock(path, stale)) continue;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for the ${lockDescription}.`);
      await sleep(Math.min(remaining, delay * (0.5 + Math.random() / 2)));
      delay = Math.min(LOCK_BACKOFF_MAX_MS, delay * 2);
    }
  }
}

/**
 * Runs `action` while holding the interprocess lock file `lockPath` (exclusive `wx` create, owner PID and token inside,
 * stale-lock reclaim, jittered backoff). The caller creates the lock directory and queues in-process writers itself. On
 * timeout after `waitMs` it throws `Timed out waiting for the <lockDescription>.`.
 */
export async function withLedgerFileLock<T>(
  lockPath: string, waitMs: number, lockDescription: string, action: () => Promise<T>,
): Promise<T> {
  const token = randomUUID();
  const lock = await acquirePlanLock(lockPath, token, performance.now() + waitMs, lockDescription);
  try {
    return await action();
  } finally {
    await releasePlanLock(lock, lockPath, token);
  }
}

export interface PlanLedgerOptions {
  /** How long a write waits for another process's lock on the same plan before it fails; defaults to 10 seconds. */
  lockWaitMs?: number;
}

/** Shared across instances addressing the same ledger in this process. */
const planWrites = new Map<string, Promise<void>>();

export class PlanLedger {
  private readonly plansDir: string;
  private readonly lockWaitMs: number;

  constructor(plansDir = new JobStore().getPlansDir(), options: PlanLedgerOptions = {}) {
    this.plansDir = resolve(plansDir);
    const wait = options.lockWaitMs;
    this.lockWaitMs = wait !== undefined && Number.isFinite(wait) && wait >= 0 ? wait : DEFAULT_LOCK_WAIT_MS;
  }

  private filePath(planId: string): string {
    assertPlanId(planId);
    return join(this.plansDir, planId + PLAN_SUFFIX);
  }

  /** False when the plans directory does not exist yet; throws when a symlink or a file stands in its place (fail closed). */
  private async realDirectoryExists(): Promise<boolean> {
    return existingRealDirectory(this.plansDir, "Plan ledger directory");
  }

  /**
   * Runs `action` while holding the interprocess lock `<plansDir>/.locks/<planId>.lock`, so a read-modify-write in one
   * process can never overwrite a concurrent one from another process. Callers queue in-process with `serialize` first.
   */
  private async withPlanLock<T>(planId: string, action: () => Promise<T>): Promise<T> {
    assertPlanId(planId);
    await mkdir(this.plansDir, { recursive: true, mode: 0o700 });
    if (!(await this.realDirectoryExists())) throw new Error("Plan ledger directory must be a real directory.");
    const locksDir = join(this.plansDir, LOCKS_DIR_NAME);
    await mkdir(locksDir, { mode: 0o700 }).catch((error: unknown) => {
      if (!hasCode(error, "EEXIST")) throw error;
    });
    if (!(await isRealDirectory(locksDir))) throw new Error("Plan ledger lock directory must be a real directory.");
    const path = join(locksDir, planId + LOCK_SUFFIX);
    return withLedgerFileLock(path, this.lockWaitMs, `plan ledger lock of plan ${planId}`, action);
  }

  /** In-process queue first, then the interprocess lock: every ledger write of one plan runs one at a time. */
  private async exclusive<T>(planId: string, action: () => Promise<T>): Promise<T> {
    return this.serialize(planId, () => this.withPlanLock(planId, action));
  }

  private async serialize<T>(planId: string, write: () => Promise<T>): Promise<T> {
    // Case-fold the queue key so case-insensitive filesystems cannot give one file two independent writers.
    const key = this.filePath(planId).toLowerCase();
    const next = (planWrites.get(key) ?? Promise.resolve()).then(write);
    const done = next.then(() => undefined, () => undefined);
    planWrites.set(key, done);
    try {
      return await next;
    } finally {
      if (planWrites.get(key) === done) planWrites.delete(key);
    }
  }

  /** Sanitizes the record and writes it; the caller holds `exclusive` for the plan. */
  private async writePlan(record: PersistedPlanRecord, extraSecrets: string[]): Promise<PersistedPlanRecord> {
    const plan = sanitizePlan(record, extraSecrets);
    await this.writeContent(plan.plan_id, validateSerializedPlanSize(plan));
    return plan;
  }

  /**
   * Atomically replaces the plan file with `content` (already sanitized and size-checked): temporary file, fsync, rename, then an
   * fsync of the plans directory, so an acknowledged plan write survives a crash.
   */
  private async writeContent(planId: string, content: string): Promise<void> {
    const path = this.filePath(planId);
    await mkdir(this.plansDir, { recursive: true, mode: 0o700 });
    if (!(await this.realDirectoryExists())) throw new Error("Plan ledger directory must be a real directory.");
    const temp = `${path}.${randomUUID()}.tmp`;
    const handle = await open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await syncDirectory(this.plansDir);
  }

  async savePlan(record: PersistedPlanRecord, extraSecrets: string[] = []): Promise<void> {
    assertPlanId(record.plan_id);
    // Sanitized and size-checked before touching storage, so an oversized plan is refused without waiting for a lock.
    const plan = sanitizePlan(structuredClone(record), extraSecrets);
    const content = validateSerializedPlanSize(plan);
    await this.exclusive(plan.plan_id, () => this.writeContent(plan.plan_id, content));
  }

  async loadPlan(planId: string): Promise<PersistedPlanRecord | undefined> {
    const path = this.filePath(planId);
    if (!(await this.realDirectoryExists())) return undefined;
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.size > MAX_PLAN_BYTES) return undefined;
      const handle = await open(path, SAFE_READ_FLAGS);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_PLAN_BYTES) return undefined;
        if (!constants.O_NOFOLLOW) {
          const current = await lstat(path);
          if (!current.isFile() || !sameFileVersion(current, info)) return undefined;
        }
        const bytes = Buffer.allocUnsafe(info.size);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
          if (bytesRead === 0) return undefined;
          length += bytesRead;
        }
        const final = await handle.stat();
        if (info.size !== final.size || info.mtimeMs !== final.mtimeMs) return undefined;
        const parsed = planSchema.safeParse(JSON.parse(bytes.toString("utf8")));
        return parsed.success && parsed.data.plan_id === planId ? parsed.data : undefined;
      } finally {
        await handle.close();
      }
    } catch {
      // Like stored job metadata, a missing, unreadable or malformed plan is unavailable.
      return undefined;
    }
  }

  /**
   * M9: the plan, or undefined ONLY when its file provably does not exist (`ENOENT`). Any other failure throws (`EACCES`, `EPERM`,
   * `EIO`, `EMFILE`, a symlink or non-file in its place, an oversized, changing, unparsable or invalid record), so a caller that must
   * never mistake an unreadable plan for an absent one (giving back a review-round hold) keeps its retry state instead.
   */
  private async loadPlanStrict(planId: string): Promise<PersistedPlanRecord | undefined> {
    const path = this.filePath(planId);
    let entry: Stats;
    try {
      entry = await lstat(path);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    if (!entry.isFile()) throw new Error(`Plan ${planId} is not a regular file; refusing to read it.`);
    if (entry.size > MAX_PLAN_BYTES) throw new Error(`Plan ${planId} exceeds ${MAX_PLAN_BYTES} bytes.`);
    let handle: FileHandle;
    try {
      handle = await open(path, SAFE_READ_FLAGS);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_PLAN_BYTES) throw new Error(`Plan ${planId} is not a readable regular file within ${MAX_PLAN_BYTES} bytes.`);
      if (!constants.O_NOFOLLOW) {
        const current = await lstat(path);
        if (!current.isFile() || !sameFileVersion(current, info)) throw new Error(`Plan ${planId} changed while it was opened.`);
      }
      const bytes = Buffer.allocUnsafe(info.size);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) throw new Error(`Plan ${planId} was cut short while it was read.`);
        length += bytesRead;
      }
      const final = await handle.stat();
      if (info.size !== final.size || info.mtimeMs !== final.mtimeMs) throw new Error(`Plan ${planId} changed while it was read.`);
      let raw: unknown;
      try {
        raw = JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        throw new Error(`Plan ${planId} is not valid JSON.`, { cause: error });
      }
      const parsed = planSchema.safeParse(raw);
      if (!parsed.success || parsed.data.plan_id !== planId) throw new Error(`Plan ${planId} is malformed.`);
      return parsed.data;
    } finally {
      await handle.close();
    }
  }

  /**
   * Plan IDs of the top-level `<id>.json` files. Directories are never entered, so the lock directory (`.locks`) and the
   * lineage store (`lineage/`, with its own `.locks`) are never listed, loaded or pruned as plans.
   */
  private async *planIds(): AsyncGenerator<string> {
    if (!(await this.realDirectoryExists())) return;
    const directory = await opendir(this.plansDir).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!directory) return;
    for await (const entry of directory) {
      if (entry.name === LINEAGE_DIR_NAME || entry.name === LOCKS_DIR_NAME) continue;
      if (!entry.isFile() || !entry.name.endsWith(PLAN_SUFFIX)) continue;
      const id = entry.name.slice(0, -PLAN_SUFFIX.length);
      if (SAFE_PLAN_ID.test(id)) yield id;
    }
  }

  async listPlans(limit = DEFAULT_LIST_LIMIT): Promise<PersistedPlanRecord[]> {
    const max = Math.max(0, Math.min(MAX_LIST_LIMIT, Math.floor(limit)));
    if (!max) return [];
    const records: PersistedPlanRecord[] = [];
    for await (const id of this.planIds()) {
      const plan = await this.loadPlan(id);
      if (!plan || (records.length === max && compareNewest(plan, records[max - 1]) >= 0)) continue;
      records.push(plan);
      records.sort(compareNewest);
      if (records.length > max) records.pop();
    }
    return records;
  }

  async updatePlan(
    planId: string,
    updater: (plan: PersistedPlanRecord) => PersistedPlanRecord | void,
    extraSecrets: string[] = [],
  ): Promise<PersistedPlanRecord | undefined> {
    return this.updateStoredPlan(planId, updater, extraSecrets, false);
  }

  /**
   * `updatePlan`; with `strict`, the plan is read by `loadPlanStrict`, so only a plan that provably does not exist is a no-op and
   * any read failure rejects.
   */
  private async updateStoredPlan(
    planId: string,
    updater: (plan: PersistedPlanRecord) => PersistedPlanRecord | void,
    extraSecrets: string[],
    strict: boolean,
  ): Promise<PersistedPlanRecord | undefined> {
    assertPlanId(planId);
    // Nothing to update: do not create the ledger (or its lock directory) just to find that out.
    if (!(await this.realDirectoryExists())) return undefined;
    // The read, the update and the write all happen while the plan is locked against other processes.
    return this.exclusive(planId, async () => {
      const previous = strict ? await this.loadPlanStrict(planId) : await this.loadPlan(planId);
      if (!previous) return undefined;
      const plan = updater(previous) ?? previous;
      if (plan.plan_id !== planId) throw new Error("Cannot change a plan ID during an update.");
      return this.writePlan({ ...plan, updated_at: new Date().toISOString() }, extraSecrets);
    });
  }

  async updateNode(
    planId: string,
    subtaskId: string,
    patch: Partial<PlanNodeState>,
    extraSecrets: string[] = [],
  ): Promise<PersistedPlanRecord | undefined> {
    const edit = structuredClone(patch);
    return this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) throw new Error("Unknown plan subtask ID.");
      const priorJob = latestJobId(node.state);
      const state = { ...node.state, ...edit };
      if (edit.job_ids || edit.latest_job_id) {
        state.job_ids = [...new Set([
          ...(node.state.job_ids ?? []), ...(node.state.latest_job_id ? [node.state.latest_job_id] : []),
          ...(edit.job_ids ?? []), ...(edit.latest_job_id ? [edit.latest_job_id] : []),
        ])];
      }
      const nextJob = latestJobId(state);
      // A new attempt keeps the history and counters, but needs its own outcome and cleanup evidence.
      node.state = {
        ...(priorJob !== undefined && nextJob !== priorJob ? {
          latest_job_id: state.latest_job_id, attempts: state.attempts, reroutes: state.reroutes,
          refusal_reroutes: state.refusal_reroutes,
          ...edit,
          job_ids: state.job_ids,
        } : state),
        updated_at: edit.updated_at ?? new Date().toISOString(),
      };
    }, extraSecrets);
  }

  /**
   * After orphan reconciliation marked `record` (a job whose orchestrator died) failed: marks its plan node failed as well, but
   * only while that job is still the node's latest attempt and the node still says it is queued or running. A newer attempt, a
   * node that already reached a terminal status, an unknown plan or subtask, and a record that is not terminal are left alone,
   * so the call is idempotent and can never overwrite a live retry. Returns whether the node changed.
   *
   * F15: in the same write, every review-round hold of the interrupted job is given back (as `releaseReviewRound` with its job ID
   * would): the job never recorded a verdict (its node was still queued or running), so the round it held was never spent. A
   * version another job still holds stays reserved. `maxRounds` only decides whether a `refused` flag is cleared. F9 (R2): when a
   * newer attempt already replaced the job as the node's latest, the job's holds are still given back (the node is untouched);
   * the call then reports a change only if a hold was released.
   */
  async reconcileInterruptedJob(
    record: Pick<JobRecord, "job_id" | "status" | "plan_id" | "subtask_id" | "finished_at">, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
  ): Promise<boolean> {
    const { plan_id: planId, subtask_id: subtaskId } = record;
    if (planId === undefined || subtaskId === undefined || !SAFE_PLAN_ID.test(planId) || record.status !== "failed") return false;
    let changed = false;
    await this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return;
      // F9 (R2): a newer attempt replacing the node's latest job never traps the interrupted job's review holds: they are given
      // back before the latest-attempt check (the node itself is left alone).
      if (latestJobId(node.state) !== record.job_id) {
        if (releaseJobReviewHolds(plan, record.job_id, maxRounds)) changed = true;
        return;
      }
      if (node.state.status !== undefined && node.state.status !== "queued" && node.state.status !== "running") return;
      node.state = { ...node.state, status: "failed", updated_at: record.finished_at ?? new Date().toISOString() };
      releaseJobReviewHolds(plan, record.job_id, maxRounds);
      changed = true;
    });
    return changed;
  }

  /**
   * Reserves the review round an artifact version needs, under the plan's cross-process lock. A version that already holds a
   * round (a duplicate launch, a restart, or a parallel reviewer of the same artifact) gets the same round back, so repeated
   * launches never mint extra rounds. A new version beyond the cap (`defaults.max_review_rounds`, tightened by the plan's
   * workflow tier) is refused (`exhausted`) and nothing is written. Once the budget is spent, a reviewer that already holds a
   * blocking verdict on this exact version cannot relaunch it: the final verdict stays. Another required reviewer's first pass
   * on the version stays valid.
   */
  async reserveReviewRound(
    planId: string, artifactId: string, versionKey: string, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
    opts: { reviewerId?: string; upstreamId?: string; jobId?: string; bonusRound?: boolean } = {},
  ): Promise<ReviewRoundReservation | undefined> {
    let outcome: ReviewRoundReservation | undefined;
    await this.updatePlan(planId, (plan) => {
      // `bonusRound`: the artifact's review lineage granted its single earned confirmation round, one past the plan's cap.
      const cap = effectiveRoundCap(plan, maxRounds) + (opts.bonusRound === true ? 1 : 0);
      const rounds = plan.review_rounds ??= Object.create(null) as Record<string, ReviewRoundEntry>;
      const entry = Object.hasOwn(rounds, artifactId) ? rounds[artifactId] : { versions: [] };
      const known = entry.versions.indexOf(versionKey);
      if (known >= 0) {
        const spent = entry.versions.length >= cap;
        if (spent && opts.reviewerId !== undefined && holdsFinalBlockingVerdict(plan, opts.reviewerId, opts.upstreamId, versionKey)) {
          outcome = { round: known + 1, max_rounds: cap, already_reserved: true, exhausted: true, reason: "final_verdict" };
          return;
        }
        const held = opts.jobId !== undefined ? addHolder(entry, versionKey, opts.jobId, true) : false;
        if (held) Object.defineProperty(rounds, artifactId, { value: entry, enumerable: true, writable: true, configurable: true });
        outcome = { round: known + 1, max_rounds: cap, already_reserved: true, exhausted: false, ...(held ? { held } : {}) };
      } else if (entry.versions.length >= cap) {
        const previouslyRefused = entry.refused === true;
        entry.refused = true;
        Object.defineProperty(rounds, artifactId, { value: entry, enumerable: true, writable: true, configurable: true });
        outcome = {
          round: entry.versions.length + 1, max_rounds: cap, already_reserved: false, exhausted: true, reason: "round_cap",
          previously_refused: previouslyRefused,
        };
      } else {
        entry.versions.push(versionKey);
        const held = opts.jobId !== undefined ? addHolder(entry, versionKey, opts.jobId, false) : false;
        Object.defineProperty(rounds, artifactId, { value: entry, enumerable: true, writable: true, configurable: true });
        outcome = { round: entry.versions.length, max_rounds: cap, already_reserved: false, exhausted: false, added: true, ...(held ? { held } : {}) };
      }
    });
    return outcome;
  }

  /**
   * Undoes a reservation that was never used because the run was refused afterwards (a capacity rejection must not spend a round).
   * With a `jobId`, only that admission's hold is removed, and the version itself only when no other admitted job (a peer reviewer
   * of the same artifact) holds it; without one, the newest version is removed as before.
   *
   * M9: a plan whose file provably does not exist has no hold to give back (a no-op); any other read failure rejects, so the caller
   * keeps its pending-release marker and retries instead of forgetting a hold that is still in the plan.
   */
  async releaseReviewRound(
    planId: string, artifactId: string, versionKey: string, jobId?: string, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
  ): Promise<void> {
    await this.updateStoredPlan(planId, (plan) => {
      const rounds = plan.review_rounds;
      const entry = rounds && Object.hasOwn(rounds, artifactId) ? rounds[artifactId] : undefined;
      if (!entry) return;
      if (jobId === undefined) {
        if (entry.versions.at(-1) === versionKey && (entry.holders?.[versionKey]?.length ?? 0) === 0) entry.versions.pop();
      } else if (!releaseVersionHolder(entry, versionKey, jobId)) {
        return;
      }
      clearRefusedBelowCap(plan, entry, maxRounds);
    }, [], true);
  }

  /**
   * Atomically spends the single CONTENT_REFUSAL reroute of a logical subtask. The check and the write happen under the
   * plan's cross-process lock against the refusal being rerouted and the subtask's current state, so two concurrent (or
   * restarted) admissions can never both pass.
   */
  async reserveRefusalReroute(
    planId: string, subtaskId: string, refusedJobId: string, max = 1,
  ): Promise<{ ok: true; previous: number } | { ok: false; reason: "spent" | "state_changed" | "unknown" }> {
    let outcome: { ok: true; previous: number } | { ok: false; reason: "spent" | "state_changed" | "unknown" } = { ok: false, reason: "unknown" };
    await this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node) return;
      const previous = node.state.refusal_reroutes ?? 0;
      if (previous >= max) {
        outcome = { ok: false, reason: "spent" };
        return;
      }
      if (latestJobId(node.state) !== refusedJobId) {
        outcome = { ok: false, reason: "state_changed" };
        return;
      }
      node.state = { ...node.state, refusal_reroutes: previous + 1, updated_at: new Date().toISOString() };
      outcome = { ok: true, previous };
    });
    return outcome;
  }

  /** Gives a reserved refusal reroute back when the admission failed before any job was queued. */
  async releaseRefusalReroute(planId: string, subtaskId: string, previous: number): Promise<void> {
    await this.updatePlan(planId, (plan) => {
      const node = Object.hasOwn(plan.nodes, subtaskId) ? plan.nodes[subtaskId] : undefined;
      if (!node || (node.state.refusal_reroutes ?? 0) !== previous + 1) return;
      const { refusal_reroutes: _spent, ...rest } = node.state;
      node.state = previous > 0 ? { ...rest, refusal_reroutes: previous } : rest;
    });
  }

  async markIntegrated(
    planId: string,
    jobIds: string[],
    opts: { cleaned?: boolean; integrationId?: string; candidateSha?: string } = {},
  ): Promise<PersistedPlanRecord | undefined> {
    const jobs = new Set(jobIds);
    return this.updatePlan(planId, (plan) => {
      markJobs(plan, jobs, { integrated: true, ...(opts.cleaned ? { cleaned: true } : {}) });
      if (opts.integrationId !== undefined) {
        const prior = plan.integrations?.find((entry) => entry.integration_id === opts.integrationId);
        upsertIntegration(plan, {
          ...prior, integration_id: opts.integrationId, candidate_sha: opts.candidateSha ?? prior?.candidate_sha,
          job_ids: [...jobs], status: "applied", created_at: prior?.created_at ?? new Date().toISOString(),
        });
      }
    });
  }

  async markCleaned(planId: string, jobIds: string[]): Promise<PersistedPlanRecord | undefined> {
    const jobs = new Set(jobIds);
    return this.updatePlan(planId, (plan) => markJobs(plan, jobs, { cleaned: true }));
  }

  async recordIntegration(planId: string, entry: PlanIntegration): Promise<PersistedPlanRecord | undefined> {
    const snapshot = structuredClone(entry);
    return this.updatePlan(planId, (plan) => upsertIntegration(plan, snapshot));
  }

  /**
   * Removes expired plans (past `expires_at` or older than `retentionDays`), then the oldest ones while the ledger exceeds
   * `maxTotalBytes`. `activePlanIds` are never removed. A plan whose `context_id` is in `activeContextIds` (its task still has
   * recent jobs) never counts as expired, so a multi-hour workstream keeps its plan and review-round state; it can still be
   * removed under the size cap like any other plan. With `contextScanComplete: false` (the scan behind `activeContextIds` could not
   * read every job), no plan with a `context_id` counts as expired at all: an unknown context is never judged idle.
   */
  async pruneOldPlans(opts: {
    retentionDays: number; maxTotalBytes: number; activePlanIds?: ReadonlySet<string>; activeContextIds?: ReadonlySet<string>;
    contextScanComplete?: boolean; now?: number;
  }): Promise<{ removed: number; freedBytes: number }> {
    const now = opts.now ?? Date.now();
    const candidates: Array<{ id: string; info: Stats; date: number; expired: boolean }> = [];
    let totalBytes = 0;
    let removed = 0;
    let freedBytes = 0;
    const activeIds = new Set(Array.from(opts.activePlanIds ?? [], (id) => id.toLowerCase()));
    for await (const id of this.planIds()) {
      const info = await lstat(this.filePath(id)).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (!info?.isFile()) continue;
      totalBytes += info.size;
      if (activeIds.has(id.toLowerCase())) continue;
      const plan = await this.loadPlan(id);
      const date = planTimestamp(plan, info.mtimeMs);
      const contextActive = plan?.context_id !== undefined &&
        (opts.contextScanComplete === false || opts.activeContextIds?.has(plan.context_id) === true);
      const expired = !contextActive && ((timestamp(plan?.expires_at) ?? Infinity) <= now ||
        (opts.retentionDays > 0 && now - date > opts.retentionDays * DAY_MS));
      candidates.push({ id, date, info, expired });
    }
    candidates.sort((a, b) => Number(b.expired) - Number(a.expired) || a.date - b.date || a.id.localeCompare(b.id));
    for (const { id, info, expired } of candidates) {
      if (!expired && !(opts.maxTotalBytes > 0 && totalBytes > opts.maxTotalBytes)) break;
      await this.serialize(id, async () => {
        if (!(await this.realDirectoryExists()) || opts.activePlanIds?.has(id)) return;
        // Locked like a write, so another process cannot save between the version check and the deletion.
        await this.withPlanLock(id, async () => {
          try {
            const path = this.filePath(id);
            const current = await lstat(path);
            // A save after the scan supersedes the deletion decision.
            if (!current.isFile() || !sameFileVersion(info, current)) return;
            await unlink(path);
          } catch (error) {
            if (missing(error)) return;
            throw error;
          }
          removed++;
          freedBytes += info.size;
          totalBytes -= info.size;
        });
      });
    }
    return { removed, freedBytes };
  }
}

function latestJobId(state: PlanNodeState): string | undefined {
  return state.latest_job_id ?? state.job_ids?.at(-1);
}

function markJobs(plan: PersistedPlanRecord, jobs: ReadonlySet<string>, patch: PlanNodeState): void {
  const updated_at = new Date().toISOString();
  for (const node of Object.values(plan.nodes)) {
    const jobId = latestJobId(node.state);
    if (jobId !== undefined && jobs.has(jobId)) node.state = { ...node.state, ...patch, updated_at };
  }
}

function upsertIntegration(plan: PersistedPlanRecord, entry: PlanIntegration): void {
  const integrations = plan.integrations ??= [];
  const index = integrations.findIndex((prior) => prior.integration_id === entry.integration_id);
  if (index === -1) integrations.push(entry);
  else integrations[index] = entry;
}

/**
 * Records `jobId` as a holder of `versionKey`. A version that was already reserved with no tracked holders first gets the
 * untracked placeholder, so rolling back this job can never remove a version an earlier (committed) admission reserved.
 */
function addHolder(entry: ReviewRoundEntry, versionKey: string, jobId: string, alreadyReserved: boolean): boolean {
  const holders = entry.holders ??= Object.create(null) as Record<string, string[]>;
  const current = Object.hasOwn(holders, versionKey) ? holders[versionKey] : alreadyReserved ? [UNTRACKED_HOLDER] : [];
  if (current.includes(jobId)) return false;
  Object.defineProperty(holders, versionKey, { value: [...current, jobId], enumerable: true, writable: true, configurable: true });
  return true;
}

/**
 * Removes `jobId` from the holders of `versionKey`; the version itself is removed once no holder remains (an untracked placeholder
 * is never removed). Returns true only when the version was removed.
 */
function releaseVersionHolder(entry: ReviewRoundEntry, versionKey: string, jobId: string): boolean {
  const holders = entry.holders && Object.hasOwn(entry.holders, versionKey) ? entry.holders[versionKey] : undefined;
  if (!holders) return false;
  const remaining = holders.filter((holder) => holder !== jobId);
  if (remaining.length > 0) {
    entry.holders![versionKey] = remaining;
    return false;
  }
  delete entry.holders![versionKey];
  if (Object.keys(entry.holders!).length === 0) delete entry.holders;
  entry.versions = entry.versions.filter((version) => version !== versionKey);
  return true;
}

/**
 * `refused` records that a new version was turned away because every round was spent. A round that was only held for a
 * reservation that has now been given back never really spent the budget: the flag is recomputed from the rounds that remain,
 * so a rolled-back reservation cannot leave the artifact out of rounds for good.
 */
function clearRefusedBelowCap(plan: PersistedPlanRecord, entry: ReviewRoundEntry, maxRounds: number): void {
  if (entry.refused === true && entry.versions.length < effectiveRoundCap(plan, maxRounds)) delete entry.refused;
}

/** F15: gives back every review-round hold `jobId` (an interrupted job that recorded no verdict) has on any artifact of `plan`. */
function releaseJobReviewHolds(plan: PersistedPlanRecord, jobId: string, maxRounds: number): boolean {
  let released = false;
  for (const entry of Object.values(plan.review_rounds ?? {})) {
    const held = Object.entries(entry.holders ?? {}).filter(([, holders]) => holders.includes(jobId)).map(([versionKey]) => versionKey);
    let removed = false;
    for (const versionKey of held) removed = releaseVersionHolder(entry, versionKey, jobId) || removed;
    if (removed) clearRefusedBelowCap(plan, entry, maxRounds);
    released ||= removed;
  }
  return released;
}

/**
 * Review rounds the plan's artifacts get: `maxRounds` (`defaults.max_review_rounds`), tightened by the workflow tier's repair
 * allowance (one initial review plus `repair_allowance` repair rounds) when the plan carries a policy.
 */
export function effectiveRoundCap(plan: Pick<PersistedPlanRecord, "workflow_policy">, maxRounds: number = DEFAULT_MAX_REVIEW_ROUNDS): number {
  const cap = Math.max(1, Math.floor(maxRounds));
  const allowance = plan.workflow_policy?.repair_allowance;
  return allowance === undefined ? cap : Math.min(cap, Math.max(1, Math.floor(allowance) + 1));
}

const versionKeyOf = (seen: ReviewedUpstream): string => [seen.job_id ?? "", seen.result_commit ?? "", seen.artifact_fingerprint ?? ""].join("|");

/**
 * Combined set version key for the cross-deliverable `coherence` review: captures every non-review upstream artifact it read,
 * sorted deterministically, so changing any one deliverable produces a new set version while leaving all unchanged keeps the same key.
 */
export function coherenceSetVersionKey(
  nodes: Readonly<Record<string, PersistedPlanNode>>,
  reviewed: Readonly<Record<string, ReviewedUpstream>>,
): string {
  const pairs: string[] = [];
  for (const [upstreamId, seen] of Object.entries(reviewed)) {
    const upstream = Object.hasOwn(nodes, upstreamId) ? nodes[upstreamId] : undefined;
    if (!upstream || isReviewNode(upstream)) continue;
    pairs.push(`${logicalArtifactId(nodes, upstreamId)}=${versionKeyOf(seen)}`);
  }
  pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `set:${pairs.join(";")}`;
}

/** True when the reviewer's recorded, completed verdict on exactly this artifact version is not an approval. */
function holdsFinalBlockingVerdict(plan: PersistedPlanRecord, reviewerId: string, upstreamId: string | undefined, versionKey: string): boolean {
  const reviewer = Object.hasOwn(plan.nodes, reviewerId) ? plan.nodes[reviewerId] : undefined;
  if (!reviewer || reviewer.state.status !== "completed" || reviewer.state.verdict_decision === undefined ||
    reviewer.state.verdict_decision === "approve") return false;
  const seenByReviewer = reviewer.state.reviewed_upstream ?? {};
  // M14: a cross-deliverable coherence review's final blocking verdict is evaluated against the combined version of the whole set.
  if (reviewerId === COHERENCE_NODE_ID && versionKey.startsWith("set:")) {
    return coherenceSetVersionKey(plan.nodes, seenByReviewer) === versionKey;
  }
  const candidates = upstreamId !== undefined && Object.hasOwn(seenByReviewer, upstreamId) ? [seenByReviewer[upstreamId]] : Object.values(seenByReviewer);
  return candidates.some((seen) => versionKeyOf(seen) === versionKey);
}

export type PlanNextAction = { tool: "orch_run" | "orch_integrate"; args: Record<string, unknown>; reason: string };

export interface PlanProgressSummary {
  plan_id: string;
  total_nodes: number;
  completed_nodes: number;
  running_nodes: number;
  queued_nodes: number;
  failed_nodes: number;
  pending_nodes: number;
  waves: string[][];
  ready: string[];
  blocked: Record<string, string[]>;
  failed_blocking: string[];
  unintegrated: string[];
  unverified: string[];
  stalled_jobs: string[];
  /**
   * Completed reviews whose upstream job or captured commit changed after they were recorded: they approve nothing,
   * block integration and downstream work, and need to run again. Always set by `computePlanProgress`.
   */
  stale_reviews?: string[];
  /**
   * Artifacts whose review rounds hit `defaults.max_review_rounds` while a review still has open blockers or is stale. The
   * server returns REVIEW_EXHAUSTED for them, refuses integration, and never approves on its own: escalate to the user.
   */
  review_exhausted?: string[];
  /** Rounds spent per reviewed artifact; present when any review round was reserved. */
  review_rounds?: Record<string, { round: number; max_rounds: number }>;
  next_actions: PlanNextAction[];
}

/** Optional evidence `computePlanProgress` and `evaluateNodePrerequisite` cannot read from the plan alone. */
export interface PlanProgressOptions {
  /**
   * Current artifact fingerprint per author subtask, read by the caller (worktree digest or a snapshot tree of the shared
   * checkout). A review whose recorded fingerprint differs is stale. Without an entry, a worktree author's own digest is used.
   */
  currentFingerprints?: Readonly<Record<string, string>>;
  /** `defaults.max_review_rounds`; default 3. */
  maxReviewRounds?: number;
  /**
   * The durable review lineages' exhaustion decision, authoritative over the plan's own round count: artifacts in `tracked` follow
   * their lineage (listed in `exhausted` or not), so `review_exhausted`, `ready` and `next_actions` agree with admission and
   * integration. Artifacts not tracked by a lineage keep the plan's own decision.
   */
  lineageExhaustion?: { tracked: readonly string[]; exhausted: readonly string[] };
}

/** Whether a dependency lets its dependents start; `blocking` means it can only change by running it again. */
export interface NodePrerequisiteResult {
  satisfied: boolean;
  reason?: string;
  blocking?: boolean;
}

type NodeProgress = { node: PersistedPlanNode; state: PlanNodeState; job?: JobRecord };

function verdictDecision(job: JobRecord | undefined): PlanNodeState["verdict_decision"] {
  const output = job?.result?.structured;
  if (typeof output !== "object" || output === null || !("decision" in output)) return undefined;
  const { decision } = output;
  return decision === "approve" || decision === "request_changes" || decision === "block" ? decision : undefined;
}

function newerJob(a: JobRecord, b: JobRecord): number {
  return (timestamp(a.created_at) ?? 0) - (timestamp(b.created_at) ?? 0) || a.version - b.version ||
    a.job_id.localeCompare(b.job_id);
}

/** Live jobs per node. With no `planId`, a job counts for the subtask it names whatever plan it belongs to. */
function planJobs(
  planId: string | undefined, planNodes: Record<string, PersistedPlanNode>, order: readonly string[],
  jobsById: ReadonlyMap<string, JobRecord> | undefined,
) {
  const byNode = new Map<string, Map<string, JobRecord>>();
  const stalled = new Set<string>();
  const add = (id: string, job: JobRecord) => {
    if (!byNode.has(id)) byNode.set(id, new Map());
    byNode.get(id)!.set(job.job_id, job);
    if ((job.status === "running" || job.status === "queued") && job.stall_signal) stalled.add(job.job_id);
  };
  for (const job of jobsById?.values() ?? []) {
    if ((planId === undefined || job.plan_id === planId) && job.subtask_id !== undefined &&
      Object.hasOwn(planNodes, job.subtask_id)) {
      add(job.subtask_id, job);
    }
  }
  for (const id of order) {
    const state = planNodes[id].state;
    for (const jobId of [...(state.job_ids ?? []), ...(state.latest_job_id ? [state.latest_job_id] : [])]) {
      const job = jobsById?.get(jobId);
      if (job && (job.plan_id === undefined || planId === undefined || job.plan_id === planId) &&
        (job.subtask_id === undefined || job.subtask_id === id)) add(id, job);
    }
  }
  return { byNode, stalled };
}

function overlayNode(node: PersistedPlanNode, jobs: ReadonlyMap<string, JobRecord> | undefined): NodeProgress {
  const recordedId = latestJobId(node.state);
  const recorded = recordedId === undefined ? undefined : jobs?.get(recordedId);
  const olderIds = new Set(node.state.job_ids);
  let job = recorded;
  for (const live of jobs?.values() ?? []) {
    if (live.job_id === recordedId || olderIds.has(live.job_id)) continue;
    if (recordedId !== undefined && !recorded &&
      (timestamp(live.created_at) ?? 0) <= (timestamp(node.state.updated_at) ?? 0)) continue;
    if (!job || newerJob(live, job) > 0) job = live;
  }
  if (!job) return { node, state: node.state };
  const saved = recordedId === undefined || job.job_id === recordedId ? node.state : {};
  return {
    node, job,
    state: {
      ...saved, latest_job_id: job.job_id, status: job.status, contract: job.result?.contract ?? saved.contract,
      verdict_decision: verdictDecision(job) ?? saved.verdict_decision,
      verification_status: job.verification?.status ?? saved.verification_status,
      integrated: saved.integrated || job.worktree?.integrated,
    },
  };
}

/** Every node of a plan with its live job (if any) laid over the persisted state. */
function overlayNodes(
  planId: string | undefined, planNodes: Record<string, PersistedPlanNode>, order: readonly string[],
  jobsById: ReadonlyMap<string, JobRecord> | undefined,
) {
  const { byNode, stalled } = planJobs(planId, planNodes, order, jobsById);
  const nodes = new Map(order.map((id) => [id, overlayNode(planNodes[id], byNode.get(id))]));
  return { nodes, stalled };
}

function dependencyFailure(id: string, state: PlanNodeState): string[] {
  const reasons: string[] = [];
  if (state.status && FAILED_STATUSES.has(state.status)) reasons.push(`Dependency ${id} ${state.status}.`);
  if (state.contract === "invalid") reasons.push(`Dependency ${id} has an invalid contract.`);
  if (state.verdict_decision && state.verdict_decision !== "approve") {
    reasons.push(`Dependency ${id} returned verdict ${state.verdict_decision}.`);
  }
  return reasons;
}

/** The commit an attempt's worktree result was captured into: the live job's, else the persisted one. */
function artifactCommit({ state, job }: NodeProgress): string | undefined {
  return job?.worktree?.result_commit ?? state.captured_commit;
}

/**
 * Why a completed review's recorded approval no longer holds: an upstream it named is gone, or that upstream's latest
 * job or captured commit differs from the one the review saw. A recorded commit that can no longer be confirmed counts
 * as changed, so an approval is never trusted on missing evidence.
 */
function staleReviewReason(
  id: string, review: NodeProgress, nodes: ReadonlyMap<string, NodeProgress>, fingerprints?: PlanProgressOptions["currentFingerprints"],
): string | undefined {
  const reviewed = review.state.reviewed_upstream;
  if (review.state.status !== "completed" || !reviewed) return undefined;
  for (const [upstreamId, seen] of Object.entries(reviewed)) {
    const upstream = nodes.get(upstreamId);
    if (!upstream) return `Review ${id} approved ${upstreamId}, which is no longer in the plan; re-run the review.`;
    if (seen.job_id !== undefined && seen.job_id !== latestJobId(upstream.state)) {
      return `Review ${id} saw an earlier attempt of ${upstreamId}; re-run the review.`;
    }
    if (seen.result_commit !== undefined && seen.result_commit !== artifactCommit(upstream)) {
      return `Review ${id} saw an earlier artifact of ${upstreamId}; re-run the review.`;
    }
    // The artifact itself changed after the verdict (an edit by a worker, a repair or the host). A caller that supplies
    // fingerprints is asking for the verifying check, so a recorded fingerprint that cannot be re-read fails closed: an
    // approval is never trusted on missing evidence. A sync caller without fingerprints (a shared checkout it cannot read) claims nothing.
    const current = currentFingerprint(upstreamId, upstream, fingerprints, seen.artifact_fingerprint);
    if (seen.artifact_fingerprint !== undefined && current === undefined && fingerprints !== undefined) {
      return `Review ${id} approved ${upstreamId} at a fingerprint that can no longer be re-read, so the approval cannot be verified; re-run the review.`;
    }
    if (seen.artifact_fingerprint !== undefined && current !== undefined && seen.artifact_fingerprint !== current) {
      return `Review ${id} approved an earlier state of ${upstreamId}, which was edited after the verdict; re-run the review.`;
    }
  }
  return undefined;
}

const SCOPED_FINGERPRINT_VALUE = /^s1:[a-f0-9]{64}$/;

/**
 * Key of a caller-supplied current fingerprint in ONE scheme (`s1` scoped, or `legacy` whole-tree) of an author: each recorded
 * review is compared in its own scheme, so a legacy reviewer of an upstream never forces a valid `s1:` approval of the same
 * upstream onto whole-tree comparison (or the other way round).
 */
export function fingerprintSchemeKey(upstreamId: string, recordedFingerprint: string): string {
  return `${upstreamId}\u0000${SCOPED_FINGERPRINT_VALUE.test(recordedFingerprint) ? "s1" : "legacy"}`;
}

/**
 * The artifact fingerprint of an author node right now, in the scheme of `recorded` when the caller supplied that scheme; else
 * the caller-supplied one, else its captured worktree digest.
 */
function currentFingerprint(
  id: string, progress: NodeProgress, fingerprints: PlanProgressOptions["currentFingerprints"], recorded?: string,
): string | undefined {
  if (fingerprints !== undefined && recorded !== undefined) {
    const schemed = fingerprintSchemeKey(id, recorded);
    if (Object.hasOwn(fingerprints, schemed)) return fingerprints[schemed];
  }
  if (fingerprints !== undefined && Object.hasOwn(fingerprints, id)) return fingerprints[id];
  return progress.job?.worktree?.artifact_digest ?? progress.state.artifact_digest;
}

function staleReviews(
  nodes: ReadonlyMap<string, NodeProgress>, fingerprints?: PlanProgressOptions["currentFingerprints"],
): Map<string, string> {
  const stale = new Map<string, string>();
  for (const [id, progress] of nodes) {
    const reason = staleReviewReason(id, progress, nodes, fingerprints);
    if (reason !== undefined) stale.set(id, reason);
  }
  return stale;
}

/**
 * The single prerequisite gate: a dependency is satisfied only when it completed, its declared contract is valid, a
 * `verdict` output approved, and the upstream jobs and commits a recorded review saw are still current.
 */
function prerequisiteOf(
  id: string, nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>,
): NodePrerequisiteResult {
  const dependency = nodes.get(id);
  if (!dependency) return { satisfied: false, reason: `Dependency ${id} is missing.`, blocking: true };
  const { node, state } = dependency;
  const failures = dependencyFailure(id, state);
  if (failures.length > 0) return { satisfied: false, reason: failures.join(" "), blocking: true };
  if (state.status !== "completed") {
    return { satisfied: false, reason: `Dependency ${id} is ${state.status ?? "pending"}.`, blocking: false };
  }
  if (node.output !== undefined && state.contract !== "valid") {
    return state.contract === "missing"
      ? { satisfied: false, reason: `Dependency ${id} returned no ${node.output} contract.`, blocking: true }
      : { satisfied: false, reason: `Dependency ${id} has no validated ${node.output} contract yet.`, blocking: false };
  }
  if (node.output === "verdict" && state.verdict_decision !== "approve") {
    return { satisfied: false, reason: `Dependency ${id} has no recorded approve verdict.`, blocking: false };
  }
  const staleReason = stale.get(id);
  if (staleReason !== undefined) return { satisfied: false, reason: staleReason, blocking: false };
  return { satisfied: true };
}

/** The prerequisite of one edge: an evidence-only edge to a verdict needs a completed valid verdict, any other edge the full gate. */
function edgePrerequisiteOf(
  item: PersistedPlanNode, dependency: string, nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>,
): NodePrerequisiteResult {
  const producer = nodes.get(dependency);
  return producer && isEvidenceOnlyEdge(item, dependency, producer.node) ? evidencePrerequisiteOf(dependency, nodes) : prerequisiteOf(dependency, nodes, stale);
}

/**
 * Whether dependency `node` lets its dependents start, judged on its persisted state with any live job from `jobsById`
 * laid over it (pass `opts.planId` so jobs of other plans with the same subtask ID are ignored). `allNodes` supplies the
 * upstream nodes a review recorded, to detect a stale approval. It is the same gate `computePlanProgress` applies.
 */
export function evaluateNodePrerequisite(
  node: PersistedPlanNode,
  allNodes: Record<string, PersistedPlanNode>,
  jobsById?: ReadonlyMap<string, JobRecord>,
  opts: { planId?: string; currentFingerprints?: PlanProgressOptions["currentFingerprints"] } = {},
): NodePrerequisiteResult {
  const planNodes: Record<string, PersistedPlanNode> = Object.create(null);
  for (const id of Object.keys(allNodes)) planNodes[id] = allNodes[id];
  planNodes[node.id] = node;
  const { nodes } = overlayNodes(opts.planId, planNodes, Object.keys(planNodes), jobsById);
  const reason = staleReviewReason(node.id, nodes.get(node.id)!, nodes, opts.currentFingerprints);
  return prerequisiteOf(node.id, nodes, reason === undefined ? new Map() : new Map([[node.id, reason]]));
}

/**
 * Whether an `inputs`-only edge can feed a dependent as evidence: the producer completed with a usable contract. Unlike
 * `evaluateNodePrerequisite`, a verdict of `request_changes` or `block` is fine here (a repair or delta review reads it) and a
 * stale approval does not matter: evidence is never an approval. Edges that gate (`depends_on`, `cwd_from`) still use the approval gate.
 */
export function evaluateEvidencePrerequisite(
  node: PersistedPlanNode,
  allNodes: Record<string, PersistedPlanNode>,
  jobsById?: ReadonlyMap<string, JobRecord>,
  opts: { planId?: string } = {},
): NodePrerequisiteResult {
  const planNodes: Record<string, PersistedPlanNode> = Object.create(null);
  for (const id of Object.keys(allNodes)) planNodes[id] = allNodes[id];
  planNodes[node.id] = node;
  const { nodes } = overlayNodes(opts.planId, planNodes, Object.keys(planNodes), jobsById);
  return evidencePrerequisiteOf(node.id, nodes);
}

function evidencePrerequisiteOf(id: string, nodes: ReadonlyMap<string, NodeProgress>): NodePrerequisiteResult {
  const { node, state } = nodes.get(id)!;
  if (state.status && FAILED_STATUSES.has(state.status)) {
    return { satisfied: false, reason: `Dependency ${node.id} ${state.status}.`, blocking: true };
  }
  if (state.status !== "completed") {
    return { satisfied: false, reason: `Dependency ${node.id} is ${state.status ?? "pending"}.`, blocking: false };
  }
  if (node.output !== undefined && state.contract !== "valid") {
    return state.contract === "missing" || state.contract === "invalid"
      ? { satisfied: false, reason: `Dependency ${node.id} returned no valid ${node.output} contract.`, blocking: true }
      : { satisfied: false, reason: `Dependency ${node.id} has no validated ${node.output} contract yet.`, blocking: false };
  }
  return { satisfied: true };
}

/**
 * Whether the edge from a subtask to its producer `dependency` is evidence only, never an approval gate: the producer outputs a
 * verdict and either the planner marked the edge (`evidence_only_inputs`: those edges also sit in `depends_on`, the effective
 * DAG) or no gating edge (`depends_on`, `cwd_from`, judged candidates) names it. A repair or delta re-review reads a
 * request_changes verdict through such an edge.
 */
export function isEvidenceOnlyEdge(
  item: Pick<PersistedPlanNode, "depends_on" | "cwd_from" | "judge_candidates" | "evidence_only_inputs">,
  dependency: string, producer: Pick<PersistedPlanNode, "output"> | undefined,
): boolean {
  if (producer?.output !== "verdict") return false;
  if (item.evidence_only_inputs?.includes(dependency)) return true;
  const gating = new Set([...(item.depends_on ?? []), ...(item.cwd_from ? [item.cwd_from] : []), ...(item.judge_candidates ?? [])]);
  return !gating.has(dependency);
}

/** Every producer a node reads from: `depends_on`, `inputs`, `cwd_from` and judged candidates. */
function producersOf(node: Pick<PersistedPlanNode, "depends_on" | "inputs" | "cwd_from" | "judge_candidates">): string[] {
  return [...new Set([
    ...(node.depends_on ?? []), ...(node.inputs ?? []).map(({ from }) => from),
    ...(node.cwd_from ? [node.cwd_from] : []), ...(node.judge_candidates ?? []),
  ])];
}

/**
 * The stale review (one of `stale`) that still gates a node reading from `dependency`: `dependency` itself or any ancestor reached
 * through APPROVAL edges only. An evidence-only edge (a repair or delta re-review reading a request_changes verdict) is never
 * crossed, so the original verdict behind it cannot demand a fresh approval downstream. Both `computePlanProgress` and the runner's
 * admission use this one walk, so "ready" and "may start" always agree.
 */
export function staleGatingAncestor(
  nodes: Readonly<Record<string, PersistedPlanNode>>, dependency: string, stale: ReadonlySet<string>,
): string | undefined {
  const pending = [dependency];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (stale.has(id)) return id;
    if (visited.has(id) || !Object.hasOwn(nodes, id)) continue;
    visited.add(id);
    const node = nodes[id];
    for (const producer of producersOf(node)) {
      const producerNode = Object.hasOwn(nodes, producer) ? nodes[producer] : undefined;
      if (!isEvidenceOnlyEdge(node, producer, producerNode)) pending.push(producer);
    }
  }
  return undefined;
}

function visitDependencies(
  start: string, edges: ReadonlyMap<string, readonly string[]>, visit: (id: string) => void,
): void {
  const seen = new Set([start]);
  const remaining = [...(edges.get(start) ?? [])];
  while (remaining.length > 0) {
    const id = remaining.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    visit(id);
    for (const next of edges.get(id) ?? []) if (!seen.has(next)) remaining.push(next);
  }
}

/**
 * A review can gate integration either by reviewing the change or by approving a prerequisite. A stale review gates
 * exactly like one that has not approved yet.
 */
function reviewBlockedNodes(nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>): Set<string> {
  const ancestors = new Map<string, readonly string[]>();
  const descendants = new Map<string, string[]>();
  for (const [id, { node }] of nodes) {
    ancestors.set(id, node.depends_on ?? []);
    for (const dep of node.depends_on ?? []) {
      if (!descendants.has(dep)) descendants.set(dep, []);
      descendants.get(dep)!.push(id);
    }
  }
  const blocked = new Set<string>();
  for (const [id, { node, state }] of nodes) {
    const isStale = stale.has(id);
    const needsVerdict = node.output === "verdict" || state.verdict_decision !== undefined;
    if (!isStale && !needsVerdict && (node.mode !== "readonly" || getRoleDefinition(node.task_type)?.category !== "review")) continue;
    if (!isStale && state.status === "completed" && dependencyFailure(id, state).length === 0 &&
      (!needsVerdict || state.verdict_decision === "approve")) continue;
    blocked.add(id);
    visitDependencies(id, ancestors, (related) => blocked.add(related));
    visitDependencies(id, descendants, (related) => blocked.add(related));
  }
  return blocked;
}

/** Changes to integrate: live worktree evidence, a staged or conflicting integration, or persisted capture evidence. */
function holdsChanges(
  state: PlanNodeState, job: JobRecord | undefined, integration: PlanIntegration["status"] | undefined,
): boolean {
  const worktree = job?.worktree;
  const persisted = state.has_changes ?? (state.captured_commit !== undefined ? true : undefined);
  return persisted === true || worktree?.dirty === true || (worktree?.changed_files?.length ?? 0) > 0 ||
    (worktree?.result_commit !== undefined && worktree.result_commit !== worktree.base_commit) ||
    integration === "staged" || integration === "conflict";
}

function runAction(plan: PersistedPlanRecord, id: string, node: PersistedPlanNode, reason: string): PlanNextAction {
  return {
    tool: "orch_run",
    args: {
      plan_id: plan.plan_id, subtask_id: id, async: true, prompt: node.prompt?.trim() ? node.prompt : node.title,
      ...(plan.cwd !== undefined ? { cwd: plan.cwd } : {}),
    },
    reason,
  };
}

/** A node that reviews or judges other work (the nodes whose rounds are counted). */
export function isReviewNode(node: Pick<PersistedPlanNode, "output" | "mode" | "task_type">): boolean {
  return node.output === "verdict" || (node.mode === "readonly" && getRoleDefinition(node.task_type)?.category === "review");
}

const MAX_ARTIFACT_CHAIN = 16;

/**
 * The write producers a review node reviews: its direct write upstreams, plus those behind readonly intermediaries or earlier
 * reviews, walking every producer edge (`depends_on`, `inputs`, `cwd_from`, judged candidates) transitively, exactly like the
 * runner's admission, so `ready`, stale-review reruns and integration suggestions agree with what admission would refuse.
 * Bounded naturally by the plan's own node count via `visited` (O(V + E)), so valid chains of any length are resolved completely.
 */
export function reviewedWriteProducers(nodes: Readonly<Record<string, PersistedPlanNode>>, reviewId: string): string[] {
  const start = Object.hasOwn(nodes, reviewId) ? nodes[reviewId] : undefined;
  if (!start) return [];
  const producers: string[] = [];
  const pending = [...producersOf(start)];
  const visited = new Set<string>([reviewId]);
  for (let next = 0; next < pending.length; next++) {
    const id = pending[next];
    if (visited.has(id) || !Object.hasOwn(nodes, id)) continue;
    visited.add(id);
    const node = nodes[id];
    if (node.mode !== "write" || isReviewNode(node)) {
      pending.push(...producersOf(node));
      continue;
    }
    producers.push(id);
  }
  return producers;
}

/**
 * The logical artifact a node belongs to. A repair node that depends on review nodes continues the artifact those reviews
 * checked, so every review round of one change (author, repair, repair again) shares one round budget under the author's ID.
 */
export function logicalArtifactId(nodes: Readonly<Record<string, PersistedPlanNode>>, id: string): string {
  let current = id;
  for (let step = 0; step < MAX_ARTIFACT_CHAIN; step++) {
    const node = Object.hasOwn(nodes, current) ? nodes[current] : undefined;
    if (!node || isReviewNode(node)) return current;
    const reviewed = (node.depends_on ?? []).flatMap((dep) => {
      const review = Object.hasOwn(nodes, dep) ? nodes[dep] : undefined;
      if (!review || !isReviewNode(review)) return [];
      return (review.depends_on ?? []).filter((upstream) => Object.hasOwn(nodes, upstream) && !isReviewNode(nodes[upstream]) &&
        upstream !== current);
    });
    if (reviewed.length === 0) return current;
    current = reviewed[0];
  }
  return current;
}

/**
 * Artifacts out of review rounds: a new round was refused, or the cap was reached and a review of the latest version still
 * blocks (a verdict that is not an approval) or went stale because the artifact changed again and would need another round.
 */
function exhaustedReviews(
  plan: PersistedPlanRecord, nodes: ReadonlyMap<string, NodeProgress>, stale: ReadonlyMap<string, string>, cap: number,
): string[] {
  const exhausted: string[] = [];
  for (const [artifactId, entry] of Object.entries(plan.review_rounds ?? {})) {
    if (entry.refused === true) {
      exhausted.push(artifactId);
      continue;
    }
    if (entry.versions.length < cap) continue;
    const latestVersion = entry.versions.at(-1);
    const latestJob = latestVersion?.split("|")[0];
    const reviews = [...nodes.values()].filter(({ node }) => {
      if (!isReviewNode(node)) return false;
      if (artifactId === COHERENCE_NODE_ID) return node.id === COHERENCE_NODE_ID;
      if (node.id === COHERENCE_NODE_ID) return false;
      // M33: match transitive write producers (author -> r1 -> ... -> r65 -> review) identically to admission and exhaustedReviewOf.
      const reviewed = [...(node.depends_on ?? []), ...reviewedWriteProducers(plan.nodes, node.id)];
      return reviewed.some((dep) => logicalArtifactId(plan.nodes, dep) === artifactId);
    });
    const blocking = reviews.some(({ node, state }) => stale.has(node.id) ||
      (state.verdict_decision !== undefined && state.verdict_decision !== "approve" &&
        (artifactId === COHERENCE_NODE_ID && latestVersion?.startsWith("set:")
          ? coherenceSetVersionKey(plan.nodes, state.reviewed_upstream ?? {}) === latestVersion
          : Object.values(state.reviewed_upstream ?? {}).some((seen) => seen.job_id === latestJob))));
    if (blocking) exhausted.push(artifactId);
  }
  return exhausted;
}

export function computePlanProgress(
  plan: PersistedPlanRecord, jobsById?: ReadonlyMap<string, JobRecord>, options: PlanProgressOptions = {},
): PlanProgressSummary {
  const { nodes, stalled } = overlayNodes(plan.plan_id, plan.nodes, plan.node_order, jobsById);
  const stale = staleReviews(nodes, options.currentFingerprints);
  const cap = effectiveRoundCap(plan, options.maxReviewRounds);
  const reviewExhausted = applyLineageExhaustion(exhaustedReviews(plan, nodes, stale, cap), options.lineageExhaustion);
  // A review of an exhausted artifact (or an exhausted cross-deliverable review itself) is an escalation, never a ready run. The
  // artifact is found through the same transitive producer walk admission uses, so a review behind a readonly intermediary (or an
  // earlier review) of an exhausted write producer is never ready either.
  const exhaustedReviewOf = (node: PersistedPlanNode): string | undefined => {
    if (!isReviewNode(node)) return undefined;
    if (reviewExhausted.includes(node.id)) return node.id;
    // The cross-deliverable coherence review is its own artifact with its own lineage (the runner never reserves it in a
    // deliverable's lineage), so only that lineage's exhaustion blocks it, never one exhausted deliverable upstream.
    if (node.id === COHERENCE_NODE_ID) return undefined;
    const reviewed = [...(node.depends_on ?? []), ...reviewedWriteProducers(plan.nodes, node.id)];
    return reviewed.map((dep) => logicalArtifactId(plan.nodes, dep)).find((id) => reviewExhausted.includes(id));
  };
  const staleIds: ReadonlySet<string> = new Set(stale.keys());
  const progress: PlanProgressSummary = {
    plan_id: plan.plan_id, total_nodes: nodes.size, completed_nodes: 0, running_nodes: 0, queued_nodes: 0,
    failed_nodes: 0, pending_nodes: 0, waves: plan.waves.map((wave) => [...wave]), ready: [],
    blocked: Object.create(null), failed_blocking: [], unintegrated: [], unverified: [], stalled_jobs: [...stalled].sort(),
    stale_reviews: [...stale.keys()], next_actions: [],
  };
  const failedBlocking = new Set<string>();
  const integrationStates = new Map<string, PlanIntegration["status"]>();
  const discardedSelections = new Set<string>();
  for (const entry of plan.integrations ?? []) {
    for (const jobId of entry.job_ids) {
      const previous = integrationStates.get(jobId);
      if (entry.status === "applied" || (previous !== "applied" && previous !== "discarded")) {
        integrationStates.set(jobId, entry.status);
      }
      // A discarded staging artifact identifies a previously selected candidate.
      if (entry.status === "discarded" && (entry.candidate_sha || entry.path)) discardedSelections.add(jobId);
    }
  }
  const reviewBlocked = reviewBlockedNodes(nodes, stale);
  const resolvedGroups = new Set<string>();
  const pendingJudges = new Set<string>();
  for (const { node, state } of nodes.values()) {
    if (node.tournament_group === undefined) continue;
    const jobId = latestJobId(state);
    if (node.candidate_index !== undefined && (state.integrated ||
      (jobId !== undefined && (integrationStates.get(jobId) === "applied" || discardedSelections.has(jobId))))) {
      resolvedGroups.add(node.tournament_group);
    }
    if (node.is_judge && (state.status !== "completed" || dependencyFailure(node.id, state).length > 0 ||
      state.contract === "missing")) {
      pendingJudges.add(node.tournament_group);
    }
  }
  const integrationJobs = new Set<string>();
  for (const [id, { node, state, job }] of nodes) {
    switch (state.status) {
      case "queued": progress.queued_nodes++; continue;
      case "running": progress.running_nodes++; continue;
      case "failed":
      case "timed_out":
      case "cancelled": progress.failed_nodes++; continue;
      case "completed": {
        progress.completed_nodes++;
        if (node.mode !== "write") continue;
        if (!VERIFIED_OR_SKIPPED.has(state.verification_status ?? "")) progress.unverified.push(id);
        const jobId = latestJobId(state);
        const integration = jobId === undefined ? undefined : integrationStates.get(jobId);
        const worktree = job?.worktree;
        const tournament = node.candidate_index === undefined ? undefined : node.tournament_group;
        if (node.isolation !== "worktree" || !holdsChanges(state, job, integration) || state.integrated || state.cleaned ||
          integration === "applied" || integration === "discarded" ||
          (tournament !== undefined && resolvedGroups.has(tournament))) continue;
        progress.unintegrated.push(id);
        // A blind-judge result must be resolved to a selected job before proposing integration.
        if (jobId !== undefined && (tournament === undefined || (integration === "staged" && !pendingJudges.has(tournament))) &&
          !reviewBlocked.has(id) && state.contract !== "invalid" && !reviewExhausted.includes(logicalArtifactId(plan.nodes, id)) &&
          worktree?.artifact_status !== "failed" && worktree?.artifact_status !== "incomplete") {
          integrationJobs.add(jobId);
        }
        continue;
      }
    }

    progress.pending_nodes++;
    const reasons: string[] = state.blocked_reason ? [state.blocked_reason] : [];
    for (const dep of node.depends_on ?? []) {
      const prerequisite = edgePrerequisiteOf(node, dep, nodes, stale);
      if (prerequisite.satisfied) {
        // The same approval-edge walk the runner's admission applies: a stale review behind an approval edge still gates this node.
        const staleAncestor = isEvidenceOnlyEdge(node, dep, nodes.get(dep)?.node) ? undefined : staleGatingAncestor(plan.nodes, dep, staleIds);
        if (staleAncestor !== undefined) reasons.push(stale.get(staleAncestor) ?? `Review ${staleAncestor} is stale.`);
        continue;
      }
      // A missing dependency is not a node that failed; it is reported but never listed as failed_blocking.
      if (prerequisite.blocking && nodes.has(dep)) failedBlocking.add(dep);
      if (prerequisite.reason !== undefined) reasons.push(prerequisite.reason);
    }
    const exhaustedArtifact = exhaustedReviewOf(node);
    if (exhaustedArtifact !== undefined) {
      reasons.push(`REVIEW_EXHAUSTED: artifact ${JSON.stringify(exhaustedArtifact)} is out of review rounds with open blockers; escalate to the user.`);
    }
    if (reasons.length > 0) progress.blocked[id] = reasons;
    else progress.ready.push(id);
  }

  // A stale review is suggested again once its own prerequisites hold; until then its dependents' reasons say why.
  // No rerun is proposed for a review of an artifact that is out of rounds: that is an escalation, not a retry.
  const rerunnable = [...stale.keys()].filter((id) => exhaustedReviewOf(nodes.get(id)!.node) === undefined &&
    (nodes.get(id)!.node.depends_on ?? []).every((dep) => edgePrerequisiteOf(nodes.get(id)!.node, dep, nodes, stale).satisfied));
  const runLimit = MAX_NEXT_ACTIONS - Number(integrationJobs.size > 0);
  for (const id of progress.ready.slice(0, runLimit)) {
    progress.next_actions.push(runAction(plan, id, nodes.get(id)!.node, "The subtask is ready and its prerequisites are complete."));
  }
  for (const id of rerunnable.slice(0, Math.max(0, runLimit - progress.next_actions.length))) {
    progress.next_actions.push(runAction(plan, id, nodes.get(id)!.node,
      "The review approved an earlier upstream job or artifact; run it again against the current one."));
  }
  if (integrationJobs.size > 0) {
    progress.next_actions.push({
      tool: "orch_integrate", args: { plan_id: plan.plan_id, job_ids: [...integrationJobs], action: "check" },
      reason: "Completed worktree changes are ready for an integration check.",
    });
  }
  progress.failed_blocking = [...failedBlocking];
  if (plan.review_rounds !== undefined && Object.keys(plan.review_rounds).length > 0) {
    progress.review_rounds = Object.fromEntries(Object.entries(plan.review_rounds).map(([artifactId, entry]) =>
      [artifactId, { round: Math.min(entry.versions.length, cap), max_rounds: cap }]));
    progress.review_exhausted = reviewExhausted;
  }
  if (reviewExhausted.length > 0 || options.lineageExhaustion !== undefined) progress.review_exhausted = reviewExhausted;
  return progress;
}

/** Overlays the lineages' decision (M33): tracked artifacts follow their lineage; untracked ones keep the plan's own verdict. */
function applyLineageExhaustion(fromPlan: string[], lineage: PlanProgressOptions["lineageExhaustion"]): string[] {
  if (!lineage) return fromPlan;
  const tracked = new Set(lineage.tracked);
  return [...new Set([...fromPlan.filter((id) => !tracked.has(id)), ...lineage.exhausted])];
}
