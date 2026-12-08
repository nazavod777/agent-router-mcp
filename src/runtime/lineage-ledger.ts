import { createHash, randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { matchesScope } from "../planner/preview.js";
import type {
  ApprovalEvidenceClass, ContractStatus, EarnedRoundStatus, LineageExhaustedReason, ReviewExhaustedDetails,
  ReviewExhaustedReviewerSummary, WorkflowTier,
} from "../types.js";
import {
  MUST_FIX_PROVENANCES, MUST_FIX_SEVERITIES, VERDICT_DECISIONS, extractCanonicalBlockers, verdictApprovalEvidence,
  type CanonicalBlocker, type VerdictContract,
} from "./contracts.js";
import { GIT_OBJECT_HASH, isGitObjectHash } from "./delta-packet.js";
import { JobStore, currentHostId } from "./job-store.js";
import { DEFAULT_MAX_REVIEW_ROUNDS, LINEAGE_DIR_NAME, syncDirectory, withLedgerFileLock } from "./plan-ledger.js";

export { buildRepairBrief, type RepairBriefInput } from "./delta-packet.js";

// --- limits and names -----------------------------------------------------------------------------------------------

/** Absolute most review rounds one lineage can ever spend, the earned confirmation round included. */
export const MAX_REVIEW_CEILING = 4;
/** Largest serialized lineage store of one repository. */
export const MAX_LINEAGE_STORE_BYTES = 4 * 1024 * 1024;
/** Lineages kept per repository before closed (then approved) ones are evicted, oldest first; active/exhausted never are. */
export const MAX_LINEAGES_PER_REPO = 512;
/** Reviewers (recorded plus reserved) one base round accepts: parallel peers of one artifact version. */
export const MAX_PEER_REVIEWERS_PER_ROUND = 8;
/** Fast tier: hard review-round cap, never a confirmation round, whatever repair allowance or max_review_rounds says. */
export const FAST_TIER_MAX_ROUNDS = 2;
/** Durable job -> lineage links kept per repository; only links of closed (or evicted) lineages are ever dropped. */
export const MAX_CANDIDATE_LINKS = 8_192;
/** Worktrees remembered per lineage (most recent last), so an older captured worktree still resolves to its lineage. */
export const MAX_WORKTREE_PATHS_PER_LINEAGE = 32;
/** Integration claims held at once per repository. */
const MAX_INTEGRATION_CLAIMS = 256;
/** M26: most candidate job IDs one integration claim holds; a larger integration is refused rather than left partly unprotected. */
const MAX_CANDIDATE_JOB_IDS_PER_CLAIM = 1_024;
const MAX_JOB_IDS_PER_LINEAGE = 256;
/** Distinct producer vendors remembered per lineage (vendor families are few; past the bound the history is `unknown`). */
const MAX_PRODUCER_VENDORS = 32;
/** Vendor recorded for a producer whose vendor could not be resolved: never evidence of independence. */
export const UNKNOWN_PRODUCER_VENDOR = "unknown";
const MAX_PLAN_IDS_PER_LINEAGE = 64;
const MAX_TRACKED_PATHS = 512;
const MAX_STORED_TEXT_CHARS = 2_000;
const MAX_KEY_CHARS = 256;
const MAX_PATH_CHARS = 4_096;
const REPO_KEY_HASH_CHARS = 24;
const LINEAGE_HASH_CHARS = 24;
const STORE_SUFFIX = ".json";
const LOCKS_DIR_NAME = ".locks";
const LOCK_SUFFIX = ".lock";
const DEFAULT_LOCK_WAIT_MS = 10_000;
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const SAFE_REPO_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SAFE_LINEAGE_ID = /^lin_[a-f0-9]{24}$/;
/** Job IDs usable as durable link keys; a leading letter or digit keeps `__proto__` out of every record. */
const SAFE_JOB_KEY = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,255}$/;
const GLOB_METACHARACTER = /[*?[\]{}]/;
const UNKNOWN_ROUTE = "unknown";
/** `last_fingerprint` of a packet whose lineage never recorded an artifact fingerprint. */
export const UNAVAILABLE_FINGERPRINT = "unavailable";
/** Identifies this process incarnation in reservation and claim owners (a reused PID carries another token). */
const PROCESS_INSTANCE_TOKEN = randomUUID();
/**
 * Every owner token minted in THIS process, shared through a process-global registry: a second copy of this module (a reloaded
 * module graph, a bundled duplicate) mints its own token, and a reservation it holds must never look dead to the other copy.
 */
const LIVE_PROCESS_TOKENS_KEY = Symbol.for("agent-router-mcp.lineage-ledger.live-owner-tokens");
const liveProcessTokens: Set<string> = ((globalThis as Record<symbol, unknown>)[LIVE_PROCESS_TOKENS_KEY] as Set<string> | undefined) ??
  ((globalThis as Record<symbol, unknown>)[LIVE_PROCESS_TOKENS_KEY] = new Set<string>()) as Set<string>;
liveProcessTokens.add(PROCESS_INSTANCE_TOKEN);
/** Owner tokens this isolate minted and then retired; bounded (oldest forgotten first, and a forgotten one counts as alive). */
const MAX_RETIRED_OWNER_TOKENS = 4_096;
const retiredOwnerTokens = new Set<string>();
/** Wall-clock start of this OS process, the same in every worker thread of it; an owner started before it had our PID earlier. */
const PROCESS_START_MS = Date.now() - process.uptime() * 1000;
/** Clock slack of start-time comparisons; within it an owner is never proven older than a process (so it stays alive). */
const OWNER_START_SLACK_MS = 2_000;
/** Linux reports process start times in USER_HZ clock ticks, which is 100 on every supported architecture. */
const LINUX_CLOCK_TICKS_PER_SECOND = 100;
/** Index of `starttime` (field 22 of `/proc/<pid>/stat`) among the fields after the parenthesized command name. */
const PROC_STAT_STARTTIME_INDEX = 19;

/** Prefix of a P11 scoped fingerprint (`s1:<sha256>` over sorted path/oid tuples); legacy fingerprints carry no prefix. */
export const SCOPED_FINGERPRINT_PREFIX = "s1:";
const SCOPED_FINGERPRINT = /^s1:[a-f0-9]{64}$/;
const ABSENT_OID = "ABSENT";

/** Why a round 1..K lineage did not earn the confirmation round, in evaluation order. */
export const CONFIRMATION_INELIGIBLE_REASONS = [
  "tier_or_budget_disallows_bonus",
  "bonus_already_used",
  "invalid_verdict_in_round",
  "block_decision_present",
  "open_blockers_not_in_1_to_2",
  "no_strict_blocker_shrinkage",
  "zero_blockers_closed",
  "critical_or_high_open",
  "too_many_new_blockers",
  "ungrounded_open_blocker",
  "missing_artifact_digest",
  "incomparable_artifact_digest",
  "unchanged_artifact_digest",
] as const;
export type ConfirmationIneligibleReason = (typeof CONFIRMATION_INELIGIBLE_REASONS)[number];

// --- persisted shapes -----------------------------------------------------------------------------------------------

export type LineageStatus = "active" | "approved" | "exhausted" | "closed";
export type LineageClosedReason = "applied" | "superseded";
export type LineageJobKind = "author" | "repair" | "review";
type VerdictDecision = (typeof VERDICT_DECISIONS)[number];

/** One reviewer whose outcome was recorded in a round. */
export interface LineageReviewerRecord {
  reservation_token: string;
  reviewer_key: string;
  job_id?: string;
  subtask_id?: string;
  harness?: string;
  model?: string;
  vendor?: string;
  decision?: VerdictDecision;
  contract: ContractStatus;
  approval_evidence?: ApprovalEvidenceClass;
  open_blockers: CanonicalBlocker[];
  closed_ids: string[];
  /** Git tree this reviewer reviewed (absent in older stores). */
  review_tree?: string;
  /** True when the server's delta review packet was injected into this reviewer's prompt. */
  delta_packet_injected?: boolean;
  /**
   * F1b: prior open blockers this reviewer's `approve` neither kept in must_fix[] nor attested in closed[]; its `decision` was
   * then stored as `request_changes` (absent when nothing was vetoed).
   */
  vetoed_unattested_ids?: string[];
  recorded_at: string;
}

/** The process that holds a reservation or claim; `token` names the process incarnation (a reused PID has another). */
export interface LineageOwner {
  pid: number;
  host_id: string;
  token: string;
  started_at: string;
}

/**
 * Everything one admission changed, so giving the reservation back restores the lineage exactly as it was before that admission
 * (status, budget, earned-round bookkeeping, fingerprint), without touching what concurrent peers recorded meanwhile.
 */
export interface LineageRollbackSnapshot {
  previous_status: LineageStatus;
  previous_closed_reason?: LineageClosedReason;
  previous_base_rounds: number;
  previous_ceiling: number;
  previous_tier?: WorkflowTier;
  previous_earned_round_used: boolean;
  previous_earned_round_status: EarnedRoundStatus;
  previous_ineligible_because: string[];
  previous_last_fingerprint?: string;
  /** True when this admission opened its round. */
  created_round: boolean;
  /** True when this admission created the lineage entry itself. */
  created_lineage: boolean;
  /** True when this admission reopened a completed round (a later peer); its reviewers count before the reopen. */
  reopened_round?: boolean;
  /** Reservation tokens of the reviewers recorded in the round when it was reopened. */
  previous_round_reviewer_tokens?: string[];
  previous_round_completed_at?: string;
  /** A job ID this admission added to `job_ids` (and to the durable candidate links). */
  added_job_id?: string;
  /** Touched paths this admission added to the lineage (absent when it added none). */
  added_touched_paths?: string[];
  /** Touched paths the bounded union dropped to make room for `added_touched_paths`, put back by a rollback. */
  evicted_touched_paths?: string[];
  /** Plan IDs this admission added to the lineage. */
  added_plan_ids?: string[];
  /** Plan IDs the bounded union dropped to make room for `added_plan_ids`. */
  evicted_plan_ids?: string[];
  /** True when this admission set the lineage's (previously absent) scope. */
  set_scope?: boolean;
  /** True when this admission set the lineage's (previously absent) base commit. */
  set_base_commit?: boolean;
  /** Expected peers this admission added to its round. */
  added_expected_peers?: string[];
  /** Reservation tokens of the reviewers recorded in its round at admission (used only for reservations without claim tracking). */
  round_reviewers_at_admission?: string[];
  /**
   * Everything this admission's input asserted, whether or not it was already present (M10): touched paths, plan IDs, expected
   * peers, and whether it named a scope or base commit. A release takes back an addition only while no other outstanding
   * reservation (and no recorded reviewer, see `adoptRecordedClaims`) claims it. Absent in reservations of older stores, which
   * keep the older all-or-nothing release.
   */
  asserted_touched_paths?: string[];
  asserted_plan_ids?: string[];
  asserted_expected_peers?: string[];
  asserted_scope?: boolean;
  asserted_base_commit?: boolean;
  /**
   * The closed lineage exactly as it was before this admission reopened it for a new review cycle (its completed rounds, jobs and
   * close reason included), so rolling the reopen back restores the closed history instead of an empty active cycle.
   */
  reopened_closed_entry?: unknown;
}

/** A reviewer admitted to a round whose outcome is not recorded yet. */
export interface LineageReservation {
  reservation_token: string;
  round: number;
  reviewer_key: string;
  job_id?: string;
  subtask_id?: string;
  harness?: string;
  model?: string;
  vendor?: string;
  reserved_at: string;
  owner?: LineageOwner;
  rollback?: LineageRollbackSnapshot;
  /** Git tree the reviewer was admitted to review: the round's tree only if its outcome records none (see `refreshRoundReviewTree`). */
  review_tree?: string;
}

/** The merged outcome of every reviewer of one round (see `mergeRoundVerdicts`). */
export interface MergedRoundResult {
  /** O_n: deduplicated open canonical blockers, sorted by `finding_id`. */
  open_blockers: CanonicalBlocker[];
  /** Union of the reviewers' `closed` IDs minus every open blocker ID. */
  closed_ids: string[];
  /** C_n = O_{n-1} \ O_n by `finding_id`. */
  closed_from_prior: string[];
  /** N_n = O_n \ O_{n-1} by `finding_id`. */
  new_in_round: string[];
  has_block_decision: boolean;
  has_invalid_verdict: boolean;
  all_approved: boolean;
  /**
   * Prior open blockers no valid reviewer kept open nor attested in `closed`, carried forward as open; set only by a merge that
   * requires attestation.
   */
  unattested_prior_ids?: string[];
}

export interface LineageRound extends MergedRoundResult {
  /** 1-based round number. */
  round: number;
  /** True for the single earned confirmation round K + 1. */
  is_confirmation: boolean;
  /** Fingerprint of the artifact version this round reviewed. */
  artifact_digest?: string;
  /**
   * Git tree of the artifact version this round reviewed, taken from its recorded outcomes (the first valid one carrying a tree
   * wins), never from a reservation that did not record (absent in older stores).
   */
  review_tree?: string;
  /**
   * True once a reviewer of this round was admitted or recorded with the server's delta review packet: from round 2 the merge then
   * closes a prior blocker only when a reviewer attested it in `closed`.
   */
  delta_packet_injected?: boolean;
  /** `open` while a reservation or an expected peer of the round is outstanding; merged values are final once `completed`. */
  status: "open" | "completed";
  /**
   * Reviewer keys the round waits for (a parallel `spec_review` + `code_review` wave, or sequential stages on one artifact):
   * terminal rules (approval, S2, confirmation eligibility, budget exhaustion) run only once every one has recorded.
   */
  expected_peers?: string[];
  reviewers: LineageReviewerRecord[];
  opened_at: string;
  completed_at?: string;
}

/** One repo-scoped review lineage: every review round one logical artifact went through, across plans. */
export interface LineageEntry {
  lineage_id: string;
  repo_key: string;
  /** Bumped when a closed lineage is reopened for a new review cycle. */
  generation: number;
  base_commit?: string;
  artifact_key?: string;
  context_id?: string;
  scope?: string[];
  touched_paths?: string[];
  tier?: WorkflowTier;
  status: LineageStatus;
  exhausted_reason?: LineageExhaustedReason;
  closed_reason?: LineageClosedReason;
  base_rounds: number;
  ceiling: number;
  earned_round_used: boolean;
  earned_round_status: EarnedRoundStatus;
  ineligible_because: string[];
  rounds: LineageRound[];
  active_reservations: LineageReservation[];
  job_ids: string[];
  plan_ids?: string[];
  /** Latest artifact fingerprint linked or reviewed. */
  artifact_digest?: string;
  /** Most recently linked worktree (kept for older readers); every usable one is in `worktree_paths`. */
  worktree_path?: string;
  /** Every worktree linked to the lineage, deduplicated, most recent last, at most `MAX_WORKTREE_PATHS_PER_LINEAGE`. */
  worktree_paths?: string[];
  /**
   * The generation each worktree was linked in (M25), so a worktree of a finished cycle never rejoins a reopened one. A worktree
   * without an entry (stored before generations were tagged) counts as generation 0.
   */
  worktree_generations?: LineageWorktreeGeneration[];
  /** Round after which a repair job was linked: the next review of the same artifact version is a no-op repair. */
  repair_after_round?: number;
  /** The REVIEW_EXHAUSTED packet, persisted when the lineage was exhausted. */
  escalation?: ReviewExhaustedDetails;
  /**
   * Durable vendor history of every author or repair job ever linked (`unknown` when a producer's vendor was not known), so the
   * confirmation round's independence check never depends on job records that may have been evicted.
   */
  producer_vendors?: string[];
  created_at: string;
  updated_at: string;
}

/** One linked worktree and the lineage generation it was linked in. */
export interface LineageWorktreeGeneration {
  path: string;
  generation: number;
}

/** Durable link of one producer or reviewer job to the lineage (and generation) it belongs to. */
export interface LineageCandidateLink {
  lineage_id: string;
  generation: number;
  kind?: LineageJobKind;
  linked_at: string;
}

/** An `orch_integrate` claim on a lineage, held across processes under the repository lock. */
export interface LineageIntegrationClaim {
  owner: LineageOwner;
  claimed_at: string;
  /**
   * M26: the candidate job IDs the integration holds (deduplicated): while the claim lives, none of them can be linked to any
   * lineage or reviewed under a new reservation by anybody but the claim's owner. Absent in claims of older stores.
   */
  candidate_job_ids?: string[];
}

export interface LineageStoreRecord {
  schema_version: 1;
  repo_key: string;
  updated_at: string;
  lineages: Record<string, LineageEntry>;
  /** Job ID -> lineage; never capped for lineages that are not closed (unlike `job_ids`), so a gate never forgets a candidate. */
  candidate_to_lineage?: Record<string, LineageCandidateLink>;
  /** Lineage ID -> the integration that claimed it. */
  integration_claims?: Record<string, LineageIntegrationClaim>;
  /**
   * M26: claim owner token -> the candidate job IDs that integration holds (see `LineageIntegrationClaim.candidate_job_ids`),
   * kept even when the candidates belong to no lineage yet. Absent in older stores.
   */
  integration_candidate_claims?: Record<string, LineageIntegrationClaim>;
}

const contractStatusSchema = z.enum(["valid", "invalid", "missing"]);
const optionalText = z.string().optional();

const blockerSchema = z.object({
  finding_id: z.string(),
  id: optionalText,
  severity: z.enum(MUST_FIX_SEVERITIES),
  file: optionalText,
  line: z.number().optional(),
  requirement_id: optionalText,
  description: z.string(),
  provenance: z.enum(MUST_FIX_PROVENANCES).optional(),
  evidence: optionalText,
  grounded: z.boolean(),
});

const reviewerSchema = z.object({
  reservation_token: z.string(),
  reviewer_key: z.string(),
  job_id: optionalText,
  subtask_id: optionalText,
  harness: optionalText,
  model: optionalText,
  vendor: optionalText,
  decision: z.enum(VERDICT_DECISIONS).optional(),
  contract: contractStatusSchema,
  approval_evidence: z.enum(["verified", "unverified", "unspecified"]).optional(),
  open_blockers: z.array(blockerSchema),
  closed_ids: z.array(z.string()),
  review_tree: z.string().regex(GIT_OBJECT_HASH).optional(),
  delta_packet_injected: z.boolean().optional(),
  vetoed_unattested_ids: z.array(z.string()).optional(),
  recorded_at: z.string(),
});

const tierSchema = z.enum(["fast", "standard", "high_stakes"]);
const statusSchema = z.enum(["active", "approved", "exhausted", "closed"]);
const closedReasonSchema = z.enum(["applied", "superseded"]);
const exhaustedReasonSchema = z.enum(["budget_exhausted", "no_op_repair", "stalled", "confirmation_failed"]);
const earnedStatusSchema = z.enum(["not_evaluated", "eligible", "used", "ineligible"]);

const ownerSchema = z.object({
  pid: z.number().int().min(1),
  host_id: z.string(),
  token: z.string(),
  started_at: z.string(),
});

const rollbackSchema = z.object({
  previous_status: statusSchema,
  previous_closed_reason: closedReasonSchema.optional(),
  previous_base_rounds: z.number().int().min(1).max(MAX_REVIEW_CEILING),
  previous_ceiling: z.number().int().min(1).max(MAX_REVIEW_CEILING),
  previous_tier: tierSchema.optional(),
  previous_earned_round_used: z.boolean(),
  previous_earned_round_status: earnedStatusSchema,
  previous_ineligible_because: z.array(z.string()),
  previous_last_fingerprint: optionalText,
  created_round: z.boolean(),
  created_lineage: z.boolean(),
  reopened_round: z.boolean().optional(),
  previous_round_reviewer_tokens: z.array(z.string()).max(64).optional(),
  previous_round_completed_at: optionalText,
  added_job_id: optionalText,
  added_touched_paths: z.array(z.string()).max(MAX_TRACKED_PATHS).optional(),
  evicted_touched_paths: z.array(z.string()).max(MAX_TRACKED_PATHS).optional(),
  added_plan_ids: z.array(z.string()).max(MAX_PLAN_IDS_PER_LINEAGE).optional(),
  evicted_plan_ids: z.array(z.string()).max(MAX_PLAN_IDS_PER_LINEAGE).optional(),
  set_scope: z.boolean().optional(),
  set_base_commit: z.boolean().optional(),
  added_expected_peers: z.array(z.string()).max(MAX_PEER_REVIEWERS_PER_ROUND).optional(),
  round_reviewers_at_admission: z.array(z.string()).max(64).optional(),
  asserted_touched_paths: z.array(z.string()).max(MAX_TRACKED_PATHS).optional(),
  asserted_plan_ids: z.array(z.string()).max(MAX_PLAN_IDS_PER_LINEAGE).optional(),
  asserted_expected_peers: z.array(z.string()).max(MAX_PEER_REVIEWERS_PER_ROUND).optional(),
  asserted_scope: z.boolean().optional(),
  asserted_base_commit: z.boolean().optional(),
  // Validated against the entry schema when it is restored (see `releaseReservationInStore`).
  reopened_closed_entry: z.unknown().optional(),
});

const reservationSchema = z.object({
  reservation_token: z.string(),
  round: z.number().int().min(1),
  reviewer_key: z.string(),
  job_id: optionalText,
  subtask_id: optionalText,
  harness: optionalText,
  model: optionalText,
  vendor: optionalText,
  reserved_at: z.string(),
  owner: ownerSchema.optional(),
  rollback: rollbackSchema.optional(),
  review_tree: z.string().regex(GIT_OBJECT_HASH).optional(),
});

const roundSchema = z.object({
  round: z.number().int().min(1),
  is_confirmation: z.boolean(),
  artifact_digest: optionalText,
  review_tree: z.string().regex(GIT_OBJECT_HASH).optional(),
  delta_packet_injected: z.boolean().optional(),
  status: z.enum(["open", "completed"]),
  expected_peers: z.array(z.string()).max(MAX_PEER_REVIEWERS_PER_ROUND).optional(),
  reviewers: z.array(reviewerSchema),
  open_blockers: z.array(blockerSchema),
  closed_ids: z.array(z.string()),
  closed_from_prior: z.array(z.string()),
  new_in_round: z.array(z.string()),
  has_block_decision: z.boolean(),
  has_invalid_verdict: z.boolean(),
  all_approved: z.boolean(),
  unattested_prior_ids: z.array(z.string()).optional(),
  opened_at: z.string(),
  completed_at: optionalText,
});

const escalationSchema = z.object({
  lineage_id: z.string(),
  reason: exhaustedReasonSchema,
  rounds_used: z.number(),
  base_rounds: z.number(),
  ceiling: z.number(),
  earned_round: z.object({ status: earnedStatusSchema, ineligible_because: z.array(z.string()) }),
  blockers_per_round: z.array(z.number()),
  closed_per_round: z.array(z.number()),
  open_blockers: z.array(z.object({
    finding_id: z.string(),
    severity: z.string(),
    file: optionalText,
    line: z.number().optional(),
    requirement_id: optionalText,
    description: z.string(),
    grounded: z.boolean(),
  })),
  // Packets persisted before the field was mandatory read back with an explicit "unavailable".
  last_fingerprint: z.string().default(UNAVAILABLE_FINGERPRINT),
  reviewers: z.array(z.object({
    round: z.number(),
    job_id: z.string(),
    subtask_id: optionalText,
    harness: z.string(),
    model: z.string(),
    vendor: optionalText,
    decision: optionalText,
    contract: optionalText,
  })),
  ledger_path: optionalText,
  next_step: z.literal("ask_user"),
});

const entrySchema = z.object({
  lineage_id: z.string().regex(SAFE_LINEAGE_ID),
  repo_key: z.string(),
  generation: z.number().int().min(0),
  base_commit: optionalText,
  artifact_key: optionalText,
  context_id: optionalText,
  scope: z.array(z.string()).optional(),
  touched_paths: z.array(z.string()).optional(),
  tier: tierSchema.optional(),
  status: statusSchema,
  exhausted_reason: exhaustedReasonSchema.optional(),
  closed_reason: closedReasonSchema.optional(),
  base_rounds: z.number().int().min(1),
  ceiling: z.number().int().min(1),
  earned_round_used: z.boolean(),
  earned_round_status: earnedStatusSchema,
  ineligible_because: z.array(z.string()),
  rounds: z.array(roundSchema),
  active_reservations: z.array(reservationSchema),
  job_ids: z.array(z.string()),
  plan_ids: z.array(z.string()).optional(),
  artifact_digest: optionalText,
  worktree_path: optionalText,
  worktree_paths: z.array(z.string()).max(MAX_WORKTREE_PATHS_PER_LINEAGE).optional(),
  worktree_generations: z.array(z.object({ path: z.string(), generation: z.number().int().min(0) }))
    .max(MAX_WORKTREE_PATHS_PER_LINEAGE).optional(),
  repair_after_round: z.number().int().min(0).optional(),
  escalation: escalationSchema.optional(),
  producer_vendors: z.array(z.string()).max(MAX_PRODUCER_VENDORS).optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

const candidateLinkSchema = z.object({
  lineage_id: z.string().regex(SAFE_LINEAGE_ID),
  generation: z.number().int().min(0),
  kind: z.enum(["author", "repair", "review"]).optional(),
  linked_at: z.string(),
});

const claimSchema = z.object({
  owner: ownerSchema,
  claimed_at: z.string(),
  candidate_job_ids: z.array(z.string().regex(SAFE_JOB_KEY)).max(MAX_CANDIDATE_JOB_IDS_PER_CLAIM).optional(),
});

// Keys must be lineage or safe job IDs, so a `__proto__` key in a damaged file can never reach an object prototype.
const storeSchema: z.ZodType<LineageStoreRecord> = z.object({
  schema_version: z.literal(1),
  repo_key: z.string(),
  updated_at: z.string(),
  lineages: z.record(z.string().regex(SAFE_LINEAGE_ID), entrySchema),
  candidate_to_lineage: z.record(z.string().regex(SAFE_JOB_KEY), candidateLinkSchema).optional(),
  integration_claims: z.record(z.string().regex(SAFE_LINEAGE_ID), claimSchema).optional(),
  // Keyed by owner token (a UUID, which `SAFE_JOB_KEY` admits).
  integration_candidate_claims: z.record(z.string().regex(SAFE_JOB_KEY), claimSchema).optional(),
}).superRefine((store, context) => {
  for (const message of storeInvariantViolations(store as LineageStoreRecord)) context.addIssue({ code: "custom", message });
});

/**
 * State-machine invariants of a persisted store; any violation means the file was damaged or hand-edited, and the store fails
 * closed rather than letting an impossible lineage (a fast tier with a bonus round, an approval with open blockers, a dangling
 * reservation) grant or forget review rounds.
 */
export function storeInvariantViolations(store: LineageStoreRecord): string[] {
  const issues: string[] = [];
  for (const [id, entry] of Object.entries(store.lineages)) {
    const at = (message: string) => issues.push(`lineage ${id}: ${message}`);
    if (entry.lineage_id !== id) at("is stored under another ID");
    if (entry.repo_key !== store.repo_key) at("belongs to another repository");
    if (entry.base_rounds < 1 || entry.base_rounds > MAX_REVIEW_CEILING) at(`base_rounds ${entry.base_rounds} is outside 1..${MAX_REVIEW_CEILING}`);
    if (entry.ceiling < entry.base_rounds || entry.ceiling > MAX_REVIEW_CEILING) at(`ceiling ${entry.ceiling} is outside base_rounds..${MAX_REVIEW_CEILING}`);
    if (entry.tier === "fast" && entry.ceiling > FAST_TIER_MAX_ROUNDS) at(`a fast tier has ceiling ${entry.ceiling}`);
    if (entry.rounds.length > entry.ceiling) at(`${entry.rounds.length} rounds exceed the ceiling ${entry.ceiling}`);
    entry.rounds.forEach((round, index) => {
      if (round.round !== index + 1) at(`round ${round.round} is out of sequence at position ${index + 1}`);
      if (round.status === "open" && index !== entry.rounds.length - 1) at(`round ${round.round} is open but not the latest`);
      if (round.is_confirmation && (round.round !== entry.base_rounds + 1 || !entry.earned_round_used)) {
        at(`confirmation round ${round.round} was not earned after base round ${entry.base_rounds}`);
      }
    });
    const tokens = new Set<string>();
    for (const reservation of entry.active_reservations) {
      const round = entry.rounds.find((candidate) => candidate.round === reservation.round);
      if (!round) at(`reservation ${reservation.reservation_token} points at missing round ${reservation.round}`);
      else if (round.status !== "open") at(`reservation ${reservation.reservation_token} points at completed round ${reservation.round}`);
      else if (round.reviewers.some((reviewer) => reviewer.reservation_token === reservation.reservation_token)) {
        at(`reservation ${reservation.reservation_token} is both outstanding and recorded`);
      }
      if (tokens.has(reservation.reservation_token)) at(`reservation token ${reservation.reservation_token} is duplicated`);
      tokens.add(reservation.reservation_token);
    }
    const last = entry.rounds.at(-1);
    if (entry.status === "exhausted" && entry.exhausted_reason === undefined) at("is exhausted without an exhausted_reason");
    if (entry.status === "closed" && entry.closed_reason === undefined) at("is closed without a closed_reason");
    // A finished lineage (closed or exhausted) never holds a reservation, and a closed one never an unfinished round: either would
    // let a review settle into a cycle that already ended.
    if ((entry.status === "closed" || entry.status === "exhausted") && entry.active_reservations.length > 0) {
      at(`is ${entry.status} with ${entry.active_reservations.length} active reservation(s)`);
    }
    if (entry.status === "closed") {
      for (const round of entry.rounds) {
        if (round.status === "open" || round.completed_at === undefined) at(`is closed with unfinished round ${round.round}`);
      }
    }
    if (entry.status === "approved" && (!last || last.status !== "completed" || !last.all_approved || last.open_blockers.length > 0)) {
      at("is approved without a completed, unanimous, blocker-free latest round");
    }
  }
  for (const [jobId, link] of Object.entries(store.candidate_to_lineage ?? {})) {
    const entry = Object.hasOwn(store.lineages, link.lineage_id) ? store.lineages[link.lineage_id] : undefined;
    if (entry && link.generation > entry.generation) issues.push(`candidate ${jobId} links a future generation of ${link.lineage_id}`);
  }
  return issues;
}

// --- small helpers --------------------------------------------------------------------------------------------------

function sha256Hex(material: string): string {
  return createHash("sha256").update(material).digest("hex");
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, max = MAX_STORED_TEXT_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function boundedUnion(existing: readonly string[] | undefined, added: readonly string[], max: number): string[] {
  const merged = [...new Set([...(existing ?? []), ...added])];
  return merged.length > max ? merged.slice(merged.length - max) : merged;
}

function assertRepoKey(repoKey: string): void {
  if (typeof repoKey !== "string" || !SAFE_REPO_KEY.test(repoKey)) throw new Error("Invalid lineage repository key.");
}

function assertLineageId(lineageId: string): void {
  if (typeof lineageId !== "string" || !SAFE_LINEAGE_ID.test(lineageId)) throw new Error("Invalid lineage ID.");
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

/** False when nothing is at `path`; true for a real directory; throws for a symlink, a file or anything else in its place. */
async function existingRealDirectory(path: string, label: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`${label} must be a real directory, not a ${info.isSymbolicLink() ? "symlink" : "file"}.`);
  return true;
}

async function ensureRealDirectory(path: string, label: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error;
  });
  if (!(await isRealDirectory(path))) throw new Error(`${label} must be a real directory.`);
}

/**
 * Repository-relative path in canonical form: forward slashes, no `.` segments (leading `./`, interior `/./`), no duplicate
 * or trailing slashes. A leading `/` and `..` segments are kept; case is preserved.
 */
export function normalizeRepoPath(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/");
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  return `${slashed.startsWith("/") ? "/" : ""}${segments.join("/")}`;
}

/** Normalized, deduplicated, code-unit sorted paths; blank entries are dropped. */
export function normalizePathSet(paths: readonly string[] | undefined): string[] {
  const normalized = (paths ?? []).map(normalizeRepoPath).filter((path) => path.length > 0);
  return [...new Set(normalized)].sort(compareCodeUnits);
}

/** `realpath` of `path`, or its absolute form when it does not exist; case-folded on Windows. */
export async function safeRealpath(path: string): Promise<string> {
  const absolute = resolve(path);
  const real = await realpath(absolute).catch(() => absolute);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

// --- identity -------------------------------------------------------------------------------------------------------

/**
 * Filesystem-safe repository key. Every git worktree of a repository shares its common git directory, so keying on
 * `realpath(gitCommonDir)` gives the main checkout and all of its worktrees ONE lineage store. A non-git directory is keyed
 * on its own real path. A relative `gitCommonDir` (as `git rev-parse --git-common-dir` prints it) is resolved against `cwd`.
 */
export async function deriveRepoKey(options: { gitCommonDir?: string; cwd: string }): Promise<string> {
  if (options.gitCommonDir !== undefined && options.gitCommonDir.trim() !== "") {
    const commonDir = await safeRealpath(resolve(options.cwd, options.gitCommonDir));
    return `git_${sha256Hex(commonDir).slice(0, REPO_KEY_HASH_CHARS)}`;
  }
  return `dir_${sha256Hex(await safeRealpath(options.cwd)).slice(0, REPO_KEY_HASH_CHARS)}`;
}

export interface LineageIdentity {
  repoKey: string;
  baseCommit?: string;
  artifactKey?: string;
  scope?: readonly string[];
  touchedPaths?: readonly string[];
  contextId?: string;
}

/**
 * Deterministic lineage identity, independent of `plan_id`: a fresh plan reviewing the same surface of the same repository on
 * the same base commit resolves to the SAME lineage. The target surface is the explicit touched paths, else the scope, else the
 * artifact key, else the context ID, else `default`. A repair edits files without moving the base commit, so the lineage stays
 * stable across repairs; a new commit as base starts a fresh lineage. An artifact key always takes part, so the deliverables
 * of one multi-deliverable pipeline get distinct lineages.
 */
export function deriveLineageId(options: LineageIdentity): string {
  const touched = normalizePathSet(options.touchedPaths);
  const scope = normalizePathSet(options.scope);
  const artifactKey = options.artifactKey?.trim() ?? "";
  const contextId = options.contextId?.trim() ?? "";
  const surface = touched.length > 0 ? ["touched", ...touched]
    : scope.length > 0 ? ["scope", ...scope]
      : artifactKey ? ["artifact"]
        : contextId ? ["context", contextId]
          : ["default"];
  const material = JSON.stringify(["lineage/v1", options.repoKey, options.baseCommit?.trim() ?? "", artifactKey, surface]);
  return `lin_${sha256Hex(material).slice(0, LINEAGE_HASH_CHARS)}`;
}

// --- P11 scoped fingerprints ----------------------------------------------------------------------------------------

/**
 * Scoped artifact fingerprint over `(path, oid)` tuples: paths normalized, deduplicated (the last entry for a path wins), sorted
 * by code unit, each written as `<path>\0<oid or ABSENT>\n`, and hashed: `s1:<sha256 hex>`. A path that does not exist has
 * `oid: null`, so deleting a file changes the fingerprint.
 */
export function computeScopedFingerprint(entries: ReadonlyArray<{ path: string; oid: string | null }>): string {
  const byPath = new Map<string, string>();
  for (const entry of entries) {
    const path = normalizeRepoPath(entry.path);
    if (path === "") continue;
    const oid = entry.oid?.trim();
    byPath.set(path, oid ? oid : ABSENT_OID);
  }
  const body = [...byPath.keys()].sort(compareCodeUnits).map((path) => `${path}\0${byPath.get(path)}\n`).join("");
  return `${SCOPED_FINGERPRINT_PREFIX}${sha256Hex(body)}`;
}

/**
 * The same `s1:` scheme over EXACT repository-relative paths as Git reports them: no trimming (whitespace is legal in a file name),
 * no backslash rewriting (a literal backslash is a legal POSIX name character) and no redaction. Only empty paths are dropped; a
 * duplicate path keeps its last entry. Used for the internal fingerprint surface, never for display.
 */
export function computeLosslessScopedFingerprint(entries: ReadonlyArray<{ path: string; oid: string | null }>): string {
  const byPath = new Map<string, string>();
  for (const entry of entries) {
    if (entry.path === "") continue;
    const oid = entry.oid?.trim();
    byPath.set(entry.path, oid ? oid : ABSENT_OID);
  }
  const body = [...byPath.keys()].sort(compareCodeUnits).map((path) => `${path}\0${byPath.get(path)}\n`).join("");
  return `${SCOPED_FINGERPRINT_PREFIX}${sha256Hex(body)}`;
}

export function isScopedFingerprint(fingerprint: string | undefined): boolean {
  return typeof fingerprint === "string" && SCOPED_FINGERPRINT.test(fingerprint);
}

/** Strict equality of two non-empty fingerprints; legacy unprefixed fingerprints compare exactly as before. */
export function fingerprintsMatch(recorded: string | undefined, current: string | undefined): boolean {
  return typeof recorded === "string" && typeof current === "string" && recorded.length > 0 && recorded === current;
}

/** The scheme of a fingerprint: `s1` (scoped), another `<scheme>:` prefix such as `commit`, or `legacy` (unprefixed tree digest). */
export function fingerprintScheme(fingerprint: string): string {
  if (isScopedFingerprint(fingerprint)) return "s1";
  return /^([a-z][a-z0-9]{0,15}):./.exec(fingerprint)?.[1] ?? "legacy";
}

/** How two artifact fingerprints relate: one is unknown, they use different schemes, they are equal, or they differ. */
export function compareArtifactDigests(
  previous: string | undefined, current: string | undefined,
): "missing" | "incomparable" | "unchanged" | "changed" {
  const before = previous?.trim();
  const after = current?.trim();
  if (!before || !after) return "missing";
  if (fingerprintScheme(before) !== fingerprintScheme(after)) return "incomparable";
  return before === after ? "unchanged" : "changed";
}

// --- convergence rules ----------------------------------------------------------------------------------------------

export interface ReviewBudget {
  /** K: the review rounds every lineage gets. */
  base_rounds: number;
  /** K, or K + 1 when the lineage may earn one confirmation round; never above `MAX_REVIEW_CEILING`. */
  ceiling: number;
}

/**
 * Base rounds K = min(max_review_rounds, 1 + repair_allowance) (the tier's default allowance without one: fast 2, otherwise 3),
 * never above the hard ceiling. The fast tier is a hard cap of min(max_review_rounds, 2) rounds whatever repair allowance is
 * passed, and never earns a bonus round, nor does an explicitly tight cap (`max_review_rounds` < 3); otherwise the ceiling is
 * min(4, K + 1).
 */
export function computeReviewBudget(input: { maxReviewRounds?: number; tier?: WorkflowTier; repairAllowance?: number } = {}): ReviewBudget {
  const requested = input.maxReviewRounds;
  const configuredMax = Math.max(1, Math.floor(requested !== undefined && Number.isFinite(requested) ? requested : DEFAULT_MAX_REVIEW_ROUNDS));
  if (input.tier === "fast") {
    const fastRounds = Math.min(configuredMax, FAST_TIER_MAX_ROUNDS);
    return { base_rounds: fastRounds, ceiling: fastRounds };
  }
  const allowance = input.repairAllowance;
  const tierCap = allowance !== undefined && Number.isFinite(allowance) ? Math.max(1, 1 + Math.floor(allowance)) : 3;
  const baseRounds = Math.min(configuredMax, tierCap, MAX_REVIEW_CEILING);
  const bonusAllowed = configuredMax >= 3;
  const ceiling = bonusAllowed ? Math.max(baseRounds, Math.min(MAX_REVIEW_CEILING, baseRounds + 1)) : baseRounds;
  return { base_rounds: baseRounds, ceiling };
}

/** What one reviewer of a round contributes to the merge. */
export interface RoundReviewerOutcome {
  decision?: VerdictDecision;
  contract: ContractStatus;
  open_blockers: readonly CanonicalBlocker[];
  closed_ids?: readonly string[];
  review_tree?: string;
  delta_packet_injected?: boolean;
}

export interface MergeRoundOptions {
  /** Close a prior open blocker only when a valid reviewer attested it in `closed` (delta-packet rounds from round 2). */
  requireAttestation?: boolean;
}

const SEVERITY_RANK = new Map<string, number>(MUST_FIX_SEVERITIES.map((severity, index) => [severity, index]));

function severityRank(severity: string): number {
  return SEVERITY_RANK.get(severity) ?? MUST_FIX_SEVERITIES.length;
}

/** Total order: strongest severity first, then finding ID, then content; merging in this order is arrival-order independent. */
function compareBlockers(a: CanonicalBlocker, b: CanonicalBlocker): number {
  return severityRank(a.severity) - severityRank(b.severity) || compareCodeUnits(a.finding_id, b.finding_id) ||
    compareCodeUnits(JSON.stringify(a), JSON.stringify(b));
}

function nonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

/** `strongest` sorts first, so its severity and description win; anchors missing there are filled from `other`. */
function combineBlockers(strongest: CanonicalBlocker, other: CanonicalBlocker): CanonicalBlocker {
  const file = nonBlank(strongest.file) ?? nonBlank(other.file);
  const line = strongest.line ?? other.line;
  const requirementId = nonBlank(strongest.requirement_id) ?? nonBlank(other.requirement_id);
  const evidence = nonBlank(strongest.evidence) ?? nonBlank(other.evidence);
  const id = strongest.id ?? other.id;
  const provenance = strongest.provenance ?? other.provenance;
  return {
    finding_id: strongest.finding_id,
    ...(id !== undefined ? { id } : {}),
    severity: strongest.severity,
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(requirementId !== undefined ? { requirement_id: requirementId } : {}),
    description: strongest.description,
    ...(provenance !== undefined ? { provenance } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    grounded: strongest.grounded || other.grounded,
  };
}

function dedupeBlockers(blockers: readonly CanonicalBlocker[]): CanonicalBlocker[] {
  const merged = new Map<string, CanonicalBlocker>();
  for (const blocker of [...blockers].sort(compareBlockers)) {
    const prior = merged.get(blocker.finding_id);
    merged.set(blocker.finding_id, prior ? combineBlockers(prior, blocker) : structuredClone(blocker));
  }
  return [...merged.values()].sort((a, b) => compareCodeUnits(a.finding_id, b.finding_id));
}

/**
 * Deterministic union of every reviewer of one round (a parallel spec + code wave, a unified reviewer, or the confirmation
 * reviewer). Blockers are deduplicated by `finding_id`: the highest severity wins, `grounded` is OR-ed and missing anchors are
 * filled in. `closed` IDs are unioned and every open blocker ID (`finding_id` and `id`) is removed from them: an open blocker
 * from ANY reviewer wins over another reviewer's `closed`. C_n and N_n compare `finding_id` sets against O_{n-1}.
 *
 * A round in which no reviewer returned a valid verdict knows nothing new: O_{n-1} is carried forward unchanged (nothing is
 * counted as closed), and `has_invalid_verdict` keeps the round from approving or earning a bonus.
 *
 * With `requireAttestation` (and at least one valid verdict) a prior open blocker counts as closed only when no valid reviewer
 * keeps it open AND one lists its `finding_id` or `id` in `closed`; one neither kept open nor attested is carried forward as open
 * (`unattested_prior_ids`), so silence can never approve. Such a round approves only when EVERY approving reviewer accounted for
 * every prior blocker itself (F1b): one peer's attestation never covers another peer's silent approval. An ordinal alias shared by
 * several prior blockers (or naming another blocker's `finding_id`) neither keeps open nor attests any of them (F4).
 */
export function mergeRoundVerdicts(
  outcomes: readonly RoundReviewerOutcome[], priorOpen: readonly CanonicalBlocker[] = [], options: MergeRoundOptions = {},
): MergedRoundResult {
  const valid = outcomes.filter((outcome) => outcome.contract === "valid");
  const prior = dedupeBlockers(priorOpen);
  const source = outcomes.length > 0 && valid.length === 0 ? prior : valid.flatMap((outcome) => outcome.open_blockers);
  const openAliases = new Set(source.flatMap(blockerAliases));
  const attested = new Set(valid.flatMap((outcome) => (outcome.closed_ids ?? []).map(collapseWhitespace).filter(Boolean)));
  const attesting = options.requireAttestation === true && valid.length > 0 && prior.length > 0;
  const priorAliases = uniquePriorAliases(prior);
  const keptOpen = (blocker: CanonicalBlocker) => priorAliases(blocker).some((alias) => openAliases.has(alias));
  const isAttested = (blocker: CanonicalBlocker) => priorAliases(blocker).some((alias) => attested.has(alias));
  const unattested = attesting ? prior.filter((blocker) => !keptOpen(blocker) && !isAttested(blocker)) : [];
  const open = dedupeBlockers([...source, ...unattested]);
  const closed = [...attested].filter((id) => !openAliases.has(id));
  const openIds = new Set(open.map((blocker) => blocker.finding_id));
  const priorIds = new Set(prior.map((blocker) => blocker.finding_id));
  // Under attestation only an attested prior blocker that no reviewer keeps open (under either alias) is closed.
  const closedFromPrior = attesting
    ? prior.filter((blocker) => !keptOpen(blocker) && isAttested(blocker)).map((blocker) => blocker.finding_id)
    : [...priorIds].filter((id) => !openIds.has(id));
  return {
    open_blockers: open,
    closed_ids: closed.sort(compareCodeUnits),
    closed_from_prior: closedFromPrior.sort(compareCodeUnits),
    new_in_round: [...openIds].filter((id) => !priorIds.has(id)).sort(compareCodeUnits),
    has_block_decision: outcomes.some((outcome) => outcome.decision === "block"),
    has_invalid_verdict: outcomes.some((outcome) => outcome.contract !== "valid"),
    all_approved: unattested.length === 0 && outcomes.length > 0 && outcomes.every((outcome) =>
      outcome.contract === "valid" && outcome.decision === "approve" && outcome.open_blockers.length === 0 &&
      (!attesting || unattestedPriorIdsForOutcome(outcome, prior).length === 0)),
    ...(attesting ? { unattested_prior_ids: unattested.map((blocker) => blocker.finding_id).sort(compareCodeUnits) } : {}),
  };
}

/**
 * F1b: the prior open blockers (sorted `finding_id`s) one valid `approve` outcome neither kept open in its own must_fix[] nor
 * attested in its own closed[], matched only by their unambiguous names (see `uniquePriorAliases`). Empty for any other outcome.
 */
export function unattestedPriorIdsForOutcome(outcome: RoundReviewerOutcome, priorOpen: readonly CanonicalBlocker[]): string[] {
  if (outcome.contract !== "valid" || outcome.decision !== "approve") return [];
  const prior = dedupeBlockers(priorOpen);
  const priorAliases = uniquePriorAliases(prior);
  const open = new Set(outcome.open_blockers.flatMap(blockerAliases));
  const closed = new Set((outcome.closed_ids ?? []).map(collapseWhitespace).filter(Boolean));
  return prior.filter((blocker) => !priorAliases(blocker).some((alias) => open.has(alias) || closed.has(alias)))
    .map((blocker) => blocker.finding_id).sort(compareCodeUnits);
}

/** A blocker's whitespace-normalized `finding_id` and `id`, the names a reviewer may use to keep it open or close it. */
function blockerAliases(blocker: CanonicalBlocker): string[] {
  return [blocker.finding_id, blocker.id].map((alias) => collapseWhitespace(alias ?? "")).filter(Boolean);
}

/**
 * The names that identify one of `prior`, to keep it open (in must_fix[]) or attest it (in closed[]): its canonical `finding_id`
 * always, its ordinal `id` only when no other prior blocker answers to that name (as `id` or `finding_id`). An ambiguous `"F1"`
 * shared by two blockers therefore neither keeps open nor closes either of them.
 */
function uniquePriorAliases(prior: readonly CanonicalBlocker[]): (blocker: CanonicalBlocker) => string[] {
  const holders = new Map<string, number>();
  for (const blocker of prior) {
    for (const alias of new Set(blockerAliases(blocker))) holders.set(alias, (holders.get(alias) ?? 0) + 1);
  }
  return (blocker) => {
    const findingId = collapseWhitespace(blocker.finding_id);
    const id = collapseWhitespace(blocker.id ?? "");
    return [findingId, ...(id && id !== findingId && holders.get(id) === 1 ? [id] : [])].filter(Boolean);
  };
}

/** F1: prior open blocker IDs the given round carried forward because no valid reviewer attested them in `closed`. */
export function unattestedPriorIdsOf(entry: LineageEntry | undefined, roundNumber: number | undefined): string[] {
  const round = roundNumber === undefined ? undefined : entry?.rounds.find((candidate) => candidate.round === roundNumber);
  return [...(round?.unattested_prior_ids ?? [])];
}

const MAX_VETO_IDS_LISTED = 20;

/** F1: the reason (and job warning) naming the prior blockers an approval left unattested. */
export function attestationVetoReason(unattested: readonly string[]): string {
  const ids = [...new Set(unattested)].sort(compareCodeUnits);
  const listed = ids.slice(0, MAX_VETO_IDS_LISTED).join(", ") + (ids.length > MAX_VETO_IDS_LISTED ? ` (+${ids.length - MAX_VETO_IDS_LISTED} more)` : "");
  return `Attestation veto: prior open blocker(s) ${listed} were neither kept in must_fix[] nor attested in closed[], so they stay ` +
    "open; the approve verdict is downgraded to request_changes.";
}

/**
 * F1: an `approve` verdict whose round carried prior open blockers forward unattested is a `request_changes` everywhere the job
 * is read (plan gate, dependents, integration). Undefined when nothing is vetoed.
 */
export function vetoUnattestedApproval(verdict: VerdictContract, unattested: readonly string[]): VerdictContract | undefined {
  if (verdict.decision !== "approve" || unattested.length === 0) return undefined;
  return { ...verdict, decision: "request_changes", reasons: [...verdict.reasons, attestationVetoReason(unattested)] };
}

/**
 * Whether a review runs as a pure delta re-review: it holds at least one lineage, EVERY held lineage is on round >= 2, and one
 * of them has prior open blockers. A lineage still on its exhaustive round 1 keeps the round-one effort and guidance.
 */
export function isDeltaOnlyReview(holds: ReadonlyArray<{ round: number; priorOpenIds: readonly string[] }> | undefined): boolean {
  return holds !== undefined && holds.length > 0 && holds.every((hold) => hold.round >= 2) &&
    holds.some((hold) => hold.priorOpenIds.length > 0);
}

/** Whether a round's merge must require attested closure: a delta-packet round from round 2 on. */
function roundRequiresAttestation(round: LineageRound): boolean {
  return round.round >= 2 && (round.delta_packet_injected === true || round.reviewers.some((reviewer) => reviewer.delta_packet_injected === true));
}

/**
 * F1b: a just-recorded `approve` of an attested round that left prior open blockers unaccounted for is stored as `request_changes`
 * (with the vetoed IDs), so a peer's attestation can never turn it into an approval of the round. Returns the vetoed IDs.
 */
function vetoUnattestedRecord(entry: LineageEntry, round: LineageRound, record: LineageReviewerRecord): string[] {
  if (!roundRequiresAttestation(round) || record.contract !== "valid" || record.decision !== "approve") return [];
  const prior = round.round >= 2 ? entry.rounds[round.round - 2]?.open_blockers ?? [] : [];
  if (prior.length === 0) return [];
  const vetoed = unattestedPriorIdsForOutcome(record, prior);
  if (vetoed.length === 0) return [];
  record.decision = "request_changes";
  record.vetoed_unattested_ids = vetoed;
  return [...vetoed];
}

/** Re-merges `round` against the previous round's open blockers; a stale attestation result never survives a re-merge. */
function mergeRoundInPlace(entry: LineageEntry, round: LineageRound): LineageRound | undefined {
  const prior = round.round >= 2 ? entry.rounds[round.round - 2] : undefined;
  delete round.unattested_prior_ids;
  Object.assign(round, mergeRoundVerdicts(round.reviewers, prior?.open_blockers ?? [], { requireAttestation: roundRequiresAttestation(round) }));
  return prior;
}

/**
 * Git tree of the latest completed round before `beforeRound`: its `review_tree`, else its `artifact_digest` when that is itself a
 * bare tree hash (never an `s1:`, `set:` or `commit:` fingerprint).
 */
export function previousCompletedReviewTree(entry: LineageEntry, beforeRound: number): string | undefined {
  const round = entry.rounds.filter((candidate) => candidate.status === "completed" && candidate.round < beforeRound).at(-1);
  if (!round) return undefined;
  if (isGitObjectHash(round.review_tree)) return round.review_tree;
  const digest = round.artifact_digest?.trim();
  return isGitObjectHash(digest) ? digest : undefined;
}

export interface ConfirmationEligibilityInput {
  tier?: WorkflowTier;
  base_rounds: number;
  ceiling: number;
  earned_round_used: boolean;
  /** The merged round K. */
  round: Pick<MergedRoundResult, "open_blockers" | "closed_from_prior" | "new_in_round" | "has_invalid_verdict" | "has_block_decision">;
  /** B_{K-1}: open blockers of round K - 1; absent when K is 1. */
  previous_open_count?: number;
  /** Fingerprint of the artifact version round K reviewed; confirmation needs positive evidence of a known version. */
  artifact_digest?: string;
  /** Fingerprint round K - 1 reviewed; when K >= 2 it must be known, comparable and different (the repair changed something). */
  previous_artifact_digest?: string;
}

/**
 * Whether round K (with open blockers) earns the single confirmation round. Every failing predicate is reported, in the order of
 * `CONFIRMATION_INELIGIBLE_REASONS`, so the escalation packet is complete; eligible only when none fails. An unknown fingerprint
 * is never evidence of a repair: round K needs a known digest, and from K = 2 one comparable to round K - 1's and changed.
 */
export function evaluateConfirmationEligibility(input: ConfirmationEligibilityInput): { eligible: boolean; ineligible_because: ConfirmationIneligibleReason[] } {
  const reasons: ConfirmationIneligibleReason[] = [];
  const { round } = input;
  const openCount = round.open_blockers.length;
  if (input.tier === "fast" || input.ceiling <= input.base_rounds) reasons.push("tier_or_budget_disallows_bonus");
  if (input.earned_round_used) reasons.push("bonus_already_used");
  if (round.has_invalid_verdict) reasons.push("invalid_verdict_in_round");
  if (round.has_block_decision) reasons.push("block_decision_present");
  if (openCount < 1 || openCount > 2) reasons.push("open_blockers_not_in_1_to_2");
  if (input.previous_open_count === undefined || !(openCount < input.previous_open_count)) reasons.push("no_strict_blocker_shrinkage");
  if (round.closed_from_prior.length < 1) reasons.push("zero_blockers_closed");
  if (round.open_blockers.some((blocker) => blocker.severity === "critical" || blocker.severity === "high")) reasons.push("critical_or_high_open");
  if (round.new_in_round.length > 1) reasons.push("too_many_new_blockers");
  if (round.open_blockers.some((blocker) => !blocker.grounded)) reasons.push("ungrounded_open_blocker");
  const digest = input.artifact_digest?.trim();
  if (!digest) {
    reasons.push("missing_artifact_digest");
  } else if (input.previous_open_count !== undefined) {
    const relation = compareArtifactDigests(input.previous_artifact_digest, digest);
    if (relation === "missing") reasons.push("missing_artifact_digest");
    else if (relation === "incomparable") reasons.push("incomparable_artifact_digest");
    else if (relation === "unchanged") reasons.push("unchanged_artifact_digest");
  }
  return { eligible: reasons.length === 0, ineligible_because: reasons };
}

function lastCompletedRound(entry: LineageEntry): LineageRound | undefined {
  return entry.rounds.filter((round) => round.status === "completed").at(-1);
}

/**
 * The round whose verdict decides the integrate gate: the latest round that completed or in which any reviewer recorded. A round
 * holding only reservations (a review in flight, refused retryably by the integration's own in-flight check) decides nothing.
 */
function lastRecordedRound(entry: LineageEntry): LineageRound | undefined {
  return entry.rounds.filter((round) => round.status === "completed" || round.reviewers.length > 0).at(-1);
}

/** A recorded reviewer outcome that is not an approval: `request_changes`, `block`, an invalid verdict, a veto, or open blockers. */
function declinedOutcome(reviewer: LineageRound["reviewers"][number]): boolean {
  return reviewer.contract !== "valid" || reviewer.decision === "request_changes" || reviewer.decision === "block" ||
    (reviewer.vetoed_unattested_ids?.length ?? 0) > 0 || reviewer.open_blockers.length > 0;
}

/**
 * F5: a lineage whose latest recorded verdict is not an approval (`request_changes`, `block`, an invalid verdict, or an approval
 * vetoed for unattested blockers). A completed round decides by its unanimous approval; an open round in which a reviewer already
 * recorded (round 1 included, R2), while another expected peer is still pending, blocks as soon as any recorded reviewer declined.
 * A lineage nobody recorded a verdict on, and a round with only reservations (which leaves the decision to the round before it),
 * are not blocked by this rule.
 */
function isBlockedByActiveReview(entry: LineageEntry): boolean {
  const deciding = lastRecordedRound(entry);
  if (!deciding) return false;
  return deciding.status === "completed" ? !deciding.all_approved : deciding.reviewers.some(declinedOutcome);
}

function reviewBlockedDetails(entry: LineageEntry): LineageReviewBlockedDetails {
  // The round whose verdict blocks (see `isBlockedByActiveReview`).
  const deciding = lastRecordedRound(entry)!;
  const openBlockers = [...new Set(deciding.open_blockers.map((blocker) => blocker.finding_id))].sort(compareCodeUnits);
  const verdict = deciding.status === "completed" ? "ended" : "is still under review, so far";
  // The declining decisions (`request_changes`, `block`, or an invalid verdict) name why the round did not approve.
  const declined = [...new Set(deciding.reviewers.flatMap((reviewer) => reviewer.contract !== "valid" ? ["invalid verdict"]
    : reviewer.decision !== undefined && reviewer.decision !== "approve" ? [reviewer.decision] : []))].sort(compareCodeUnits);
  const details = [
    ...(declined.length > 0 ? [declined.join(", ")] : []),
    ...(openBlockers.length > 0 ? [`${openBlockers.length} open blocker(s)`] : []),
  ];
  return {
    lineage_id: entry.lineage_id, round: deciding.round, open_blockers: openBlockers,
    reason: `Review lineage ${entry.lineage_id} is not approved: round ${deciding.round} ${verdict} without a unanimous approval` +
      `${details.length > 0 ? ` (${details.join("; ")})` : ""}. Repair the artifact and review it again before integrating it.`,
  };
}

/** The REVIEW_EXHAUSTED escalation packet of a lineage; `next_step` is always `ask_user`, never an automatic approval. */
export function buildReviewExhaustedDetails(entry: LineageEntry, reason: LineageExhaustedReason): ReviewExhaustedDetails {
  const completed = entry.rounds.filter((round) => round.status === "completed");
  const last = completed.at(-1);
  const reviewers: ReviewExhaustedReviewerSummary[] = entry.rounds.flatMap((round) => round.reviewers.map((reviewer) => ({
    round: round.round,
    job_id: reviewer.job_id ?? reviewer.reviewer_key,
    ...(reviewer.subtask_id !== undefined ? { subtask_id: reviewer.subtask_id } : {}),
    harness: reviewer.harness ?? UNKNOWN_ROUTE,
    model: reviewer.model ?? UNKNOWN_ROUTE,
    ...(reviewer.vendor !== undefined ? { vendor: reviewer.vendor } : {}),
    ...(reviewer.decision !== undefined ? { decision: reviewer.decision } : {}),
    contract: reviewer.contract,
  })));
  const fingerprint = last?.artifact_digest ?? entry.artifact_digest;
  return {
    lineage_id: entry.lineage_id,
    reason,
    rounds_used: completed.length,
    base_rounds: entry.base_rounds,
    ceiling: entry.ceiling,
    earned_round: { status: entry.earned_round_status, ineligible_because: [...entry.ineligible_because] },
    blockers_per_round: completed.map((round) => round.open_blockers.length),
    closed_per_round: completed.map((round) => round.closed_from_prior.length),
    open_blockers: (last?.open_blockers ?? []).map((blocker) => ({
      finding_id: blocker.finding_id,
      severity: blocker.severity,
      ...(blocker.file !== undefined ? { file: blocker.file } : {}),
      ...(blocker.line !== undefined ? { line: blocker.line } : {}),
      ...(blocker.requirement_id !== undefined ? { requirement_id: blocker.requirement_id } : {}),
      description: blocker.description,
      grounded: blocker.grounded,
    })),
    last_fingerprint: fingerprint?.trim() ? fingerprint : UNAVAILABLE_FINGERPRINT,
    reviewers,
    next_step: "ask_user",
  };
}

/**
 * The packet refusing a fast-tier caller past its hard cap of `FAST_TIER_MAX_ROUNDS` on a lineage that may still have budget for
 * other callers: built from the lineage as it was before this admission (budget, history), never persisted.
 */
function fastTierCapPacket(entry: LineageEntry, snapshot: LineageRollbackSnapshot): ReviewExhaustedDetails {
  const view = structuredClone(entry);
  view.base_rounds = snapshot.previous_base_rounds;
  view.ceiling = snapshot.previous_ceiling;
  return buildReviewExhaustedDetails(view, "budget_exhausted");
}

function exhaust(entry: LineageEntry, reason: LineageExhaustedReason): ReviewExhaustedDetails {
  entry.status = "exhausted";
  entry.exhausted_reason = reason;
  entry.escalation = buildReviewExhaustedDetails(entry, reason);
  return entry.escalation;
}

/**
 * Merges a round whose reservations are all settled and applies the convergence rules: approval, S2 (stalled), the earned
 * confirmation round at K, and `confirmation_failed` on K + 1. Never approves anything that is not a unanimous approval.
 */
function completeRound(entry: LineageEntry, round: LineageRound, now: string): void {
  const prior = mergeRoundInPlace(entry, round);
  Object.assign(round, { status: "completed", completed_at: now });
  if (round.is_confirmation) {
    if (round.all_approved) entry.status = "approved";
    else exhaust(entry, "confirmation_failed");
    return;
  }
  if (round.all_approved) {
    entry.status = "approved";
    return;
  }
  // S2: from round 3, two consecutive rounds that closed nothing stall the lineage, also when invalid or missing verdicts
  // carried the open blockers forward (or left none) without a clean approval.
  if (round.round >= 3 && prior !== undefined && prior.closed_from_prior.length === 0 && round.closed_from_prior.length === 0) {
    exhaust(entry, "stalled");
    return;
  }
  if (round.round >= entry.base_rounds) {
    const verdict = evaluateConfirmationEligibility({
      ...(entry.tier !== undefined ? { tier: entry.tier } : {}),
      base_rounds: entry.base_rounds, ceiling: entry.ceiling, earned_round_used: entry.earned_round_used, round,
      ...(prior !== undefined ? { previous_open_count: prior.open_blockers.length } : {}),
      ...(round.artifact_digest !== undefined ? { artifact_digest: round.artifact_digest } : {}),
      ...(prior?.artifact_digest !== undefined ? { previous_artifact_digest: prior.artifact_digest } : {}),
    });
    if (verdict.eligible) {
      entry.status = "active";
      entry.earned_round_status = "eligible";
      entry.ineligible_because = [];
    } else {
      entry.earned_round_status = "ineligible";
      entry.ineligible_because = verdict.ineligible_because;
      exhaust(entry, "budget_exhausted");
    }
    return;
  }
  entry.status = "active";
}

/**
 * Expected peers of a round that have not recorded an outcome yet. The earned confirmation round admits exactly one reviewer, so it
 * never waits for a peer (peers persisted on one by an older version included): its single reviewer settles it.
 */
function missingExpectedPeers(round: LineageRound): string[] {
  if (round.is_confirmation) return [];
  const recorded = new Set(round.reviewers.map((reviewer) => reviewer.reviewer_key));
  return (round.expected_peers ?? []).filter((peer) => !recorded.has(peer));
}

/** A round is settled once no reservation of it is outstanding and every expected peer has recorded. */
function roundIsSettled(entry: LineageEntry, round: LineageRound): boolean {
  return !entry.active_reservations.some((reservation) => reservation.round === round.round) && missingExpectedPeers(round).length === 0;
}

/**
 * After an outcome or a release: a settled round with reviewers is merged and judged; an unsettled one only refreshes its
 * merged union (visible progress), so a fast or sequential first peer never fires a terminal rule ahead of the others.
 */
function settleRound(entry: LineageEntry, round: LineageRound, now: string): void {
  if (round.status !== "open" || entry.status === "exhausted" || round.reviewers.length === 0) return;
  if (roundIsSettled(entry, round)) {
    completeRound(entry, round, now);
    return;
  }
  mergeRoundInPlace(entry, round);
}

function boundedPeers(existing: readonly string[] | undefined, added: readonly string[] | undefined): string[] | undefined {
  const peers = [...new Set([...(existing ?? []), ...(added ?? []).map((peer) => clip(peer.trim(), MAX_KEY_CHARS)).filter(Boolean)])];
  return peers.length > 0 ? peers.slice(0, MAX_PEER_REVIEWERS_PER_ROUND) : undefined;
}

function priorOpenIds(entry: LineageEntry, round: number): string[] {
  const prior = round >= 2 ? entry.rounds[round - 2] : undefined;
  const ids = new Set<string>();
  for (const blocker of prior?.open_blockers ?? []) {
    ids.add(blocker.finding_id);
    if (blocker.id !== undefined && blocker.id.trim() !== "") ids.add(collapseWhitespace(blocker.id));
  }
  return [...ids].sort(compareCodeUnits);
}

function priorFindingIds(entry: LineageEntry, round: number): string[] {
  const prior = round >= 2 ? entry.rounds[round - 2] : undefined;
  const ids = new Set((prior?.open_blockers ?? []).map((blocker) => collapseWhitespace(blocker.finding_id)).filter((id) => id.length > 0));
  return [...ids].sort(compareCodeUnits);
}

function repairScope(entry: LineageEntry, round: number, touchedPaths: readonly string[] | undefined): string[] {
  const explicit = normalizePathSet(touchedPaths);
  if (explicit.length > 0) return explicit;
  if (entry.touched_paths && entry.touched_paths.length > 0) return [...entry.touched_paths];
  const prior = round >= 2 ? entry.rounds[round - 2] : undefined;
  return normalizePathSet((prior?.open_blockers ?? []).flatMap((blocker) => (blocker.file ? [blocker.file] : [])));
}

function entryHoldsJob(entry: LineageEntry, jobId: string): boolean {
  return entry.job_ids.includes(jobId) ||
    entry.active_reservations.some((reservation) => reservation.job_id === jobId) ||
    entry.rounds.some((round) => round.reviewers.some((reviewer) => reviewer.job_id === jobId));
}

/** Prefers a lineage that is not closed, then the most recently updated one. */
function compareLineagePreference(a: LineageEntry, b: LineageEntry): number {
  return Number(a.status === "closed") - Number(b.status === "closed") || compareCodeUnits(b.updated_at, a.updated_at) ||
    compareCodeUnits(a.lineage_id, b.lineage_id);
}

/** Exhausted lineages first (a caller refusing on the first match can never miss one), then the preference order. */
function compareApplicability(a: LineageEntry, b: LineageEntry): number {
  return Number(b.status === "exhausted") - Number(a.status === "exhausted") || compareLineagePreference(a, b);
}

function isGlob(pattern: string): boolean {
  return GLOB_METACHARACTER.test(pattern);
}

const GLOBSTAR = "**";
/** Alternatives one `{a,b}` segment may expand to; past it the braces stay unexpanded (and compare conservatively). */
const MAX_BRACE_ALTERNATIVES = 32;
/** A path segment that names a file rather than a directory: its literal ending is an extension (`a.ts`, `*.ts`, `.gitignore`). */
const FILE_LIKE_ENDING = /\.[^./*?[\]{}]+$/;

/** Every alternative of the first `{a,b}` group of a segment, expanded recursively; bounded by `MAX_BRACE_ALTERNATIVES`. */
function expandBraces(segment: string): string[] {
  const open = segment.indexOf("{");
  const close = open === -1 ? -1 : segment.indexOf("}", open + 1);
  if (close === -1 || segment.slice(open + 1, close).includes("{")) return [segment];
  const head = segment.slice(0, open);
  const tail = segment.slice(close + 1);
  const expanded: string[] = [];
  for (const option of segment.slice(open + 1, close).split(",")) {
    for (const alternative of expandBraces(`${head}${option}${tail}`)) {
      if (expanded.length >= MAX_BRACE_ALTERNATIVES) return [segment];
      expanded.push(alternative);
    }
  }
  return expanded;
}

/** Inclusive code point range accepted by one glob character position. */
type CodePointRange = readonly [number, number];

/**
 * One position of a glob segment: `*` (any run of characters) or a single character drawn from a set. A literal character is a
 * one-point set; `?` is the negated empty set (any character); `[a-c]` and `[!a]`/`[^a]` are classes, ranges included.
 */
type GlobToken = { kind: "star" } | { kind: "chars"; negated: boolean; ranges: CodePointRange[] };

/** Product states two segments may explore before their intersection is assumed (conservatively: they may share a name). */
const MAX_SEGMENT_INTERSECTION_STATES = 1_000_000;

function codePoint(char: string): number {
  return char.codePointAt(0)!;
}

/** The class starting at `chars[start]` (`[`), with the index of its closing `]`; undefined when it never closes (a literal `[`). */
function parseCharClass(chars: readonly string[], start: number): { token: GlobToken; end: number } | undefined {
  let index = start + 1;
  let negated = false;
  if (chars[index] === "!" || chars[index] === "^") {
    negated = true;
    index++;
  }
  const ranges: CodePointRange[] = [];
  for (let first = true; index < chars.length; index++, first = false) {
    const char = chars[index];
    // A `]` right after the opening (or the negation) is a member, as in every glob dialect.
    if (char === "]" && !first) return { token: { kind: "chars", negated, ranges }, end: index };
    const to = chars[index + 2];
    if (chars[index + 1] === "-" && to !== undefined && to !== "]") {
      const [low, high] = [codePoint(char), codePoint(to)].sort((a, b) => a - b);
      ranges.push([low, high]);
      index += 2;
      continue;
    }
    ranges.push([codePoint(char), codePoint(char)]);
  }
  return undefined;
}

/** The positions of one glob segment (braces already expanded), per code point; consecutive stars collapse into one. */
function tokenizeSegment(segment: string): GlobToken[] {
  const chars = Array.from(segment);
  const tokens: GlobToken[] = [];
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    if (char === "*") {
      if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
      continue;
    }
    if (char === "?") {
      tokens.push({ kind: "chars", negated: true, ranges: [] });
      continue;
    }
    const charClass = char === "[" ? parseCharClass(chars, index) : undefined;
    if (charClass) {
      tokens.push(charClass.token);
      index = charClass.end;
      continue;
    }
    tokens.push({ kind: "chars", negated: false, ranges: [[codePoint(char), codePoint(char)]] });
  }
  return tokens;
}

/** Whether `range` lies entirely inside the union of `cover`. */
function rangeCovered(range: CodePointRange, cover: readonly CodePointRange[]): boolean {
  let next = range[0];
  for (const [low, high] of [...cover].sort((a, b) => a[0] - b[0])) {
    if (low > next) break;
    next = Math.max(next, high + 1);
    if (next > range[1]) return true;
  }
  return next > range[1];
}

/** Whether some single character belongs to both sets. Two negated sets always share one: each excludes finitely many. */
function charSetsIntersect(a: Extract<GlobToken, { kind: "chars" }>, b: Extract<GlobToken, { kind: "chars" }>): boolean {
  if (a.negated && b.negated) return true;
  if (!a.negated && !b.negated) return a.ranges.some(([low, high]) => b.ranges.some(([otherLow, otherHigh]) => low <= otherHigh && otherLow <= high));
  const [positive, negative] = a.negated ? [b, a] : [a, b];
  return positive.ranges.some((range) => !rangeCovered(range, negative.ranges));
}

/**
 * Whether one name matches both token sequences: a walk over the product of the two segment automata, memoized per position pair.
 * A star either ends (moves past itself) or absorbs the other side's next position; two character positions advance together
 * only when their sets share a character. Exact for literals, `*`, `?`, classes, ranges and negated classes.
 */
function tokensIntersect(first: readonly GlobToken[], second: readonly GlobToken[]): boolean {
  if ((first.length + 1) * (second.length + 1) > MAX_SEGMENT_INTERSECTION_STATES) return true;
  const memo = new Map<number, boolean>();
  const visit = (i: number, j: number): boolean => {
    const key = i * (second.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    const left = first[i];
    const right = second[j];
    if (left === undefined && right === undefined) result = true;
    else if (left?.kind === "star") result = visit(i + 1, j) || (right !== undefined && visit(i, j + 1));
    else if (right?.kind === "star") result = visit(i, j + 1) || (left !== undefined && visit(i + 1, j));
    else if (left === undefined || right === undefined) result = false;
    else result = charSetsIntersect(left, right) && visit(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

/**
 * Whether one name can match both segment patterns (every brace alternative of each side is tried): an exact intersection of the
 * supported constructs, so `[ab].ts` and `[cd].ts`, `[a-c]` and `[d-f]`, or `*.ts` and `*.js` are disjoint, while `[ab].ts` and
 * `[bc].ts`, `[!a]` and `b`, or `*.ts` and `*.d.ts` share a name.
 */
function segmentsIntersect(first: string, second: string): boolean {
  return expandBraces(first).some((left) => expandBraces(second).some((right) => {
    if (!isGlob(left) && !isGlob(right)) return left === right;
    return tokensIntersect(tokenizeSegment(left), tokenizeSegment(right));
  }));
}

/**
 * The segments of a path or glob as a sequence of whole-segment patterns. An explicit directory (a trailing `/` in the input) and
 * a pattern whose last segment does not end in a file extension may hold files, so they also cover everything below them (a
 * trailing `**`): `src/dir` holds `src/dir/new.ts`, `src/*` holds `src/a/b.ts`, and `src/dir.v1/` is a directory whatever dots its
 * name has; but `src/**\/*.ts` (or a literal `src/a.ts`) names files only.
 */
function surfaceSegments(pattern: string, directory = false): string[] {
  const segments = pattern.split("/").filter((segment, index, all) => !(segment === GLOBSTAR && all[index - 1] === GLOBSTAR));
  const last = segments.at(-1);
  const fileLike = !directory && last !== undefined && expandBraces(last).every((alternative) => FILE_LIKE_ENDING.test(alternative));
  if (last !== undefined && last !== GLOBSTAR && !fileLike) segments.push(GLOBSTAR);
  return segments;
}

/** Whether some path matches both segment sequences (`**` matches any number of whole segments), memoized per position pair. */
function segmentSequencesIntersect(first: readonly string[], second: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const visit = (i: number, j: number): boolean => {
    const key = i * (second.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (i === first.length && j === second.length) result = true;
    else if (i < first.length && first[i] === GLOBSTAR) result = visit(i + 1, j) || (j < second.length && visit(i, j + 1));
    else if (j < second.length && second[j] === GLOBSTAR) result = visit(i, j + 1) || (i < first.length && visit(i + 1, j));
    else if (i === first.length || j === second.length) result = false;
    else result = segmentsIntersect(first[i], second[j]) && visit(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

/**
 * Whether a target path or scope pattern and a tracked one can name a common file. Two literal paths overlap when equal or one
 * is a directory of the other. Otherwise the repository's own scope match decides first (`matchesScope`: the glob matches the
 * literal), then a segment-wise intersection: a directory (a last segment without a file extension, like `src/dir`) intersects
 * every glob that can match a file below it (`src/**\/*.ts`), while globs that can never name one file (`src/**\/*.ts` and
 * `src/**\/*.js`) are disjoint, whatever static prefix they share.
 */
function surfaceEntriesIntersect(target: SurfaceEntry, tracked: SurfaceEntry): boolean {
  const targetGlob = isGlob(target.path);
  const trackedGlob = isGlob(tracked.path);
  if (!targetGlob && !trackedGlob) {
    return target.path === tracked.path || target.path.startsWith(`${tracked.path}/`) || tracked.path.startsWith(`${target.path}/`);
  }
  if (!targetGlob && matchesScope(target.path, [tracked.path])) return true;
  if (!trackedGlob && matchesScope(tracked.path, [target.path])) return true;
  return segmentSequencesIntersect(surfaceSegments(target.path, target.directory), surfaceSegments(tracked.path, tracked.directory));
}

/** A normalized surface path plus whether its input named a directory explicitly (a trailing `/`, which normalization drops). */
interface SurfaceEntry { path: string; directory: boolean }

const EXPLICIT_DIRECTORY = /[\\/]\s*$/;

function surfaceEntries(paths: readonly string[]): SurfaceEntry[] {
  const entries = new Map<string, SurfaceEntry>();
  for (const raw of paths) {
    const path = normalizeRepoPath(raw);
    if (path === "") continue;
    const directory = EXPLICIT_DIRECTORY.test(raw);
    // The same path named once as a directory and once plainly is kept as the directory: it covers strictly more.
    if (!entries.get(path)?.directory) entries.set(path, { path, directory });
  }
  return [...entries.values()];
}

/**
 * Scope entries as a lineage stores them (M6): normalized like `normalizePathSet`, but an entry given as an explicit directory
 * (trailing `/`) keeps one trailing `/`, so `src/dir.v1/` stays a directory for `surfacesIntersect` instead of becoming the
 * file-like `src/dir.v1`. The directory form wins over a plain duplicate (it covers strictly more); code-unit sorted.
 */
export function normalizeScopeSet(paths: readonly string[] | undefined): string[] {
  const stored = surfaceEntries(paths ?? [])
    .map(({ path, directory }) => (directory && !path.endsWith("/") ? `${path}/` : path));
  return [...new Set(stored)].sort(compareCodeUnits);
}

/**
 * True when any target entry intersects any tracked entry: no share threshold, a single real intersection counts. An entry given
 * with a trailing `/` is an explicit directory (never a file, whatever dots its name holds), so pass raw inputs to keep that.
 */
export function surfacesIntersect(target: readonly string[], tracked: readonly string[]): boolean {
  const left = surfaceEntries(target);
  const right = surfaceEntries(tracked);
  return left.some((entry) => right.some((other) => surfaceEntriesIntersect(entry, other)));
}

/** `child` is `parent` itself or lies inside it (both absolute). */
function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function lineageWorktrees(entry: LineageEntry): string[] {
  return [...new Set([...(entry.worktree_paths ?? []), ...(entry.worktree_path !== undefined ? [entry.worktree_path] : [])])];
}

/** The generation a remembered worktree was linked in; one without a tag (stored before M25) counts as generation 0. */
function worktreeGeneration(entry: Pick<LineageEntry, "worktree_generations">, worktree: string): number {
  return entry.worktree_generations?.find((tag) => tag.path === worktree)?.generation ?? 0;
}

/** Re-derives `worktree_generations` for exactly the remembered worktrees, keeping each tag unless `tag` names another one. */
function retagWorktrees(entry: LineageEntry, tag?: LineageWorktreeGeneration): void {
  const tags = lineageWorktrees(entry).map((path) => ({
    path, generation: tag !== undefined && tag.path === path ? tag.generation : worktreeGeneration(entry, path),
  }));
  if (tags.length > 0) entry.worktree_generations = tags;
  else delete entry.worktree_generations;
}

/**
 * Whether a remembered worktree belongs to the lineage's cycle (M25): one linked in its current generation, or, for a closed
 * lineage (whose generation was bumped when it closed), in the cycle that closed. A worktree of an earlier, finished cycle never
 * resolves to a reopened one unless `historical` asks for every generation.
 */
function worktreeInCycle(entry: LineageEntry, worktree: string, historical: boolean): boolean {
  if (historical) return true;
  const generation = worktreeGeneration(entry, worktree);
  return entry.status === "closed" ? generation >= entry.generation - 1 : generation === entry.generation;
}

// --- ledger ---------------------------------------------------------------------------------------------------------

export interface LineageBudgetInput {
  tier?: WorkflowTier;
  maxReviewRounds?: number;
  repairAllowance?: number;
}

export interface LineageContextInput extends LineageBudgetInput {
  baseCommit?: string;
  artifactKey?: string;
  scope?: readonly string[];
  touchedPaths?: readonly string[];
  contextId?: string;
  planId?: string;
}

export interface ReserveReviewRoundInput extends LineageContextInput {
  repoKey: string;
  lineageId: string;
  /** Fingerprint of the artifact version under review (worktree tree digest or scoped fingerprint). */
  artifactDigest?: string;
  /**
   * Git tree of the artifact version under review, kept on the reservation; it reaches the round only if this reservation records
   * an outcome that names no tree of its own (an invalid hash is ignored).
   */
  reviewTree?: string;
  /** The caller injected the server's delta review packet into this reviewer's prompt (see `roundRequiresAttestation`). */
  deltaPacketInjected?: boolean;
  /** Stable reviewer identity within a round; defaults to the subtask ID, then the job ID. */
  reviewerKey?: string;
  subtaskId?: string;
  jobId?: string;
  harness?: string;
  model?: string;
  vendor?: string;
  /**
   * Reviewer keys of every peer that must review this artifact version in the same round (parallel or sequential stages); the
   * round's terminal rules wait until all of them recorded. Without it, outstanding reservations alone hold the round open.
   */
  expectedPeers?: readonly string[];
  /** The process holding the reservation; defaults to this process (see `reapDeadReservations`). */
  owner?: LineageOwner;
  /**
   * M26: producer jobs the caller is about to link to this lineage after the reservation. The admission is refused
   * (`integration_claimed`) while any of them, or `jobId`, is a candidate of another live integration claim.
   */
  producerJobIds?: readonly string[];
  /** M26: owner token of an integration claim this caller holds itself; its own candidates are not refused. */
  integrationOwnerToken?: string;
}

/** Why a reservation was refused without exhausting the lineage. */
export type LineageReservationRefusal =
  | "final_verdict" | "duplicate_reviewer" | "confirmation_single_reviewer" | "prior_round_open" | "round_full" | "integration_claimed";

export type ReserveReviewRoundResult =
  | {
    ok: true;
    lineage_id: string;
    round: number;
    is_confirmation: boolean;
    reservation_token: string;
    base_rounds: number;
    ceiling: number;
    /** IDs of the blockers open after the previous round (`finding_id` and `id`), for delta normalization. */
    prior_open_ids: string[];
    /**
     * F13: only the canonical `finding_id`s of the blockers open after the previous round (whitespace-collapsed, sorted, unique),
     * without the ordinal `id` aliases `prior_open_ids` also carries.
     */
    prior_finding_ids: string[];
    /** Paths the repair under review owns, for delta normalization. */
    repair_scope: string[];
    /** True when the reviewer joined an already reserved round of the same artifact version (a parallel or later peer). */
    joined: boolean;
    /** True when this job already held (or recorded) a reservation, so nothing new was reserved. */
    already_reserved: boolean;
  }
  | { ok: false; lineage_id: string; exhausted: ReviewExhaustedDetails }
  | { ok: false; lineage_id: string; round: number; refused: LineageReservationRefusal; message: string };

export interface RecordReviewOutcomeInput {
  repoKey: string;
  lineageId: string;
  reservationToken: string;
  contract: ContractStatus;
  /** The validated verdict; required for a `valid` contract to count as one. */
  verdict?: VerdictContract;
  hasAccessDenials?: boolean;
  approvalEvidence?: ApprovalEvidenceClass;
  jobId?: string;
  subtaskId?: string;
  harness?: string;
  model?: string;
  vendor?: string;
  /** Git tree the reviewer reviewed; kept on its record, and on the round when it has none yet (an invalid hash is ignored). */
  reviewTree?: string;
  /**
   * F6: the tree the reviewer actually inspected could not be snapshotted, so the tree its reservation was admitted with (taken
   * before a fresh worktree existed) is never used as the round's reviewed tree either.
   */
  reviewTreeUnavailable?: boolean;
  /** The reviewer's prompt carried the server's delta review packet. */
  deltaPacketInjected?: boolean;
}

/** Records a delta-packet injection on `round` (the reviewed tree comes from recorded outcomes: see `refreshRoundReviewTree`). */
function markDeltaPacket(round: LineageRound, deltaPacketInjected: boolean | undefined): void {
  if (deltaPacketInjected === true) round.delta_packet_injected = true;
}

/**
 * F6: the round's reviewed tree comes from its RECORDED outcomes (the first valid one carrying a tree, else any recorded one),
 * never from an admission alone, so a cancelled or released reservation can never pin it. The tree a just-recorded reservation
 * was admitted with is only the last fallback, when no outcome and no earlier record of the round named one.
 */
function refreshRoundReviewTree(round: LineageRound, reservationTree: string | undefined): void {
  const recorded = round.reviewers.find((reviewer) => reviewer.contract === "valid" && isGitObjectHash(reviewer.review_tree)) ??
    round.reviewers.find((reviewer) => isGitObjectHash(reviewer.review_tree));
  const tree = recorded?.review_tree ?? round.review_tree ?? (isGitObjectHash(reservationTree) ? reservationTree.toLowerCase() : undefined);
  if (tree !== undefined) round.review_tree = tree;
}

export interface RecordReviewOutcomeResult {
  entry?: LineageEntry;
  /**
   * False when the reservation was unknown or already recorded (an idempotent repeat, which also names its `round` and is only
   * returned after the store directory was fsynced, so a retry after a crash between rename and fsync is durable too).
   */
  recorded: boolean;
  round?: number;
  /** Set when the lineage is exhausted after this call. */
  exhausted?: ReviewExhaustedDetails;
  /**
   * F1b: prior open blockers this reviewer's `approve` left unattested, so the ledger stored it as `request_changes` (also on an
   * idempotent repeat of that record).
   */
  vetoed_unattested_ids?: string[];
}

export interface LinkJobInput extends LineageContextInput {
  jobId: string;
  kind?: LineageJobKind;
  artifactDigest?: string;
  worktreePath?: string;
  /** Generation `worktreePath` belongs to; defaults to the lineage's current generation (a later one is never recorded). */
  worktreeGeneration?: number;
  /** Vendor family of an author or repair job; recorded in `producer_vendors` (`unknown` when absent). */
  vendor?: string;
  /** M26: owner token of an integration claim this caller holds itself; its own candidates may still be linked. */
  integrationOwnerToken?: string;
}

/**
 * F5: an active lineage whose latest completed round did not approve (a `request_changes` or `block` verdict, an invalid verdict,
 * or an approval vetoed for unattested prior blockers): its candidates may not be integrated until a later round approves.
 */
export interface LineageReviewBlockedDetails {
  lineage_id: string;
  /** The latest completed round, whose merged verdict is not an approval. */
  round: number;
  /** `finding_id`s of that round's open blockers (empty when, e.g., an invalid verdict blocked it). */
  open_blockers: string[];
  reason: string;
}

/**
 * A refusal always carries `exhausted` (existing callers build their error from it). When `blocked` is set the lineage is NOT
 * exhausted: `exhausted` is then only a compatibility snapshot of its review history (never persisted), and callers should report
 * `blocked` first.
 */
export type IntegrationGateResult =
  | { allowed: true; lineages: LineageEntry[] }
  | { allowed: false; exhausted: ReviewExhaustedDetails; blocked?: LineageReviewBlockedDetails; lineages: LineageEntry[] };

/** An integration candidate: its job ID and, when its record names them, the lineage (and generation) it was linked to. */
export interface IntegrationCandidateRef {
  jobId: string;
  lineageId?: string;
  /** The lineage generation the candidate was produced in; a candidate of an earlier, closed cycle is not gated by a later one. */
  generation?: number;
}

/** What `findApplicableLineages` matches against. */
export interface ApplicableLineageQuery {
  /** Paths (or scope globs) the caller is about to review or write. */
  touchedPaths?: readonly string[];
  scope?: readonly string[];
  /** Only lineages on this base commit apply; undefined matches lineages without one. */
  baseCommit?: string;
  /** A deliverable key: a lineage of another deliverable never applies, however much the scopes intersect. */
  artifactKey?: string;
  /** Defaults to active and exhausted lineages. */
  statuses?: readonly LineageStatus[];
}

export type IntegrationClaimResult =
  | { ok: true; owner: LineageOwner; lineage_ids: string[]; candidate_job_ids?: string[] }
  | { ok: false; lineage_id: string; held_by: LineageOwner }
  | { ok: false; lineage_id: string; refused: "review_in_flight" | "generation_changed"; message: string };

export interface IntegrationClaimOptions {
  owner?: LineageOwner;
  isOwnerAlive?: (owner: LineageOwner) => boolean;
  /**
   * Refuse, under the same lock, while any claimed lineage has an outstanding review reservation: no review can then settle (and
   * exhaust the lineage) while the claim is held, because a new reservation is refused for a claimed lineage.
   */
  refuseActiveReviews?: boolean;
  /** Generation each lineage had when the caller gated it; a lineage closed (and perhaps reopened) since is refused. */
  generations?: Readonly<Record<string, number>>;
  /**
   * M26: the integration's candidate job IDs, held durably with the claim (even when `lineageIds` is empty): until the claim is
   * released, `linkJobToLineage` and `reserveReviewRound` refuse to bind any of them to a lineage (new or known) for any caller but
   * this owner, so no review can be admitted for a candidate after the integration's last lineage read. Re-claiming with the same
   * owner adds to the held set.
   */
  candidateJobIds?: readonly string[];
}

/**
 * M26: a link or review admission refused because the job is a candidate of a live `orch_integrate` claim. Typed as a retryable
 * `CONCURRENCY_LIMIT` (it clears once the integration releases its claim), with `refused: "integration_claimed"`.
 */
export class LineageIntegrationClaimedError extends Error {
  readonly code = "CONCURRENCY_LIMIT";
  readonly retryable = true;
  readonly refused = "integration_claimed";

  constructor(readonly job_id: string, message: string) {
    super(message);
  }
}

export interface ReapedReservation {
  lineage_id: string;
  reservation_token: string;
  owner: LineageOwner;
}

/** Thrown when a repository already holds `MAX_LINEAGES_PER_REPO` lineages that may not be evicted. */
export class LineageCapacityError extends Error {
  readonly code = "LINEAGE_CAPACITY";
}

/** This process as a reservation or claim owner. */
export function currentLineageOwner(now = new Date().toISOString()): LineageOwner {
  return { pid: process.pid, host_id: currentHostId(), token: PROCESS_INSTANCE_TOKEN, started_at: now };
}

/**
 * A fresh owner of this process with its own token (one integration claim), registered as live so no other copy of the ledger
 * mistakes it for a dead owner; `retireLineageOwner` unregisters it once its claim is released.
 */
export function mintLineageOwner(now = new Date().toISOString()): LineageOwner {
  const token = randomUUID();
  liveProcessTokens.add(token);
  return { pid: process.pid, host_id: currentHostId(), token, started_at: now };
}

/**
 * Unregisters an owner minted by `mintLineageOwner` and remembers it as retired in this isolate, so its leftover claims read as
 * dead here; the process's own instance token is never retired.
 */
export function retireLineageOwner(owner: Pick<LineageOwner, "token">): void {
  if (owner.token === PROCESS_INSTANCE_TOKEN) return;
  liveProcessTokens.delete(owner.token);
  retiredOwnerTokens.add(owner.token);
  if (retiredOwnerTokens.size > MAX_RETIRED_OWNER_TOKENS) retiredOwnerTokens.delete(retiredOwnerTokens.values().next().value!);
}

/** True when the owner provably started before a process that started at `processStartMs` (an unparsable time proves nothing). */
function ownerPredatesProcess(owner: LineageOwner, processStartMs: number): boolean {
  const ownerStart = Date.parse(owner.started_at);
  return Number.isFinite(ownerStart) && ownerStart < processStartMs - OWNER_START_SLACK_MS;
}

let linuxBootTimeMs: number | null | undefined;

/** Boot time from `/proc/stat` (`btime`), cached; undefined off Linux or when unreadable. */
function bootTimeMs(): number | undefined {
  if (linuxBootTimeMs === undefined) {
    try {
      const match = /^btime\s+(\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
      linuxBootTimeMs = match ? Number(match[1]) * 1000 : null;
    } catch {
      linuxBootTimeMs = null;
    }
  }
  return linuxBootTimeMs ?? undefined;
}

/** Wall-clock start of another live process (Linux `/proc/<pid>/stat`), or undefined when the platform cannot tell. */
function processStartMs(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  const boot = bootTimeMs();
  if (boot === undefined) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is parenthesized and may itself hold spaces or parentheses: count fields after its last ")".
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[PROC_STAT_STARTTIME_INDEX]);
    return Number.isFinite(ticks) ? boot + (ticks * 1000) / LINUX_CLOCK_TICKS_PER_SECOND : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True unless the owner is proven gone, judged per OS process (never per isolate):
 * - an owner on another host is never proven dead here;
 * - an owner with this process's PID is dead only when this isolate retired its token, or when it provably started before this
 *   process (an earlier process that had our PID). A token unknown to this isolate (minted by a `worker_threads` worker or by
 *   another copy of this module in the same live process) is ALIVE;
 * - any other PID is dead when the OS says it is gone (`ESRCH`), or when the process now holding that PID provably started
 *   after the owner (PID reuse).
 */
export function isLineageOwnerAlive(owner: LineageOwner): boolean {
  if (owner.host_id !== currentHostId()) return true;
  if (owner.pid === process.pid) {
    if (retiredOwnerTokens.has(owner.token)) return false;
    if (liveProcessTokens.has(owner.token)) return true;
    return !ownerPredatesProcess(owner, PROCESS_START_MS);
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
  }
  const started = processStartMs(owner.pid);
  return started === undefined || !ownerPredatesProcess(owner, started);
}

export interface LineageLedgerOptions {
  /** How long a write waits for another process's lock on the same repository store; defaults to 10 seconds. */
  lockWaitMs?: number;
}

/** Shared across instances addressing the same store in this process. */
const lineageWrites = new Map<string, Promise<void>>();

/** What one read-modify-write decided: its result, whether the store is written, and whether only the directory is fsynced. */
interface MutationResult<T> {
  value: T;
  write: boolean;
  syncDirectory?: boolean;
}

function emptyStore(repoKey: string, now: string): LineageStoreRecord {
  return { schema_version: 1, repo_key: repoKey, updated_at: now, lineages: {} };
}

function newEntry(repoKey: string, lineageId: string, context: LineageContextInput, generation: number, now: string): LineageEntry {
  const budget = computeReviewBudget(context);
  const scope = normalizeScopeSet(context.scope);
  const touched = normalizePathSet(context.touchedPaths);
  return {
    lineage_id: lineageId,
    repo_key: repoKey,
    generation,
    ...(context.baseCommit?.trim() ? { base_commit: context.baseCommit.trim() } : {}),
    ...(context.artifactKey?.trim() ? { artifact_key: clip(context.artifactKey.trim(), MAX_KEY_CHARS) } : {}),
    ...(context.contextId?.trim() ? { context_id: clip(context.contextId.trim(), MAX_KEY_CHARS) } : {}),
    ...(scope.length > 0 ? { scope: scope.slice(0, MAX_TRACKED_PATHS) } : {}),
    ...(touched.length > 0 ? { touched_paths: touched.slice(0, MAX_TRACKED_PATHS) } : {}),
    ...(context.tier !== undefined ? { tier: context.tier } : {}),
    status: "active",
    base_rounds: budget.base_rounds,
    ceiling: budget.ceiling,
    earned_round_used: false,
    earned_round_status: "not_evaluated",
    ineligible_because: [],
    rounds: [],
    active_reservations: [],
    job_ids: [],
    ...(context.planId ? { plan_ids: [context.planId] } : {}),
    created_at: now,
    updated_at: now,
  };
}

/**
 * Budget inputs only ever tighten an existing lineage, so a fresh plan with a looser budget cannot buy extra rounds. Rounds already
 * opened stay inside the budget (the next round is then refused as `budget_exhausted`), so a tightened store never contradicts
 * its own history; a fast tier is a hard cap of 2 whatever was persisted before.
 */
function tightenBudget(entry: LineageEntry, context: LineageBudgetInput): void {
  const explicit = context.tier !== undefined || context.maxReviewRounds !== undefined || context.repairAllowance !== undefined;
  const budget = explicit ? computeReviewBudget(context) : { base_rounds: entry.base_rounds, ceiling: entry.ceiling };
  const baseSpent = entry.rounds.filter((round) => !round.is_confirmation).length;
  const spent = entry.rounds.length;
  const fastAllowed = spent <= FAST_TIER_MAX_ROUNDS;
  if (context.tier === "fast" && fastAllowed) entry.tier = "fast";
  else if (context.tier !== undefined && entry.tier === undefined && context.tier !== "fast") entry.tier = context.tier;
  let base = Math.min(entry.base_rounds, budget.base_rounds);
  let ceiling = Math.min(entry.ceiling, budget.ceiling);
  if (entry.tier === "fast" || context.tier === "fast") {
    base = Math.min(base, FAST_TIER_MAX_ROUNDS);
    ceiling = Math.min(ceiling, base);
  }
  entry.base_rounds = Math.min(MAX_REVIEW_CEILING, Math.max(1, base, baseSpent));
  entry.ceiling = Math.min(MAX_REVIEW_CEILING, Math.max(entry.base_rounds, ceiling, spent));
}

function storedPath(path: string): string {
  return clip(path, MAX_PATH_CHARS);
}

/**
 * Records the worktree as the latest one and keeps every earlier one (deduplicated). Never evicts: returns false, changing
 * nothing, when the lineage already remembers `MAX_WORKTREE_PATHS_PER_LINEAGE` other worktrees (see `pruneVanishedWorktrees`).
 */
function rememberWorktree(entry: LineageEntry, worktreePath: string, generation: number): boolean {
  const path = storedPath(worktreePath);
  const known = lineageWorktrees(entry).filter((existing) => existing !== path);
  if (known.length >= MAX_WORKTREE_PATHS_PER_LINEAGE) return false;
  entry.worktree_paths = [...known, path];
  entry.worktree_path = path;
  retagWorktrees(entry, { path, generation });
  return true;
}

/** Forgets the lineage's worktrees that no longer exist on disk (and only those); a path that cannot be checked is kept. */
async function pruneVanishedWorktrees(entry: LineageEntry): Promise<void> {
  const kept: string[] = [];
  for (const path of lineageWorktrees(entry)) {
    const vanished = await lstat(path).then(() => false, (error: unknown) => hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR"));
    if (!vanished) kept.push(path);
  }
  if (kept.length > 0) entry.worktree_paths = kept;
  else delete entry.worktree_paths;
  if (entry.worktree_path !== undefined && !kept.includes(entry.worktree_path)) {
    if (kept.length > 0) entry.worktree_path = kept.at(-1)!;
    else delete entry.worktree_path;
  }
  retagWorktrees(entry);
}

/**
 * Remembers a newly linked worktree, tagged with the generation it was linked in. At the bound, worktrees gone from disk are
 * reclaimed first; when every remembered worktree is still on disk the link is refused with `LineageCapacityError`, so no usable
 * worktree ever silently loses its lineage.
 */
async function rememberWorktreeDurably(entry: LineageEntry, worktreePath: string, generation: number): Promise<void> {
  if (rememberWorktree(entry, worktreePath, generation)) return;
  await pruneVanishedWorktrees(entry);
  if (rememberWorktree(entry, worktreePath, generation)) return;
  throw new LineageCapacityError(
    `Review lineage ${entry.lineage_id} already tracks ${MAX_WORKTREE_PATHS_PER_LINEAGE} worktrees that still exist on disk; ` +
    "refusing to link another. Integrate or discard (and clean up) earlier worktrees of this artifact first.",
  );
}

/** Links `jobId` durably to the lineage's current generation; true only when the job had no link before. */
function linkCandidate(store: LineageStoreRecord, entry: LineageEntry, jobId: string | undefined, kind: LineageJobKind | undefined, now: string): boolean {
  if (!jobId || !SAFE_JOB_KEY.test(jobId)) return false;
  const links = store.candidate_to_lineage ??= {};
  const existing = Object.hasOwn(links, jobId) ? links[jobId] : undefined;
  const linkKind = kind ?? (existing?.lineage_id === entry.lineage_id ? existing.kind : undefined);
  const unchanged = existing?.lineage_id === entry.lineage_id && existing.generation === entry.generation && existing.kind === linkKind;
  if (!unchanged) {
    links[jobId] = { lineage_id: entry.lineage_id, generation: entry.generation, ...(linkKind !== undefined ? { kind: linkKind } : {}), linked_at: now };
  }
  return existing === undefined;
}

function candidateLink(store: LineageStoreRecord, jobId: string): LineageCandidateLink | undefined {
  const links = store.candidate_to_lineage;
  return links && Object.hasOwn(links, jobId) ? links[jobId] : undefined;
}

/**
 * M26: the first of `jobIds` a live integration claim of another owner (not `callerToken`) holds as a candidate, with that claim's
 * owner; undefined when none is held. Claims of owners proven gone never block.
 */
function claimedCandidate(
  store: LineageStoreRecord, jobIds: readonly (string | undefined)[], callerToken: string | undefined,
): { jobId: string; owner: LineageOwner } | undefined {
  const claims = store.integration_candidate_claims;
  if (!claims) return undefined;
  const wanted = jobIds.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (wanted.length === 0) return undefined;
  for (const claim of Object.values(claims)) {
    if (callerToken !== undefined && claim.owner.token === callerToken) continue;
    const held = new Set(claim.candidate_job_ids ?? []);
    const jobId = wanted.find((id) => held.has(id));
    if (jobId !== undefined && isLineageOwnerAlive(claim.owner)) return { jobId, owner: claim.owner };
  }
  return undefined;
}

function claimedCandidateMessage(jobId: string): string {
  return `Job ${jobId} is a candidate of an orch_integrate call in flight; link or review it once that integration finished.`;
}

function linkedLineage(store: LineageStoreRecord, jobId: string): LineageEntry | undefined {
  const link = candidateLink(store, jobId);
  return link && Object.hasOwn(store.lineages, link.lineage_id) ? store.lineages[link.lineage_id] : undefined;
}

/**
 * The lineage a candidate belongs to IN ITS OWN generation: a link (or a caller-supplied generation) of an earlier cycle that was
 * closed (applied or superseded) and reopened since belongs to that finished cycle, never to the current one, so the current
 * cycle's exhaustion does not gate it.
 */
function linkedLineageOfGeneration(store: LineageStoreRecord, jobId: string): LineageEntry | undefined {
  const link = candidateLink(store, jobId);
  const entry = linkedLineage(store, jobId);
  return entry && link!.generation === entry.generation ? entry : undefined;
}

/** Whether anything other than the reservation `exceptToken` still references `jobId` in the lineage. */
function jobStillReferenced(entry: LineageEntry, jobId: string, exceptToken: string): boolean {
  return entry.active_reservations.some((reservation) => reservation.reservation_token !== exceptToken && reservation.job_id === jobId) ||
    entry.rounds.some((round) => round.reviewers.some((reviewer) => reviewer.job_id === jobId));
}

function dropLinksOf(store: LineageStoreRecord, lineageId: string): void {
  const links = store.candidate_to_lineage;
  if (!links) return;
  for (const [jobId, link] of Object.entries(links)) if (link.lineage_id === lineageId) delete links[jobId];
}

function deleteLineage(store: LineageStoreRecord, lineageId: string): void {
  delete store.lineages[lineageId];
  dropLinksOf(store, lineageId);
  if (store.integration_claims && Object.hasOwn(store.integration_claims, lineageId)) delete store.integration_claims[lineageId];
}

/**
 * Bounds the durable links: only links of closed or vanished lineages are dropped, oldest first; links of active, approved and
 * exhausted lineages are never evicted (the store byte cap is their only bound).
 */
function pruneCandidateLinks(store: LineageStoreRecord): void {
  const links = store.candidate_to_lineage;
  if (!links) return;
  const entries = Object.entries(links);
  if (entries.length <= MAX_CANDIDATE_LINKS) return;
  const droppable = entries.filter(([, link]) => {
    const entry = Object.hasOwn(store.lineages, link.lineage_id) ? store.lineages[link.lineage_id] : undefined;
    return !entry || entry.status === "closed" || link.generation < entry.generation;
  }).sort(([, a], [, b]) => compareCodeUnits(a.linked_at, b.linked_at));
  let excess = entries.length - MAX_CANDIDATE_LINKS;
  for (const [jobId] of droppable) {
    if (excess-- <= 0) break;
    delete links[jobId];
  }
}

/**
 * Room for one brand-new lineage: closed, then approved lineages are evicted oldest first; when every remaining lineage is active
 * or exhausted the creation is refused (fail closed) while existing lineages keep recording, settling and closing.
 */
function ensureCapacityForNewLineage(store: LineageStoreRecord): void {
  const candidates = evictionCandidates(store);
  while (Object.keys(store.lineages).length >= MAX_LINEAGES_PER_REPO && candidates.length > 0) {
    deleteLineage(store, candidates.shift()!.lineage_id);
  }
  const count = Object.keys(store.lineages).length;
  if (count >= MAX_LINEAGES_PER_REPO) {
    throw new LineageCapacityError(
      `Repository ${store.repo_key} already tracks ${count} active or exhausted review lineages (limit ${MAX_LINEAGES_PER_REPO}); ` +
      "refusing to start another. Resolve, apply or close existing lineages first.",
    );
  }
}

function snapshotOf(entry: LineageEntry, createdLineage: boolean): LineageRollbackSnapshot {
  return {
    previous_status: entry.status,
    ...(entry.closed_reason !== undefined ? { previous_closed_reason: entry.closed_reason } : {}),
    previous_base_rounds: entry.base_rounds,
    previous_ceiling: entry.ceiling,
    ...(entry.tier !== undefined ? { previous_tier: entry.tier } : {}),
    previous_earned_round_used: entry.earned_round_used,
    previous_earned_round_status: entry.earned_round_status,
    previous_ineligible_because: [...entry.ineligible_because],
    ...(entry.artifact_digest !== undefined ? { previous_last_fingerprint: entry.artifact_digest } : {}),
    created_round: false,
    created_lineage: createdLineage,
  };
}

function restoreFromSnapshot(entry: LineageEntry, snapshot: LineageRollbackSnapshot): void {
  entry.status = snapshot.previous_status;
  if (snapshot.previous_closed_reason !== undefined) entry.closed_reason = snapshot.previous_closed_reason;
  else delete entry.closed_reason;
  entry.base_rounds = snapshot.previous_base_rounds;
  entry.ceiling = snapshot.previous_ceiling;
  if (snapshot.previous_tier !== undefined) entry.tier = snapshot.previous_tier;
  else delete entry.tier;
  entry.earned_round_used = snapshot.previous_earned_round_used;
  entry.earned_round_status = snapshot.previous_earned_round_status;
  entry.ineligible_because = [...snapshot.previous_ineligible_because];
  if (snapshot.previous_last_fingerprint !== undefined) entry.artifact_digest = snapshot.previous_last_fingerprint;
  else delete entry.artifact_digest;
}

function absorbContext(entry: LineageEntry, context: LineageContextInput): void {
  const touched = normalizePathSet(context.touchedPaths);
  if (touched.length > 0) entry.touched_paths = boundedUnion(entry.touched_paths, touched, MAX_TRACKED_PATHS).sort(compareCodeUnits);
  const scope = normalizeScopeSet(context.scope);
  if (scope.length > 0 && entry.scope === undefined) entry.scope = scope.slice(0, MAX_TRACKED_PATHS);
  if (entry.base_commit === undefined && context.baseCommit?.trim()) entry.base_commit = context.baseCommit.trim();
  if (context.planId) entry.plan_ids = boundedUnion(entry.plan_ids, [context.planId], MAX_PLAN_IDS_PER_LINEAGE);
}

/** The admission-added metadata fields of a rollback snapshot (everything a release must take back besides the round). */
type AdmissionAdditions = Pick<LineageRollbackSnapshot,
  "added_touched_paths" | "evicted_touched_paths" | "added_plan_ids" | "evicted_plan_ids" | "set_scope" | "set_base_commit" |
  "added_expected_peers">;

const ADDITION_KEYS = [
  "added_touched_paths", "evicted_touched_paths", "added_plan_ids", "evicted_plan_ids", "set_scope", "set_base_commit",
  "added_expected_peers",
] as const satisfies ReadonlyArray<keyof AdmissionAdditions>;

/** The context metadata of an entry, captured before an admission absorbs its own. */
interface ContextMetadata { touched: string[]; plans: string[]; hasScope: boolean; hasBase: boolean }

function contextMetadataOf(entry: LineageEntry): ContextMetadata {
  return {
    touched: [...(entry.touched_paths ?? [])], plans: [...(entry.plan_ids ?? [])],
    hasScope: entry.scope !== undefined, hasBase: entry.base_commit !== undefined,
  };
}

function difference(items: readonly string[], minus: readonly string[]): string[] {
  const excluded = new Set(minus);
  return items.filter((item) => !excluded.has(item));
}

/** What `absorbContext` changed between `before` and the entry now: exactly what this admission must take back. */
function contextAdditions(before: ContextMetadata, entry: LineageEntry): AdmissionAdditions {
  const touched = entry.touched_paths ?? [];
  const plans = entry.plan_ids ?? [];
  const addedTouched = difference(touched, before.touched);
  const evictedTouched = difference(before.touched, touched);
  const addedPlans = difference(plans, before.plans);
  const evictedPlans = difference(before.plans, plans);
  return {
    ...(addedTouched.length > 0 ? { added_touched_paths: addedTouched } : {}),
    ...(evictedTouched.length > 0 ? { evicted_touched_paths: evictedTouched } : {}),
    ...(addedPlans.length > 0 ? { added_plan_ids: addedPlans } : {}),
    ...(evictedPlans.length > 0 ? { evicted_plan_ids: evictedPlans } : {}),
    ...(!before.hasScope && entry.scope !== undefined ? { set_scope: true } : {}),
    ...(!before.hasBase && entry.base_commit !== undefined ? { set_base_commit: true } : {}),
  };
}

function additionsOf(snapshot: LineageRollbackSnapshot | undefined): AdmissionAdditions {
  const additions: AdmissionAdditions = {};
  for (const key of ADDITION_KEYS) {
    const value = snapshot?.[key];
    if (value !== undefined) (additions as Record<string, unknown>)[key] = Array.isArray(value) ? [...value] : value;
  }
  return additions;
}

function hasAdditions(additions: AdmissionAdditions): boolean {
  return ADDITION_KEYS.some((key) => additions[key] !== undefined);
}

/**
 * The snapshot without its admission-specific parts (metadata additions, the added job, the reviewers seen at admission), for
 * handing its round-level rollback to an heir.
 */
function withoutAdditions(snapshot: LineageRollbackSnapshot): LineageRollbackSnapshot {
  const rest: Record<string, unknown> = { ...snapshot };
  for (const key of ADDITION_KEYS) delete rest[key];
  for (const key of ASSERTED_KEYS) delete rest[key];
  delete rest.added_job_id;
  delete rest.round_reviewers_at_admission;
  return rest as unknown as LineageRollbackSnapshot;
}

/** The admission-specific parts of a reservation's own snapshot, which stay with it when it inherits a round-level rollback. */
function ownAdmissionParts(snapshot: LineageRollbackSnapshot | undefined): Partial<LineageRollbackSnapshot> {
  const asserted: Record<string, unknown> = {};
  for (const key of ASSERTED_KEYS) {
    const value = snapshot?.[key];
    if (value !== undefined) asserted[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    ...additionsOf(snapshot),
    ...(snapshot?.added_job_id !== undefined ? { added_job_id: snapshot.added_job_id } : {}),
    ...(snapshot?.round_reviewers_at_admission !== undefined ? { round_reviewers_at_admission: [...snapshot.round_reviewers_at_admission] } : {}),
    ...asserted,
  };
}

/** The claim fields of a rollback snapshot (what its admission's input asserted). */
const ASSERTED_KEYS = [
  "asserted_touched_paths", "asserted_plan_ids", "asserted_expected_peers", "asserted_scope", "asserted_base_commit",
] as const satisfies ReadonlyArray<keyof LineageRollbackSnapshot>;

/** What an admission's input asserts, recorded on its reservation so a concurrent release never takes back what it still claims. */
function assertedClaimsOf(context: LineageContextInput, peers: readonly string[]): Partial<LineageRollbackSnapshot> {
  return {
    asserted_touched_paths: normalizePathSet(context.touchedPaths).slice(0, MAX_TRACKED_PATHS),
    asserted_plan_ids: context.planId ? [context.planId] : [],
    asserted_expected_peers: [...peers],
    ...(normalizePathSet(context.scope).length > 0 ? { asserted_scope: true } : {}),
    ...(context.baseCommit?.trim() ? { asserted_base_commit: true } : {}),
  };
}

/** Whether a reservation records its claims (every reservation admitted since M10); older ones may claim anything. */
function tracksClaims(snapshot: LineageRollbackSnapshot | undefined): snapshot is LineageRollbackSnapshot & { asserted_touched_paths: string[] } {
  return snapshot?.asserted_touched_paths !== undefined;
}

type ClaimKind = "touched" | "plan" | "peer";
const CLAIM_FIELDS = {
  touched: { added: "added_touched_paths", evicted: "evicted_touched_paths", asserted: "asserted_touched_paths", max: MAX_TRACKED_PATHS },
  plan: { added: "added_plan_ids", evicted: "evicted_plan_ids", asserted: "asserted_plan_ids", max: MAX_PLAN_IDS_PER_LINEAGE },
  peer: { added: "added_expected_peers", evicted: undefined, asserted: "asserted_expected_peers", max: MAX_PEER_REVIEWERS_PER_ROUND },
} as const;

/**
 * Whether an outstanding reservation claims `value`: its admission added or asserted it (a peer key also claims itself). A
 * reservation without claim tracking (an older store) may claim anything, so nothing it might need is ever taken back.
 */
function reservationClaims(reservation: LineageReservation, kind: ClaimKind, value: string): boolean {
  const rollback = reservation.rollback;
  if (!tracksClaims(rollback)) return true;
  const fields = CLAIM_FIELDS[kind];
  return (rollback[fields.added] ?? []).includes(value) || (rollback[fields.asserted] ?? []).includes(value) ||
    (kind === "peer" && reservation.reviewer_key === value);
}

function addToRollbackList(rollback: LineageRollbackSnapshot, field: "added_touched_paths" | "added_plan_ids" | "added_expected_peers" |
  "evicted_touched_paths" | "evicted_plan_ids", values: readonly string[], max: number): void {
  const list = mergedList(rollback[field], values, max);
  if (list) rollback[field] = list;
}

/**
 * Splits a released admission's additions of one kind: a value another outstanding reservation still claims is handed to that
 * reservation (its own release takes it back once nobody claims it), a value `ownedElsewhere` (a recorded reviewer) stays for
 * good, and every other value is returned to be taken back now. Evicted values follow the first hand-off when nothing is taken back.
 */
function handOffClaims(
  others: readonly LineageReservation[], kind: ClaimKind, added: readonly string[] | undefined, evicted: readonly string[] | undefined,
  ownedElsewhere: (value: string) => boolean = () => false,
): string[] {
  const fields = CLAIM_FIELDS[kind];
  const removed: string[] = [];
  let firstHolder: LineageReservation | undefined;
  for (const value of added ?? []) {
    if (ownedElsewhere(value)) continue;
    const holder = others.find((reservation) => reservationClaims(reservation, kind, value));
    if (!holder) {
      removed.push(value);
      continue;
    }
    firstHolder ??= holder;
    if (holder.rollback) addToRollbackList(holder.rollback, fields.added, [value], fields.max);
  }
  if (removed.length === 0 && firstHolder?.rollback && fields.evicted !== undefined && evicted?.length) {
    addToRollbackList(firstHolder.rollback, fields.evicted, evicted, fields.max);
  }
  return removed;
}

/**
 * A recorded review owns what its admission claimed: those values are no longer only another outstanding admission's additions,
 * so releasing that admission later keeps them. A recorded reservation without claim tracking (an older store) may have relied on
 * anything its round's other admissions added, so all of theirs are kept.
 */
function adoptRecordedClaims(entry: LineageEntry, recorded: LineageReservation): void {
  const claims = recorded.rollback;
  for (const other of entry.active_reservations) {
    const rollback = other.rollback;
    if (!rollback) continue;
    if (!tracksClaims(claims)) {
      if (other.round !== recorded.round) continue;
      for (const key of ADDITION_KEYS) delete rollback[key];
      continue;
    }
    const kinds: ClaimKind[] = other.round === recorded.round ? ["touched", "plan", "peer"] : ["touched", "plan"];
    for (const kind of kinds) {
      const fields = CLAIM_FIELDS[kind];
      const owned = new Set([...(claims[fields.added] ?? []), ...(claims[fields.asserted] ?? []), ...(kind === "peer" ? [recorded.reviewer_key] : [])]);
      const kept = (rollback[fields.added] ?? []).filter((value) => !owned.has(value));
      if (kept.length > 0) rollback[fields.added] = kept;
      else delete rollback[fields.added];
    }
    if (claims.asserted_scope === true || claims.set_scope === true) delete rollback.set_scope;
    if (claims.asserted_base_commit === true || claims.set_base_commit === true) delete rollback.set_base_commit;
  }
}

function mergedList(first: readonly string[] | undefined, second: readonly string[] | undefined, max: number): string[] | undefined {
  const merged = [...new Set([...(first ?? []), ...(second ?? [])])];
  return merged.length > 0 ? merged.slice(0, max) : undefined;
}

/** `additions` folded into `target`'s own: the heir then takes back both when it is released last. */
function mergeAdditions(target: AdmissionAdditions, additions: AdmissionAdditions): AdmissionAdditions {
  const merged: AdmissionAdditions = {};
  const lists = [
    ["added_touched_paths", MAX_TRACKED_PATHS], ["evicted_touched_paths", MAX_TRACKED_PATHS],
    ["added_plan_ids", MAX_PLAN_IDS_PER_LINEAGE], ["evicted_plan_ids", MAX_PLAN_IDS_PER_LINEAGE],
    ["added_expected_peers", MAX_PEER_REVIEWERS_PER_ROUND],
  ] as const;
  for (const [key, max] of lists) {
    const list = mergedList(target[key], additions[key], max);
    if (list) merged[key] = list;
  }
  if (target.set_scope === true || additions.set_scope === true) merged.set_scope = true;
  if (target.set_base_commit === true || additions.set_base_commit === true) merged.set_base_commit = true;
  return merged;
}

/**
 * A link asserts its own context: whatever it names is no longer only an outstanding admission's addition, so releasing that
 * admission later keeps it.
 */
function adoptAdmissionAdditions(entry: LineageEntry, context: LineageContextInput): void {
  const touched = normalizePathSet(context.touchedPaths);
  const asserted = (list: string[] | undefined, values: readonly string[]): string[] | undefined => {
    const kept = difference(list ?? [], values);
    return kept.length > 0 ? kept : undefined;
  };
  for (const reservation of entry.active_reservations) {
    const rollback = reservation.rollback;
    if (!rollback) continue;
    const addedTouched = asserted(rollback.added_touched_paths, touched);
    if (addedTouched) rollback.added_touched_paths = addedTouched;
    else delete rollback.added_touched_paths;
    const addedPlans = asserted(rollback.added_plan_ids, context.planId ? [context.planId] : []);
    if (addedPlans) rollback.added_plan_ids = addedPlans;
    else delete rollback.added_plan_ids;
    if (normalizePathSet(context.scope).length > 0) delete rollback.set_scope;
    if (context.baseCommit?.trim()) delete rollback.set_base_commit;
  }
}

/**
 * Takes back the metadata a released admission added (touched paths, plan IDs, scope, base commit, expected peers), and only what
 * nothing else still claims (M10): a value that existed before the admission is never an addition; a value another outstanding
 * reservation added or asserted passes to it (its own release takes it back later); a value a recorded reviewer claimed was adopted
 * when it recorded (`adoptRecordedClaims`), and an expected peer that recorded stays. Everything else the admission added is taken
 * back now, even while unrelated reviewers recorded or other reservations are outstanding, so a released phantom peer can never hold
 * its round open. Reservations of older stores keep the older all-or-nothing rule.
 */
function settleAdmissionAdditions(entry: LineageEntry, released: LineageReservation): void {
  const additions = additionsOf(released.rollback);
  if (!hasAdditions(additions)) return;
  const round = entry.rounds.find((candidate) => candidate.round === released.round);
  if (!tracksClaims(released.rollback)) {
    settleLegacyAdmissionAdditions(entry, released, additions, round);
    return;
  }
  const others = entry.active_reservations;
  const removedPaths = handOffClaims(others, "touched", additions.added_touched_paths, additions.evicted_touched_paths);
  const removedPlans = handOffClaims(others, "plan", additions.added_plan_ids, additions.evicted_plan_ids);
  const roundPeers = others.filter((other) => other.round === released.round);
  const recordedKeys = new Set(round?.reviewers.map((reviewer) => reviewer.reviewer_key) ?? []);
  const removedPeers = handOffClaims(roundPeers, "peer", additions.added_expected_peers, undefined, (peer) => recordedKeys.has(peer));
  takeBackAdditions(entry, round, {
    ...(removedPaths.length > 0 ? { added_touched_paths: removedPaths, evicted_touched_paths: additions.evicted_touched_paths } : {}),
    ...(removedPlans.length > 0 ? { added_plan_ids: removedPlans, evicted_plan_ids: additions.evicted_plan_ids } : {}),
    ...(removedPeers.length > 0 ? { added_expected_peers: removedPeers } : {}),
    ...(additions.set_scope === true ? handOffFlag(others, "set_scope", "asserted_scope") : {}),
    ...(additions.set_base_commit === true ? handOffFlag(others, "set_base_commit", "asserted_base_commit") : {}),
  }, others);
}

/** A released admission's `set_scope`/`set_base_commit`: handed to a reservation that claims one too, else taken back now. */
function handOffFlag(
  others: readonly LineageReservation[], flag: "set_scope" | "set_base_commit", asserted: "asserted_scope" | "asserted_base_commit",
): AdmissionAdditions {
  const holder = others.find((other) => !tracksClaims(other.rollback) || other.rollback[asserted] === true || other.rollback[flag] === true);
  if (!holder) return { [flag]: true };
  if (holder.rollback) holder.rollback[flag] = true;
  return {};
}

/**
 * Removes exactly `additions` from the entry (and its round's expected peers), putting back what they had evicted (see
 * `takeBackList`); `others` are the reservations still outstanding.
 */
function takeBackAdditions(
  entry: LineageEntry, round: LineageRound | undefined, additions: AdmissionAdditions, others: readonly LineageReservation[],
): void {
  if (additions.added_touched_paths) {
    const touched = takeBackList(entry.touched_paths ?? [], "touched", additions.added_touched_paths, additions.evicted_touched_paths,
      others).sort(compareCodeUnits);
    if (touched.length > 0) entry.touched_paths = touched;
    else delete entry.touched_paths;
  }
  if (additions.added_plan_ids) {
    const plans = takeBackList(entry.plan_ids ?? [], "plan", additions.added_plan_ids, additions.evicted_plan_ids, others);
    if (plans.length > 0) entry.plan_ids = plans;
    else delete entry.plan_ids;
  }
  if (additions.set_scope === true) delete entry.scope;
  if (additions.set_base_commit === true) delete entry.base_commit;
  if (round && additions.added_expected_peers) {
    const peers = difference(round.expected_peers ?? [], additions.added_expected_peers);
    if (peers.length > 0) round.expected_peers = peers;
    else delete round.expected_peers;
  }
}

/**
 * The pre-M10 rule for a reservation without claim tracking: once a review was recorded after the admission its additions stay;
 * while other reservations are outstanding they pass to one of them (the last one out takes them back).
 */
function settleLegacyAdmissionAdditions(
  entry: LineageEntry, released: LineageReservation, additions: AdmissionAdditions, round: LineageRound | undefined,
): void {
  const known = new Set(released.rollback?.round_reviewers_at_admission ?? []);
  if (round?.reviewers.some((reviewer) => !known.has(reviewer.reservation_token))) return;
  const heir = entry.active_reservations.find((other) => other.round === released.round) ?? entry.active_reservations[0];
  if (heir) {
    if (heir.rollback) heir.rollback = { ...heir.rollback, ...mergeAdditions(additionsOf(heir.rollback), additions) };
    return;
  }
  takeBackAdditions(entry, round, additions, entry.active_reservations);
}

/**
 * M10: one bounded list (`touched_paths` or `plan_ids`) without the `removed` values a released admission takes back, and with what
 * that admission evicted put back by ownership, never by a blind union:
 * - a removed value another admission's bounded union already evicted is scrubbed from that admission's evicted list, so its own
 *   later release can never restore a value whose only claimant is gone (a phantom path);
 * - evicted values come back only into the slots the removal actually freed: a restore never evicts anything in turn;
 * - evicted values that found no free slot pass to the admission that evicted the released one's value (its addition now holds that
 *   slot), so they come back when that admission is released in turn.
 */
function takeBackList(
  current: readonly string[], kind: "touched" | "plan", removed: readonly string[], evicted: readonly string[] | undefined,
  others: readonly LineageReservation[],
): string[] {
  const field = CLAIM_FIELDS[kind].evicted;
  const max = CLAIM_FIELDS[kind].max;
  const present = new Set(current);
  let displacer: LineageReservation | undefined;
  for (const value of removed) {
    if (present.has(value)) continue;
    for (const other of others) {
      const rollback = other.rollback;
      const list = rollback?.[field];
      if (!rollback || !list?.includes(value)) continue;
      const rest = list.filter((item) => item !== value);
      if (rest.length > 0) rollback[field] = rest;
      else delete rollback[field];
      displacer ??= other;
    }
  }
  const kept = difference(current, removed);
  const keptSet = new Set(kept);
  const candidates = [...new Set(evicted ?? [])].filter((value) => !keptSet.has(value));
  const room = Math.max(0, max - kept.length);
  const leftover = candidates.slice(room);
  if (leftover.length > 0 && displacer?.rollback) addToRollbackList(displacer.rollback, field, leftover, max);
  return [...kept, ...candidates.slice(0, room)];
}

/**
 * Adds `jobId` to the lineage's recent `job_ids` (capped) and to the durable candidate links (never capped for a lineage that is
 * not closed). Returns true when the job was new to the lineage, so a rollback knows to take it out again.
 */
function addJobId(store: LineageStoreRecord, entry: LineageEntry, jobId: string | undefined, kind: LineageJobKind | undefined, now: string): boolean {
  if (!jobId) return false;
  const known = entry.job_ids.includes(jobId) || linkedLineage(store, jobId)?.lineage_id === entry.lineage_id;
  entry.job_ids = boundedUnion(entry.job_ids, [jobId], MAX_JOB_IDS_PER_LINEAGE);
  linkCandidate(store, entry, jobId, kind, now);
  return !known;
}

/**
 * Adds a producer's vendor to the lineage's durable vendor history; an absent vendor is recorded as `unknown`, and a history at
 * its bound records `unknown` too, so independence is never proven from an incomplete history.
 */
function rememberProducerVendor(entry: LineageEntry, vendor: string | undefined): void {
  const known = clip(vendor?.trim() || UNKNOWN_PRODUCER_VENDOR, MAX_KEY_CHARS);
  const vendors = entry.producer_vendors ?? [];
  if (vendors.includes(known)) return;
  if (vendors.length < MAX_PRODUCER_VENDORS - 1) entry.producer_vendors = [...vendors, known];
  else if (!vendors.includes(UNKNOWN_PRODUCER_VENDOR)) entry.producer_vendors = [...vendors.slice(0, MAX_PRODUCER_VENDORS - 1), UNKNOWN_PRODUCER_VENDOR];
}

/** Undoes `addJobId` for a job nothing else in the lineage references any more. */
function removeJobId(store: LineageStoreRecord, entry: LineageEntry, jobId: string): void {
  entry.job_ids = entry.job_ids.filter((id) => id !== jobId);
  const links = store.candidate_to_lineage;
  if (links && Object.hasOwn(links, jobId) && links[jobId].lineage_id === entry.lineage_id) delete links[jobId];
}

/** Bounded LRU eviction: closed lineages first, then approved ones, oldest first. Active and exhausted lineages are kept. */
function evictionCandidates(store: LineageStoreRecord): LineageEntry[] {
  const evictable = Object.values(store.lineages).filter((entry) => entry.status === "closed" || entry.status === "approved");
  return evictable.sort((a, b) => Number(b.status === "closed") - Number(a.status === "closed") ||
    compareCodeUnits(a.updated_at, b.updated_at) || compareCodeUnits(a.lineage_id, b.lineage_id));
}

function serializeStore(store: LineageStoreRecord): string {
  const candidates = evictionCandidates(store);
  while (Object.keys(store.lineages).length > MAX_LINEAGES_PER_REPO && candidates.length > 0) {
    deleteLineage(store, candidates.shift()!.lineage_id);
  }
  pruneCandidateLinks(store);
  let content = JSON.stringify(store) + "\n";
  while (Buffer.byteLength(content) > MAX_LINEAGE_STORE_BYTES && candidates.length > 0) {
    deleteLineage(store, candidates.shift()!.lineage_id);
    content = JSON.stringify(store) + "\n";
  }
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_LINEAGE_STORE_BYTES) {
    throw new Error(`Lineage store of repository ${store.repo_key} is ${bytes} bytes, over the ${MAX_LINEAGE_STORE_BYTES}-byte limit.`);
  }
  return content;
}

function storedBlocker(blocker: CanonicalBlocker): CanonicalBlocker {
  return {
    ...blocker,
    description: clip(blocker.description),
    ...(blocker.evidence !== undefined ? { evidence: clip(blocker.evidence) } : {}),
    ...(blocker.file !== undefined ? { file: clip(blocker.file, MAX_KEY_CHARS * 4) } : {}),
  };
}

function routeFields(input: { jobId?: string; subtaskId?: string; harness?: string; model?: string; vendor?: string }) {
  return {
    ...(input.jobId ? { job_id: input.jobId } : {}),
    ...(input.subtaskId ? { subtask_id: input.subtaskId } : {}),
    ...(input.harness ? { harness: input.harness } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.vendor ? { vendor: input.vendor } : {}),
  };
}

/**
 * Durable, repo-scoped review lineages under `<plansDir>/lineage/<repoKey>.json`. Every write is a read-modify-write under an
 * in-process queue plus the interprocess lock `<plansDir>/lineage/.locks/<repoKey>.lock`, and replaces the file atomically
 * (temporary file, fsync, rename). Reads refuse symlinks, oversized and malformed stores: a damaged store fails closed rather
 * than silently forgetting an exhausted lineage. The store lives outside the plan records, so it survives `PLAN_TTL_MS` and
 * `PlanLedger.pruneOldPlans`.
 */
export class LineageLedger {
  private readonly plansDir: string;
  private readonly lockWaitMs: number;
  /** F18: whether the `lineage` entry in the plans directory was fsynced by this instance (see `ensureDirectories`). */
  private parentDirSynced = false;

  constructor(plansDir = new JobStore().getPlansDir(), options: LineageLedgerOptions = {}) {
    this.plansDir = resolve(plansDir);
    const wait = options.lockWaitMs;
    this.lockWaitMs = wait !== undefined && Number.isFinite(wait) && wait >= 0 ? wait : DEFAULT_LOCK_WAIT_MS;
  }

  getLineageDir(): string {
    return join(this.plansDir, LINEAGE_DIR_NAME);
  }

  storePath(repoKey: string): string {
    assertRepoKey(repoKey);
    return join(this.getLineageDir(), repoKey + STORE_SUFFIX);
  }

  // --- storage ------------------------------------------------------------------------------------------------------

  /**
   * The repository's store; an empty one only when the plans directory, the lineage directory or the store file does not exist.
   * Anything else in their place (a symlink, a regular file instead of a directory, a non-regular store) throws, as does an
   * oversized, malformed or invariant-violating store: the ledger fails closed rather than forgetting an exhausted lineage.
   */
  async loadStore(repoKey: string): Promise<LineageStoreRecord> {
    const path = this.storePath(repoKey);
    const now = new Date().toISOString();
    if (!(await existingRealDirectory(this.plansDir, "Plan ledger directory"))) return emptyStore(repoKey, now);
    if (!(await existingRealDirectory(this.getLineageDir(), "Lineage ledger directory"))) return emptyStore(repoKey, now);
    let handle;
    try {
      handle = await open(path, SAFE_READ_FLAGS);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return emptyStore(repoKey, now);
      if (hasCode(error, "ELOOP")) throw new Error(`Lineage store ${repoKey} is a symlink; refusing to read it.`);
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error(`Lineage store ${repoKey} is not a regular file.`);
      if (info.size > MAX_LINEAGE_STORE_BYTES) throw new Error(`Lineage store ${repoKey} exceeds ${MAX_LINEAGE_STORE_BYTES} bytes.`);
      if (!constants.O_NOFOLLOW) {
        const current = await lstat(path);
        if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev) {
          throw new Error(`Lineage store ${repoKey} changed while it was opened; refusing to read it.`);
        }
      }
      const bytes = Buffer.allocUnsafe(info.size);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      } catch {
        throw new Error(`Lineage store ${repoKey} is not valid JSON; repair or remove ${path}.`);
      }
      const parsed = storeSchema.safeParse(raw);
      if (!parsed.success || parsed.data.repo_key !== repoKey) {
        const custom = parsed.success ? "it names another repository" : parsed.error.issues.find((issue) => issue.code === "custom")?.message;
        throw new Error(`Lineage store ${repoKey} is malformed${custom ? ` (${custom})` : ""}; repair or remove ${path}.`);
      }
      return parsed.data;
    } finally {
      await handle.close();
    }
  }

  private async ensureDirectories(): Promise<string> {
    if (!(await existingRealDirectory(this.plansDir, "Plan ledger directory"))) {
      await mkdir(this.plansDir, { recursive: true, mode: 0o700 });
      if (!(await isRealDirectory(this.plansDir))) throw new Error("Plan ledger directory must be a real directory.");
    }
    const lineageDir = this.getLineageDir();
    await ensureRealDirectory(lineageDir, "Lineage ledger directory");
    if (!this.parentDirSynced) {
      // F18: the store's own directory fsync makes its rename durable, but not the `lineage` entry in `plans/` when this write
      // created it; one fsync of the parent per instance covers that (a directory another process created is synced too).
      await this.syncStoreDirectory(dirname(lineageDir));
      this.parentDirSynced = true;
    }
    const locksDir = join(lineageDir, LOCKS_DIR_NAME);
    await ensureRealDirectory(locksDir, "Lineage ledger lock directory");
    return locksDir;
  }

  /** Temporary file, fsync, rename over the store, then fsync of the directory, so an acknowledged write survives a crash. */
  private async writeStore(store: LineageStoreRecord): Promise<void> {
    const content = serializeStore(store);
    const path = this.storePath(store.repo_key);
    const existing = await lstat(path).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (existing && !existing.isFile()) throw new Error(`Lineage store ${store.repo_key} is not a regular file; refusing to replace it.`);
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
    await this.syncStoreDirectory(dirname(path));
  }

  /**
   * fsync of the store's directory, so a rename into it survives a crash. A separate method so a fault (a crash between the rename
   * and this fsync) can be injected by a subclass in tests.
   */
  protected async syncStoreDirectory(path: string): Promise<void> {
    await syncDirectory(path);
  }

  private async serialize<T>(repoKey: string, write: () => Promise<T>): Promise<T> {
    // Case-folded so case-insensitive filesystems cannot give one store two independent writers.
    const key = this.storePath(repoKey).toLowerCase();
    const next = (lineageWrites.get(key) ?? Promise.resolve()).then(write);
    const done = next.then(() => undefined, () => undefined);
    lineageWrites.set(key, done);
    try {
      return await next;
    } finally {
      if (lineageWrites.get(key) === done) lineageWrites.delete(key);
    }
  }

  /**
   * Read-modify-write of one repository store under the in-process queue and the interprocess lock. A change that writes nothing
   * but acknowledges state an earlier write made visible (an idempotent repeat) sets `syncDirectory`, so the directory fsync that
   * earlier write may have missed (a crash right after its rename) still runs before the acknowledgement.
   */
  private async mutate<T>(
    repoKey: string,
    change: (store: LineageStoreRecord, now: string) => MutationResult<T> | Promise<MutationResult<T>>,
  ): Promise<T> {
    assertRepoKey(repoKey);
    return this.serialize(repoKey, async () => {
      const locksDir = await this.ensureDirectories();
      const lockPath = join(locksDir, repoKey + LOCK_SUFFIX);
      return withLedgerFileLock(lockPath, this.lockWaitMs, `lineage ledger lock of repository ${repoKey}`, async () => {
        const store = await this.loadStore(repoKey);
        const now = new Date().toISOString();
        const { value, write, syncDirectory: syncOnly } = await change(store, now);
        if (write) {
          store.updated_at = now;
          await this.writeStore(store);
        } else if (syncOnly === true) {
          await this.syncStoreDirectory(this.getLineageDir());
        }
        return value;
      });
    });
  }

  // --- reads --------------------------------------------------------------------------------------------------------

  async getLineage(repoKey: string, lineageId: string): Promise<LineageEntry | undefined> {
    assertLineageId(lineageId);
    const store = await this.loadStore(repoKey);
    return Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
  }

  async listLineages(repoKey: string): Promise<LineageEntry[]> {
    return Object.values((await this.loadStore(repoKey)).lineages).sort(compareLineagePreference);
  }

  /** The persisted (or rebuilt) packet of an exhausted lineage, with the store path as a durable pointer to the full record. */
  exhaustedPacket(entry: LineageEntry): ReviewExhaustedDetails {
    const packet = entry.escalation ?? buildReviewExhaustedDetails(entry, entry.exhausted_reason ?? "budget_exhausted");
    return { ...structuredClone(packet), ledger_path: this.storePath(entry.repo_key) };
  }

  /**
   * The lineage a job was linked to, reserved in, or recorded a review for. The durable candidate link decides first (it is never
   * evicted while its lineage is open); otherwise a lineage that is not closed wins.
   */
  async findLineageByJobId(repoKey: string, jobId: string): Promise<LineageEntry | undefined> {
    const store = await this.loadStore(repoKey);
    const linked = linkedLineage(store, jobId);
    if (linked) return linked;
    return Object.values(store.lineages).sort(compareLineagePreference).find((entry) => entryHoldsJob(entry, jobId));
  }

  /**
   * EVERY lineage that applies to a surface: same base commit, not another deliverable, and any real intersection between the
   * query's paths/globs and the lineage's tracked touched paths and scope (repository scope semantics, see `surfacesIntersect`).
   * No share threshold drops a real overlap, and exhausted lineages sort first, so an active match can never hide an exhausted
   * one: a caller must refuse when ANY applicable lineage is exhausted.
   */
  async findApplicableLineages(repoKey: string, query: ApplicableLineageQuery): Promise<LineageEntry[]> {
    // Raw entries, so an explicit directory (`dir.v1/`) keeps its trailing-slash meaning in `surfacesIntersect`.
    const target = [...(query.touchedPaths ?? []), ...(query.scope ?? [])];
    if (normalizePathSet(target).length === 0) return [];
    const base = query.baseCommit?.trim() || undefined;
    const artifactKey = query.artifactKey?.trim() || undefined;
    const statuses = new Set<LineageStatus>(query.statuses ?? ["active", "exhausted"]);
    return (await this.listLineages(repoKey)).filter((entry) => {
      if (!statuses.has(entry.status)) return false;
      if ((entry.base_commit ?? undefined) !== base) return false;
      if (artifactKey !== undefined && entry.artifact_key !== undefined && entry.artifact_key !== artifactKey) return false;
      return surfacesIntersect(target, [...(entry.touched_paths ?? []), ...(entry.scope ?? [])]);
    }).sort(compareApplicability);
  }

  /**
   * The first applicable active or exhausted lineage (see `findApplicableLineages`): an exhausted one whenever any applies.
   * Kept for single-target callers; prefer `findApplicableLineages` to see every match.
   */
  async findLineageByTouchedOverlap(repoKey: string, touchedPaths: readonly string[], baseCommit?: string): Promise<LineageEntry | undefined> {
    return (await this.findApplicableLineages(repoKey, { touchedPaths, ...(baseCommit !== undefined ? { baseCommit } : {}) }))[0];
  }

  /**
   * Every lineage that linked a worktree containing `path` IN ITS CURRENT CYCLE (an earlier worktree of the same cycle included),
   * exhausted first (M25): a worktree linked in generation 0 never resolves to the lineage once it was closed and reopened as
   * generation 1, whatever that cycle's status. `includeClosed` adds closed lineages, matched by the worktrees of the cycle that
   * closed (for supersede detection); `includeHistoricalGenerations` matches worktrees of every generation.
   */
  async findLineagesByWorktreePath(
    repoKey: string, path: string, options: { includeClosed?: boolean; includeHistoricalGenerations?: boolean } = {},
  ): Promise<LineageEntry[]> {
    const historical = options.includeHistoricalGenerations === true;
    return (await this.listLineages(repoKey)).filter((entry) => (options.includeClosed === true || entry.status !== "closed") &&
      lineageWorktrees(entry).some((worktree) => isInsidePath(worktree, path) && worktreeInCycle(entry, worktree, historical)))
      .sort(compareApplicability);
  }

  /** Every exhausted lineage any of `jobIds` belongs to (the `orch_integrate` gate). */
  async findExhaustedLineagesForJobs(repoKey: string, jobIds: readonly string[]): Promise<LineageEntry[]> {
    const gate = await this.checkIntegrationAllowed(repoKey, jobIds);
    return gate.lineages.filter((entry) => entry.status === "exhausted");
  }

  /**
   * Integration is refused while ANY candidate belongs to an exhausted lineage. A candidate resolves through every source at once:
   * the lineage its own record names, its durable candidate link, and any lineage that lists, reserved or recorded it; so a
   * producer linked hundreds of writes ago is never forgotten. Accepts bare job IDs or `{ jobId, lineageId, generation? }`
   * candidates. Every source is generation-aware: a candidate of a cycle that was closed (applied or superseded) and reopened
   * since belongs to that finished generation, so a later generation's exhaustion never gates it, while a candidate of the
   * current (exhausted) generation always is.
   */
  async checkIntegrationAllowed(
    repoKey: string, candidates: readonly string[] | readonly IntegrationCandidateRef[],
  ): Promise<IntegrationGateResult> {
    const refs: IntegrationCandidateRef[] = candidates.map((candidate) => typeof candidate === "string" ? { jobId: candidate } : candidate);
    const store = await this.loadStore(repoKey);
    const found = new Map<string, LineageEntry>();
    const add = (entry: LineageEntry | undefined) => { if (entry) found.set(entry.lineage_id, entry); };
    const all = Object.values(store.lineages);
    for (const { jobId, lineageId, generation } of refs) {
      if (lineageId !== undefined && SAFE_LINEAGE_ID.test(lineageId) && Object.hasOwn(store.lineages, lineageId)) {
        const named = store.lineages[lineageId];
        const link = candidateLink(store, jobId);
        // The caller's generation decides; without one, the job's own durable link to the same lineage names its generation.
        const candidateGeneration = generation ?? (link?.lineage_id === lineageId ? link.generation : undefined);
        if (candidateGeneration === undefined || candidateGeneration === named.generation) add(named);
      }
      add(linkedLineageOfGeneration(store, jobId));
      for (const entry of all) if (entryHoldsJob(entry, jobId)) add(entry);
    }
    const lineages = [...found.values()].sort(compareApplicability);
    const exhausted = lineages.find((entry) => entry.status === "exhausted");
    if (exhausted) return { allowed: false, exhausted: this.exhaustedPacket(exhausted), lineages };
    // F5: an active lineage whose review vetoed the artifact (and no later round approved it) gates its candidates too.
    const blocked = lineages.find((entry) => entry.status === "active" && isBlockedByActiveReview(entry));
    if (blocked) {
      const details = reviewBlockedDetails(blocked);
      return {
        allowed: false, blocked: details, lineages,
        exhausted: { ...buildReviewExhaustedDetails(blocked, "budget_exhausted"), ledger_path: this.storePath(repoKey) },
      };
    }
    return { allowed: true, lineages };
  }

  // --- writes -------------------------------------------------------------------------------------------------------

  /** Links an author, repair or review job (and what it touched) to a lineage, creating the lineage when needed. */
  async linkJobToLineage(repoKey: string, lineageId: string, info: LinkJobInput): Promise<LineageEntry> {
    assertLineageId(lineageId);
    return this.mutate(repoKey, async (store, now) => {
      // M26: a candidate of a live integration is never bound to a lineage (new or known) behind its claim; nothing is written.
      const claimed = claimedCandidate(store, [info.jobId], info.integrationOwnerToken);
      if (claimed) throw new LineageIntegrationClaimedError(claimed.jobId, claimedCandidateMessage(claimed.jobId));
      let entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      if (!entry) {
        ensureCapacityForNewLineage(store);
        entry = store.lineages[lineageId] = newEntry(repoKey, lineageId, info, 0, now);
      } else {
        tightenBudget(entry, info);
      }
      absorbContext(entry, info);
      // What this link asserts is no longer only an outstanding admission's addition: releasing that admission keeps it.
      adoptAdmissionAdditions(entry, info);
      addJobId(store, entry, info.jobId, info.kind, now);
      if (info.kind === "author" || info.kind === "repair") rememberProducerVendor(entry, info.vendor);
      if (info.artifactDigest) entry.artifact_digest = info.artifactDigest;
      if (info.worktreePath) {
        // Tagged with the lineage's current generation (or the explicitly given earlier one), never a later one.
        const requested = info.worktreeGeneration;
        const generation = requested !== undefined && Number.isInteger(requested) && requested >= 0 && requested < entry.generation
          ? requested : entry.generation;
        await rememberWorktreeDurably(entry, info.worktreePath, generation);
      }
      if (info.kind === "repair") {
        const last = lastCompletedRound(entry);
        if (last) entry.repair_after_round = last.round;
      }
      entry.updated_at = now;
      return { value: structuredClone(entry), write: true };
    });
  }

  /**
   * Atomically admits one reviewer. An exhausted lineage is refused with its persisted packet. A reviewer of the artifact
   * version the latest base round already reviews joins that round (parallel or later peers never spend a round, and S1 never
   * fires between them); the earned confirmation round admits a single reviewer. Reviewing the same version again after a repair
   * was linked, or by a reviewer whose own verdict on it was blocking, is a no-op repair (S1): the lineage is exhausted before a
   * round is spent; a reviewer that approved that version gets `final_verdict` instead. A changed version opens the next round
   * within the base budget, or the confirmation round when it was earned and the version provably changed; anything beyond is
   * `budget_exhausted`. A refused admission leaves the store exactly as it was (budget tightening included); a granted one keeps a
   * rollback snapshot in its reservation (see `releaseReviewRoundReservation`).
   */
  async reserveReviewRound(input: ReserveReviewRoundInput): Promise<ReserveReviewRoundResult> {
    const { repoKey, lineageId } = input;
    assertLineageId(lineageId);
    return this.mutate(repoKey, (store, now) => {
      const existing = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      const before = existing ? structuredClone(existing) : undefined;
      const linksBefore = structuredClone(store.candidate_to_lineage);
      let entry: LineageEntry;
      let snapshot: LineageRollbackSnapshot;
      if (!existing) {
        ensureCapacityForNewLineage(store);
        entry = store.lineages[lineageId] = newEntry(repoKey, lineageId, input, 0, now);
        snapshot = snapshotOf(entry, true);
      } else if (existing.status === "closed") {
        // A closed lineage reopens as a new review cycle of its (already bumped) generation; the closed history is kept in the
        // snapshot so a rolled-back reopen restores it intact.
        snapshot = { ...snapshotOf(existing, false), reopened_closed_entry: structuredClone(existing) };
        entry = store.lineages[lineageId] = newEntry(repoKey, lineageId, input, existing.generation, now);
        // The closed cycle remembered at most the bound of worktrees, so all of them carry over WITH their own generation tags:
        // they stay part of the lineage's history (and its capacity bound) but never resolve to the reopened cycle (M25).
        const carried = lineageWorktrees(existing);
        if (carried.length > 0) {
          entry.worktree_paths = carried.slice(-MAX_WORKTREE_PATHS_PER_LINEAGE);
          entry.worktree_path = existing.worktree_path ?? carried.at(-1)!;
          entry.worktree_generations = lineageWorktrees(entry).map((path) => ({ path, generation: worktreeGeneration(existing, path) }));
        }
      } else {
        entry = existing;
        snapshot = snapshotOf(existing, false);
        tightenBudget(entry, input);
      }
      // A lineage this admission created (or reopened) got its whole context from it; otherwise only what it absorbs now is new.
      const metadataBefore = entry === existing ? contextMetadataOf(entry) : { touched: [], plans: [], hasScope: false, hasBase: false };
      absorbContext(entry, input);
      snapshot = { ...snapshot, ...contextAdditions(metadataBefore, entry) };
      entry.updated_at = now;
      let value = this.admit(store, entry, input, now, snapshot);
      const reservedNew = value.ok && !value.already_reserved;
      // Only an admission that exhausted the lineage itself persists; a refusal that leaves it as it was (a fast-tier caller past
      // its hard cap) persists nothing.
      const exhaustedNow = !value.ok && "exhausted" in value && entry.status === "exhausted" && before?.status !== "exhausted";
      if (!reservedNew && !exhaustedNow) {
        if (!value.ok && "exhausted" in value) {
          const packet = (before?.status === "exhausted" ? before.escalation : undefined) ?? value.exhausted;
          value = { ...value, exhausted: { ...packet, ledger_path: this.storePath(repoKey) } };
        }
        // Refused or re-granted: nothing about this admission is persisted, not even a tightened budget.
        if (before) store.lineages[lineageId] = before;
        else delete store.lineages[lineageId];
        if (linksBefore) store.candidate_to_lineage = linksBefore;
        else delete store.candidate_to_lineage;
        return { value, write: false };
      }
      if (exhaustedNow) {
        const packet = (value as { exhausted: ReviewExhaustedDetails }).exhausted;
        return { value: { ...value, exhausted: { ...packet, ledger_path: this.storePath(repoKey) } } as ReserveReviewRoundResult, write: true };
      }
      return { value, write: true };
    });
  }

  private admit(
    store: LineageStoreRecord, entry: LineageEntry, input: ReserveReviewRoundInput, now: string, snapshot: LineageRollbackSnapshot,
  ): ReserveReviewRoundResult {
    const lineageId = entry.lineage_id;
    if (entry.status === "exhausted") {
      return { ok: false, lineage_id: lineageId, exhausted: entry.escalation ?? exhaust(entry, entry.exhausted_reason ?? "budget_exhausted") };
    }
    const granted = (round: LineageRound, token: string, joined: boolean, alreadyReserved: boolean): ReserveReviewRoundResult => ({
      ok: true, lineage_id: lineageId, round: round.round, is_confirmation: round.is_confirmation, reservation_token: token,
      base_rounds: entry.base_rounds, ceiling: entry.ceiling, prior_open_ids: priorOpenIds(entry, round.round),
      prior_finding_ids: priorFindingIds(entry, round.round), repair_scope: repairScope(entry, round.round, input.touchedPaths), joined, already_reserved: alreadyReserved,
    });
    const refused = (round: number, reason: LineageReservationRefusal, message: string): ReserveReviewRoundResult =>
      ({ ok: false, lineage_id: lineageId, round, refused: reason, message });

    // A duplicate launch or a restart of an admitted job gets its reservation back.
    if (input.jobId) {
      const held = entry.active_reservations.find((reservation) => reservation.job_id === input.jobId);
      const heldRound = held && entry.rounds.find((round) => round.round === held.round);
      if (held && heldRound) return granted(heldRound, held.reservation_token, false, true);
      for (const round of entry.rounds) {
        const recorded = round.reviewers.find((reviewer) => reviewer.job_id === input.jobId);
        if (recorded) return granted(round, recorded.reservation_token, false, true);
      }
    }
    // An integration in flight (check, stage or apply) owns the lineage: a review admitted now could be wiped by its closure.
    const claim = store.integration_claims && Object.hasOwn(store.integration_claims, lineageId) ? store.integration_claims[lineageId] : undefined;
    if (claim && isLineageOwnerAlive(claim.owner)) {
      return refused(entry.rounds.at(-1)?.round ?? 1, "integration_claimed",
        "An orch_integrate call currently holds this lineage; run the review once it finished.");
    }
    // M26: nor may a review bind a candidate an integration holds (the reviewer job itself or a producer it is about to link).
    const claimedJob = claimedCandidate(store, [input.jobId, ...(input.producerJobIds ?? [])], input.integrationOwnerToken);
    if (claimedJob) return refused(entry.rounds.at(-1)?.round ?? 1, "integration_claimed", claimedCandidateMessage(claimedJob.jobId));

    const token = randomUUID();
    const reviewerKey = clip(input.reviewerKey ?? input.subtaskId ?? input.jobId ?? `anonymous:${token}`, MAX_KEY_CHARS);
    const digest = input.artifactDigest?.trim() || undefined;
    const reserve = (round: LineageRound, rollback: LineageRollbackSnapshot): void => {
      const added = addJobId(store, entry, input.jobId, "review", now);
      // M16: the earned confirmation round admits a single reviewer, so it never waits for peers it would refuse to admit.
      const assertedPeers = round.is_confirmation ? [] : boundedPeers(undefined, input.expectedPeers) ?? [];
      const previousPeers = round.expected_peers ?? [];
      const peers = boundedPeers(round.expected_peers, assertedPeers);
      if (peers) round.expected_peers = peers;
      const addedPeers = difference(peers ?? [], previousPeers);
      markDeltaPacket(round, input.deltaPacketInjected);
      entry.active_reservations.push({
        reservation_token: token, round: round.round, reviewer_key: reviewerKey, ...routeFields(input), reserved_at: now,
        // F6: kept on the reservation only; a released reservation takes it away with it.
        ...(isGitObjectHash(input.reviewTree) ? { review_tree: input.reviewTree.toLowerCase() } : {}),
        owner: input.owner ?? currentLineageOwner(now),
        rollback: {
          ...rollback, ...(added && input.jobId ? { added_job_id: input.jobId } : {}),
          ...(addedPeers.length > 0 ? { added_expected_peers: addedPeers } : {}),
          round_reviewers_at_admission: round.reviewers.map((reviewer) => reviewer.reservation_token),
          ...assertedClaimsOf(input, assertedPeers),
        },
      });
    };

    const last = entry.rounds.at(-1);
    const sameVersion = last !== undefined &&
      (digest !== undefined ? last.artifact_digest === digest : last.artifact_digest === undefined && last.status === "open");
    // M12: the CALLER's tier is a hard cap of its own: a fast-tier review never joins or opens a round past 2, whatever budget a
    // standard lineage it lands on still has. The refusal persists nothing, so the lineage's budget and history stay as they were.
    const targetRound = last && sameVersion ? last.round : entry.rounds.length + 1;
    if (input.tier === "fast" && targetRound > FAST_TIER_MAX_ROUNDS) {
      return { ok: false, lineage_id: lineageId, exhausted: fastTierCapPacket(entry, snapshot) };
    }
    if (last && sameVersion) {
      const priorRecord = last.reviewers.find((reviewer) => reviewer.reviewer_key === reviewerKey);
      const priorValid = priorRecord?.contract === "valid";
      const priorApproved = priorValid && priorRecord!.decision === "approve" && priorRecord!.open_blockers.length === 0;
      // F11: an approval the ledger downgraded for unattested prior blockers is still that reviewer's approval of THIS version.
      const priorVetoed = priorValid && (priorRecord!.vetoed_unattested_ids?.length ?? 0) > 0;
      const repairLinked = entry.repair_after_round !== undefined && entry.repair_after_round >= last.round;
      // M15: a peer that already approved THIS version (vetoed or not) is a replay (`final_verdict`), checked before S1, whatever
      // another peer of the round decided and whether or not a repair was linked since: its replay is never a new review attempt,
      // so it never exhausts the lineage nor spends its budget.
      if (priorApproved || priorVetoed) {
        return refused(last.round, "final_verdict", priorVetoed
          ? "This reviewer's approval on this artifact version was vetoed for unattested blockers; repair or address the open " +
            "blockers before opening a new round."
          : "This reviewer already approved this artifact version.");
      }
      // S1 only for a genuine new review attempt on a version a linked repair left unchanged, or a reviewer repeating its own
      // blocking verdict on it.
      if (last.status === "completed" && !last.all_approved && digest !== undefined && (repairLinked || priorValid)) {
        return { ok: false, lineage_id: lineageId, exhausted: exhaust(entry, "no_op_repair") };
      }
      if (last.is_confirmation) {
        return refused(last.round, "confirmation_single_reviewer", "The earned confirmation round admits a single reviewer.");
      }
      if (priorValid) {
        return refused(last.round, "final_verdict", "This reviewer already returned a valid verdict on this artifact version.");
      }
      if (entry.active_reservations.some((reservation) => reservation.round === last.round && reservation.reviewer_key === reviewerKey)) {
        return refused(last.round, "duplicate_reviewer", "This reviewer already holds a reservation in this round.");
      }
      const peers = last.reviewers.filter((reviewer) => reviewer.reviewer_key !== reviewerKey).length +
        entry.active_reservations.filter((reservation) => reservation.round === last.round).length;
      if (peers >= MAX_PEER_REVIEWERS_PER_ROUND) {
        return refused(last.round, "round_full", `A round admits at most ${MAX_PEER_REVIEWERS_PER_ROUND} reviewers.`);
      }
      let rollback = snapshot;
      if (last.status === "completed") {
        // A later peer reopens the round; it is merged and judged again once every reservation is settled.
        rollback = {
          ...snapshot, reopened_round: true, previous_round_reviewer_tokens: last.reviewers.map((reviewer) => reviewer.reservation_token),
          ...(last.completed_at !== undefined ? { previous_round_completed_at: last.completed_at } : {}),
        };
        last.status = "open";
        delete last.completed_at;
        entry.status = "active";
        if (last.round >= entry.base_rounds) {
          entry.earned_round_status = "not_evaluated";
          entry.ineligible_because = [];
        }
      }
      reserve(last, rollback);
      return granted(last, token, true, false);
    }

    if (last && last.status === "open") {
      return refused(last.round, "prior_round_open", `Round ${last.round} is still under review; record or release it first.`);
    }
    const round = entry.rounds.length + 1;
    let isConfirmation = false;
    if (round > entry.base_rounds) {
      const earned = round === entry.base_rounds + 1 && round <= entry.ceiling && round <= MAX_REVIEW_CEILING &&
        entry.status === "active" && entry.earned_round_status === "eligible" && !entry.earned_round_used;
      if (!earned) return { ok: false, lineage_id: lineageId, exhausted: exhaust(entry, "budget_exhausted") };
      // The confirmation round reviews a version provably different from round K's: both fingerprints known, same scheme.
      const relation = compareArtifactDigests(last?.artifact_digest, digest);
      if (relation !== "changed") {
        if (relation === "unchanged") return { ok: false, lineage_id: lineageId, exhausted: exhaust(entry, "no_op_repair") };
        entry.earned_round_status = "ineligible";
        entry.ineligible_because = [relation === "missing" ? "missing_artifact_digest" : "incomparable_artifact_digest"];
        return { ok: false, lineage_id: lineageId, exhausted: exhaust(entry, "budget_exhausted") };
      }
      isConfirmation = true;
      entry.earned_round_used = true;
      entry.earned_round_status = "used";
    }
    const opened: LineageRound = {
      round, is_confirmation: isConfirmation, ...(digest !== undefined ? { artifact_digest: digest } : {}), status: "open",
      reviewers: [], open_blockers: [], closed_ids: [], closed_from_prior: [], new_in_round: [],
      has_block_decision: false, has_invalid_verdict: false, all_approved: false, opened_at: now,
    };
    entry.rounds.push(opened);
    entry.status = "active";
    if (digest !== undefined) entry.artifact_digest = digest;
    reserve(opened, { ...snapshot, created_round: true });
    return granted(opened, token, false, false);
  }

  /**
   * Gives back a reservation that was never used (deduplicated, rejected by the queue, cancelled, failed before execution) and
   * rolls back exactly what its admission changed (see `releaseReservationInStore`). Returns whether a reservation was released.
   */
  async releaseReviewRoundReservation(repoKey: string, lineageId: string, reservationToken: string): Promise<boolean> {
    assertLineageId(lineageId);
    return this.mutate(repoKey, (store, now) => {
      const released = releaseReservationInStore(store, lineageId, reservationToken, now);
      return { value: released, write: released };
    });
  }

  /**
   * Releases every outstanding reservation whose owner is proven gone (`isOwnerAlive` false), with the same rollback as an explicit
   * release. Reservations without owner metadata (older stores) are left alone.
   */
  async reapDeadReservations(repoKey: string, isOwnerAlive: (owner: LineageOwner) => boolean = isLineageOwnerAlive): Promise<ReapedReservation[]> {
    return this.mutate(repoKey, (store, now) => {
      const reaped: ReapedReservation[] = [];
      for (const entry of Object.values(store.lineages)) {
        for (const reservation of [...entry.active_reservations]) {
          if (!reservation.owner || isOwnerAlive(reservation.owner)) continue;
          if (releaseReservationInStore(store, entry.lineage_id, reservation.reservation_token, now)) {
            reaped.push({ lineage_id: entry.lineage_id, reservation_token: reservation.reservation_token, owner: reservation.owner });
          }
        }
      }
      return { value: reaped, write: reaped.length > 0 };
    });
  }

  /**
   * Closes the wave of an open round: the expected peers that never recorded are dropped and, once no reservation is outstanding,
   * the round is merged and judged with the reviewers that did record. Returns the lineage, or undefined when it does not exist.
   */
  async finalizeRound(
    repoKey: string, lineageId: string, roundNumber?: number, options: { peers?: readonly string[] } = {},
  ): Promise<LineageEntry | undefined> {
    assertLineageId(lineageId);
    return this.mutate(repoKey, (store, now) => {
      const entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      if (!entry) return { value: undefined, write: false };
      const round = roundNumber === undefined ? entry.rounds.at(-1) : entry.rounds.find((candidate) => candidate.round === roundNumber);
      if (!round || round.status !== "open" || round.expected_peers === undefined) return { value: structuredClone(entry), write: false };
      if (options.peers !== undefined) {
        // Only the named peers that never recorded are dropped; every other expected peer is still waited for.
        const recorded = new Set(round.reviewers.map((reviewer) => reviewer.reviewer_key));
        const dropped = new Set(options.peers.filter((peer) => !recorded.has(peer)));
        const kept = round.expected_peers.filter((peer) => !dropped.has(peer));
        if (kept.length === round.expected_peers.length) return { value: structuredClone(entry), write: false };
        if (kept.length > 0) round.expected_peers = kept;
        else delete round.expected_peers;
      } else {
        delete round.expected_peers;
      }
      settleRound(entry, round, now);
      entry.updated_at = now;
      return { value: structuredClone(entry), write: true };
    });
  }

  /**
   * Records one reviewer's outcome in its reserved round. Once no reservation of the round is outstanding, the round's verdicts
   * are merged and the convergence rules applied. A contract-invalid outcome may later be superseded by the same reviewer's
   * re-run; a repeated call with an already recorded token changes nothing.
   */
  async recordReviewOutcome(input: RecordReviewOutcomeInput): Promise<RecordReviewOutcomeResult> {
    const { repoKey, lineageId } = input;
    assertLineageId(lineageId);
    return this.mutate<RecordReviewOutcomeResult>(repoKey, (store, now) => {
      const entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      if (!entry) return { value: { recorded: false }, write: false };
      const exhaustedDetails = (): ReviewExhaustedDetails | undefined => (entry.status === "exhausted" ? this.exhaustedPacket(entry) : undefined);
      const index = entry.active_reservations.findIndex((reservation) => reservation.reservation_token === input.reservationToken);
      if (index < 0) {
        const recordedRound = entry.rounds.find((round) => round.reviewers.some((reviewer) => reviewer.reservation_token === input.reservationToken));
        const recordedVeto = recordedRound?.reviewers.find((reviewer) => reviewer.reservation_token === input.reservationToken)?.vetoed_unattested_ids;
        const details = exhaustedDetails();
        return {
          value: {
            entry: structuredClone(entry), recorded: false, ...(recordedRound ? { round: recordedRound.round } : {}), ...(details ? { exhausted: details } : {}),
            ...(recordedVeto?.length ? { vetoed_unattested_ids: [...recordedVeto] } : {}),
          },
          write: false,
          // An idempotent retry after an earlier call renamed the outcome into place but failed its directory fsync: the outcome
          // is acknowledged only once that fsync ran.
          syncDirectory: recordedRound !== undefined,
        };
      }
      const [reservation] = entry.active_reservations.splice(index, 1);
      // What this review's admission claimed is now part of the reviewed lineage: a concurrent release never takes it back.
      adoptRecordedClaims(entry, reservation);
      const round = entry.rounds.find((candidate) => candidate.round === reservation.round);
      if (!round) {
        entry.updated_at = now;
        return { value: { entry: structuredClone(entry), recorded: false }, write: true };
      }
      const verdict = input.contract === "valid" ? input.verdict : undefined;
      const contract: ContractStatus = input.contract === "valid" && !verdict ? "missing" : input.contract;
      const blockers = verdict ? extractCanonicalBlockers(verdict, { hasAccessDenials: input.hasAccessDenials === true }).map(storedBlocker) : [];
      const closedIds = verdict ? [...new Set((verdict.closed ?? []).map(collapseWhitespace).filter((id) => id.length > 0))] : [];
      const evidence = input.approvalEvidence ?? (verdict ? verdictApprovalEvidence(verdict) : undefined);
      const record: LineageReviewerRecord = {
        reservation_token: reservation.reservation_token,
        reviewer_key: reservation.reviewer_key,
        ...routeFields({
          jobId: input.jobId ?? reservation.job_id, subtaskId: input.subtaskId ?? reservation.subtask_id,
          harness: input.harness ?? reservation.harness, model: input.model ?? reservation.model, vendor: input.vendor ?? reservation.vendor,
        }),
        ...(verdict ? { decision: verdict.decision } : {}),
        contract,
        ...(evidence !== undefined ? { approval_evidence: evidence } : {}),
        open_blockers: blockers,
        closed_ids: closedIds,
        ...(isGitObjectHash(input.reviewTree) ? { review_tree: input.reviewTree.toLowerCase() } : {}),
        ...(input.deltaPacketInjected === true ? { delta_packet_injected: true } : {}),
        recorded_at: now,
      };
      markDeltaPacket(round, input.deltaPacketInjected);
      // A contract re-run of the same reviewer replaces its invalid outcome; a valid outcome is final (see `admit`).
      round.reviewers = round.reviewers.filter((reviewer) => reviewer.reviewer_key !== record.reviewer_key || reviewer.contract === "valid");
      round.reviewers.push(record);
      const vetoed = vetoUnattestedRecord(entry, round, record);
      refreshRoundReviewTree(round, input.reviewTreeUnavailable === true ? undefined : reservation.review_tree);
      addJobId(store, entry, record.job_id, "review", now);
      settleRound(entry, round, now);
      entry.updated_at = now;
      const details = exhaustedDetails();
      return {
        value: {
          entry: structuredClone(entry), recorded: true, round: round.round, ...(details ? { exhausted: details } : {}),
          ...(vetoed.length > 0 ? { vetoed_unattested_ids: vetoed } : {}),
        },
        write: true,
      };
    });
  }

  /**
   * F10: takes back an outcome `recordReviewOutcome` stored (the caller could not finalize the review, e.g. an `EIO` while
   * persisting the job), so the same reviewer can be admitted again instead of being refused with `final_verdict`. Only an outcome
   * of the lineage's latest round in a cycle that is not closed can be taken back:
   * - the reviewer's record leaves the round; a round left without reviewers and reservations is removed, otherwise it reopens
   *   and is merged again (it settles once the reviewer records again);
   * - an approval or exhaustion that round decided is undone: the lineage is active again (approved instead when the round was
   *   removed and the round before approved), its escalation packet dropped, and the earned-round bookkeeping that round evaluated
   *   (or spent, for the confirmation round) restored.
   * Returns true when an outcome was taken back; false (nothing written) when the token is unknown, so a repeat is a no-op.
   */
  async unrecordReviewOutcome(repoKey: string, lineageId: string, reservationToken: string): Promise<boolean> {
    assertLineageId(lineageId);
    return this.mutate(repoKey, (store, now) => {
      const entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      if (!entry || entry.status === "closed") return { value: false, write: false };
      const round = entry.rounds.at(-1);
      const index = round?.reviewers.findIndex((reviewer) => reviewer.reservation_token === reservationToken) ?? -1;
      if (!round || index < 0) return { value: false, write: false };
      round.reviewers.splice(index, 1);
      const decided = entry.status === "approved" || entry.status === "exhausted";
      const evaluatedEarnedRound = round.status === "completed" && !round.is_confirmation && round.round >= entry.base_rounds;
      const reserved = entry.active_reservations.some((reservation) => reservation.round === round.round);
      if (round.reviewers.length === 0 && !reserved) {
        entry.rounds.pop();
        if (round.is_confirmation) {
          entry.earned_round_used = false;
          entry.earned_round_status = "eligible";
          entry.ineligible_because = [];
        }
        // The lineage's verdict is again the one of the round before (which is always completed).
        const previous = entry.rounds.at(-1);
        entry.status = previous?.status === "completed" && previous.all_approved && previous.open_blockers.length === 0 ? "approved" : "active";
      } else {
        round.status = "open";
        delete round.completed_at;
        mergeRoundInPlace(entry, round);
        if (decided) entry.status = "active";
      }
      if (evaluatedEarnedRound) {
        entry.earned_round_status = "not_evaluated";
        entry.ineligible_because = [];
      }
      if (entry.status !== "exhausted") {
        delete entry.exhausted_reason;
        delete entry.escalation;
      }
      entry.updated_at = now;
      return { value: true, write: true };
    });
  }

  /**
   * Closes a lineage once its artifact was applied (or superseded). `orch_integrate discard` never calls this. An exhausted
   * lineage stays exhausted (it is returned unchanged) unless `force` records an explicit user decision; otherwise closing it
   * would let the next reservation start a fresh budget.
   *
   * F8: the lineage's integration claim is dropped only when it belongs to `ownerToken` (the closing integration itself) or its
   * owner is proven gone; a live `orch_integrate` owner's claim survives, so no other integration can take the lineage over until
   * that owner releases it.
   */
  async markLineageClosed(
    repoKey: string, lineageId: string, reason: LineageClosedReason,
    options: { force?: boolean; generation?: number; ownerToken?: string } = {},
  ): Promise<LineageEntry | undefined> {
    assertLineageId(lineageId);
    return this.mutate(repoKey, (store, now) => {
      const entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      if (!entry) return { value: undefined, write: false };
      // Generation-aware (a replayed post-apply closure): a cycle already closed, and perhaps reopened since, is left alone. Such an
      // idempotent repeat acknowledges a closure an earlier call renamed into place, so the directory fsync that call may have
      // missed (a crash or failure right after its rename) runs before this one reports success (M27).
      if (options.generation !== undefined && entry.generation !== options.generation) {
        return { value: structuredClone(entry), write: false, syncDirectory: true };
      }
      if (entry.status === "exhausted" && options.force !== true) return { value: structuredClone(entry), write: false };
      if (entry.status === "closed") return { value: structuredClone(entry), write: false, syncDirectory: true };
      entry.status = "closed";
      entry.closed_reason = reason;
      // Outstanding reservations end with the cycle; their open round is closed with it, so no dangling reservation remains.
      entry.active_reservations = [];
      for (const round of entry.rounds) {
        if (round.status === "open") {
          round.status = "completed";
          round.completed_at = now;
        }
      }
      // Candidate links of this cycle keep the old generation, so they are told apart from the reopened cycle's.
      entry.generation += 1;
      entry.updated_at = now;
      const claims = store.integration_claims;
      const claim = claims && Object.hasOwn(claims, lineageId) ? claims[lineageId] : undefined;
      if (claims && claim && (!isLineageOwnerAlive(claim.owner) || (options.ownerToken !== undefined && claim.owner.token === options.ownerToken))) {
        delete claims[lineageId];
        if (Object.keys(claims).length === 0) delete store.integration_claims;
      }
      return { value: structuredClone(entry), write: true };
    });
  }

  /**
   * Claims `lineageIds` for one integration, all or nothing, under the repository lock: a lineage another live owner claimed is
   * refused with that owner; a claim whose owner is proven gone (`isOwnerAlive` false) is taken over. Re-claiming with the same
   * owner token is idempotent.
   */
  async acquireIntegrationClaim(
    repoKey: string, lineageIds: readonly string[], options: IntegrationClaimOptions = {},
  ): Promise<IntegrationClaimResult> {
    const ids = [...new Set(lineageIds)];
    for (const id of ids) assertLineageId(id);
    const candidates = [...new Set(options.candidateJobIds ?? [])];
    for (const jobId of candidates) {
      if (typeof jobId !== "string" || !SAFE_JOB_KEY.test(jobId)) throw new Error("Invalid integration candidate job ID.");
    }
    const isAlive = options.isOwnerAlive ?? isLineageOwnerAlive;
    return this.mutate<IntegrationClaimResult>(repoKey, (store, now) => {
      const owner = options.owner ?? currentLineageOwner(now);
      const claims = store.integration_claims ?? {};
      for (const id of ids) {
        const held = Object.hasOwn(claims, id) ? claims[id] : undefined;
        if (held && held.owner.token !== owner.token && isAlive(held.owner)) return { value: { ok: false, lineage_id: id, held_by: held.owner }, write: false };
      }
      for (const id of ids) {
        const entry = Object.hasOwn(store.lineages, id) ? store.lineages[id] : undefined;
        const expected = options.generations && Object.hasOwn(options.generations, id) ? options.generations[id] : undefined;
        if (expected !== undefined && entry !== undefined && entry.generation !== expected) {
          return {
            value: { ok: false, lineage_id: id, refused: "generation_changed", message: `Review lineage ${id} moved from generation ${expected} to ${entry.generation} since it was gated.` },
            write: false,
          };
        }
        if (options.refuseActiveReviews === true && entry !== undefined && entry.active_reservations.length > 0) {
          return {
            value: { ok: false, lineage_id: id, refused: "review_in_flight", message: `Review lineage ${id} has ${entry.active_reservations.length} review(s) in flight.` },
            write: false,
          };
        }
      }
      const fresh = ids.filter((id) => !Object.hasOwn(claims, id) || claims[id].owner.token !== owner.token).length;
      if (Object.keys(claims).length + fresh > MAX_INTEGRATION_CLAIMS) {
        throw new Error(`Repository ${repoKey} already holds ${Object.keys(claims).length} integration claims (limit ${MAX_INTEGRATION_CLAIMS}).`);
      }
      const candidateClaims = candidates.length > 0 ? this.claimCandidates(store, owner, candidates, now, isAlive) : undefined;
      for (const id of ids) claims[id] = { owner, claimed_at: now };
      if (ids.length > 0) store.integration_claims = claims;
      return {
        value: { ok: true, owner, lineage_ids: ids, ...(candidateClaims ? { candidate_job_ids: candidateClaims.held } : {}) },
        write: ids.length > 0 || candidateClaims?.changed === true,
      };
    });
  }

  /**
   * M26: adds `candidates` to the durable candidate claim of `owner` (claims of owners proven gone are dropped first). Throws, before
   * anything is changed, when the claim would hold more than `MAX_CANDIDATE_JOB_IDS_PER_CLAIM` candidates or the store more than
   * `MAX_INTEGRATION_CLAIMS` candidate claims: an integration is refused rather than left partly unprotected.
   */
  private claimCandidates(
    store: LineageStoreRecord, owner: LineageOwner, candidates: readonly string[], now: string,
    isAlive: (owner: LineageOwner) => boolean,
  ): { held: string[]; changed: boolean } {
    const claims = store.integration_candidate_claims ?? {};
    const existing = Object.hasOwn(claims, owner.token) ? claims[owner.token] : undefined;
    const held = [...new Set([...(existing?.candidate_job_ids ?? []), ...candidates])];
    if (held.length > MAX_CANDIDATE_JOB_IDS_PER_CLAIM) {
      throw new Error(`An integration claim holds at most ${MAX_CANDIDATE_JOB_IDS_PER_CLAIM} candidate jobs; ${held.length} were requested.`);
    }
    const dead = Object.entries(claims).filter(([token, claim]) => token !== owner.token && !isAlive(claim.owner)).map(([token]) => token);
    const count = Object.keys(claims).length - dead.length + (existing ? 0 : 1);
    if (count > MAX_INTEGRATION_CLAIMS) {
      throw new Error(`Repository ${store.repo_key} already holds ${count - 1} integration candidate claims (limit ${MAX_INTEGRATION_CLAIMS}).`);
    }
    for (const token of dead) delete claims[token];
    const changed = dead.length > 0 || existing === undefined || held.length !== existing.candidate_job_ids?.length;
    if (changed) claims[owner.token] = { owner, claimed_at: existing?.claimed_at ?? now, candidate_job_ids: held };
    store.integration_candidate_claims = claims;
    return { held, changed };
  }

  /**
   * Takes back a producer link an admission added (M10): the job leaves the lineage's `job_ids` and durable links unless a
   * reservation or a recorded review still references it. Returns whether anything was removed.
   */
  async unlinkProducer(repoKey: string, lineageId: string, jobId: string): Promise<boolean> {
    assertLineageId(lineageId);
    return this.mutate(repoKey, (store, now) => {
      const entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
      if (!entry || jobStillReferenced(entry, jobId, "")) return { value: false, write: false };
      const linked = candidateLink(store, jobId)?.lineage_id === lineageId;
      if (!entry.job_ids.includes(jobId) && !linked) return { value: false, write: false };
      removeJobId(store, entry, jobId);
      entry.updated_at = now;
      return { value: true, write: true };
    });
  }

  /**
   * Releases every claim held under `ownerToken` (its lineage claims and its candidate claim); returns how many lineage claims were
   * released, plus one when a candidate claim was.
   */
  async releaseIntegrationClaim(repoKey: string, ownerToken: string): Promise<number> {
    return this.mutate(repoKey, (store) => {
      let released = 0;
      const claims = store.integration_claims;
      if (claims) {
        for (const [id, claim] of Object.entries(claims)) {
          if (claim.owner.token !== ownerToken) continue;
          delete claims[id];
          released++;
        }
        if (Object.keys(claims).length === 0) delete store.integration_claims;
      }
      const candidateClaims = store.integration_candidate_claims;
      if (candidateClaims && Object.hasOwn(candidateClaims, ownerToken)) {
        delete candidateClaims[ownerToken];
        released++;
        if (Object.keys(candidateClaims).length === 0) delete store.integration_candidate_claims;
      }
      return { value: released, write: released > 0 };
    });
  }
}

/**
 * Removes one reservation and rolls back exactly what its admission changed, leaving concurrent peers' reservations and outcomes
 * untouched. Once its round has neither recorded reviewers nor other reservations:
 * - a round this admission opened (directly, or inherited from a released round creator) is removed and the lineage's status,
 *   budget, earned-round bookkeeping, `ineligible_because` and fingerprint are restored from the snapshot; a lineage the admission
 *   created is deleted when nothing else references it;
 * - a reopened round nobody new recorded in is restored as completed with the lineage's previous verdict.
 * A round with new outcomes is merged and judged again (`settleRound`). While other reservations remain in the round, a released
 * round-creating or reopening snapshot is handed to one of them, so the last one out can still roll the round back. An exhausted
 * lineage is never un-exhausted. Returns false when the reservation is unknown.
 */
function releaseReservationInStore(store: LineageStoreRecord, lineageId: string, reservationToken: string, now: string): boolean {
  const entry = Object.hasOwn(store.lineages, lineageId) ? store.lineages[lineageId] : undefined;
  const index = entry?.active_reservations.findIndex((reservation) => reservation.reservation_token === reservationToken) ?? -1;
  if (!entry || index < 0) return false;
  const [reservation] = entry.active_reservations.splice(index, 1);
  const snapshot = reservation.rollback;
  if (snapshot?.added_job_id !== undefined && !jobStillReferenced(entry, snapshot.added_job_id, reservationToken)) {
    removeJobId(store, entry, snapshot.added_job_id);
  }
  settleAdmissionAdditions(entry, reservation);
  entry.updated_at = now;
  const round = entry.rounds.find((candidate) => candidate.round === reservation.round);
  if (!round || round.status !== "open" || entry.status === "exhausted") return true;
  const remaining = entry.active_reservations.filter((other) => other.round === reservation.round);
  if (remaining.length > 0) {
    if (snapshot && (snapshot.created_round || snapshot.reopened_round)) {
      // The heir inherits the round-level rollback; its own job and metadata additions (merged above) stay its own.
      const heir = remaining[0];
      heir.rollback = { ...withoutAdditions(snapshot), ...ownAdmissionParts(heir.rollback) };
    }
    return true;
  }
  if (round.reviewers.length === 0 && entry.rounds.at(-1) === round) {
    entry.rounds.pop();
    const closedBefore = snapshot?.created_round && entry.rounds.length === 0 && entry.active_reservations.length === 0
      ? entrySchema.safeParse(snapshot.reopened_closed_entry) : undefined;
    if (closedBefore?.success && closedBefore.data.lineage_id === lineageId && closedBefore.data.status === "closed") {
      // The reopen of a closed lineage is undone: its closed history (rounds, jobs, close reason) comes back as it was, plus
      // any worktree the reopened cycle linked meanwhile.
      const restored = closedBefore.data as LineageEntry;
      const worktrees = [...new Set([...lineageWorktrees(restored), ...lineageWorktrees(entry)])];
      if (worktrees.length > 0) {
        // The reopened cycle started from the closed one's worktrees and stayed within the bound, so its own list covers both
        // whenever the union would not fit.
        restored.worktree_paths = worktrees.length <= MAX_WORKTREE_PATHS_PER_LINEAGE ? worktrees
          : lineageWorktrees(entry).slice(-MAX_WORKTREE_PATHS_PER_LINEAGE);
        restored.worktree_path = entry.worktree_path ?? restored.worktree_paths.at(-1)!;
        // Every worktree keeps the generation it was linked in (the later tag when both cycles know it).
        restored.worktree_generations = lineageWorktrees(restored).map((path) => ({
          path, generation: Math.max(worktreeGeneration(restored, path), worktreeGeneration(entry, path)),
        }));
      }
      restored.updated_at = now;
      store.lineages[lineageId] = restored;
      return true;
    }
    if (snapshot?.created_round) {
      restoreFromSnapshot(entry, snapshot);
      if (snapshot.created_lineage && entry.rounds.length === 0 && entry.active_reservations.length === 0 && entry.job_ids.length === 0 &&
        !Object.values(store.candidate_to_lineage ?? {}).some((link) => link.lineage_id === lineageId)) {
        deleteLineage(store, lineageId);
      }
    } else {
      // A reservation without a round-creating snapshot (an older store): undo only what the round itself implies.
      if (round.is_confirmation) {
        entry.earned_round_used = false;
        entry.earned_round_status = "eligible";
      }
      const previous = entry.rounds.at(-1);
      if (previous?.artifact_digest !== undefined) entry.artifact_digest = previous.artifact_digest;
    }
    return true;
  }
  const tokensBefore = snapshot?.previous_round_reviewer_tokens;
  const unchangedSinceReopen = tokensBefore !== undefined && tokensBefore.length === round.reviewers.length &&
    round.reviewers.every((reviewer) => tokensBefore.includes(reviewer.reservation_token));
  if (snapshot?.reopened_round && unchangedSinceReopen) {
    // Nobody recorded since the reopen: the round's previous verdict stands as it was.
    restoreFromSnapshot(entry, snapshot);
    round.status = "completed";
    round.completed_at = snapshot.previous_round_completed_at ?? now;
    return true;
  }
  settleRound(entry, round, now);
  return true;
}
