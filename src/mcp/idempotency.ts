import { createHash } from "node:crypto";
import type { SubtaskRequirements } from "../types.js";

/** Upper bound on remembered `client_request_id` values per MCP session; the oldest is dropped first. */
export const MAX_IDEMPOTENT_RUNS = 1_000;

/** Delivery options and the ID itself do not change what a call asks for, so a retry may differ in them. */
const FINGERPRINT_EXCLUDED_KEYS: ReadonlySet<string> = new Set(["client_request_id", "async", "wait_ms"]);

export interface IdempotentRequiresContext {
  requires?: SubtaskRequirements;
  cwd?: string;
  keepPathsInsideCwd?: boolean;
}

export interface IdempotentRun {
  jobId: string;
  fingerprint: string;
  /** Equivalent fingerprints (e.g. pre-hydration bare continuation) that also match this exact call if the parent/plan is later evicted. */
  alternateFingerprints?: readonly string[];
  /** Normalization context of the saved subtask's `requires`, so non-canonical retries still match after parent/plan eviction. */
  requiresContext?: IdempotentRequiresContext;
  /** Compact last-seen state of the job, served when the runner has already pruned it from memory. */
  snapshot: object;
  /** The call's `inherit_mcp` / `mcp_allowlist` in `canonicalMcpRequest` form; a retry that changes them is a conflict. */
  mcpRequest?: string;
}

/** An `mcp_allowlist` as replays compare it: trimmed, deduplicated and sorted, so `["b","a"]` and `["a","b"]` are one call. */
export function canonicalMcpAllowlist(allowlist: readonly unknown[]): string[] {
  return [...new Set(allowlist.map((name) => (typeof name === "string" ? name.trim() : String(name))))].sort();
}

/** A caller's MCP tightening as it is compared on a replay: the allowlist trimmed, deduplicated and sorted. */
export function canonicalMcpRequest(request: { inherit_mcp?: unknown; mcp_allowlist?: readonly unknown[] }): string {
  const allowlist = request.mcp_allowlist === undefined ? null : canonicalMcpAllowlist(request.mcp_allowlist);
  return JSON.stringify([request.inherit_mcp ?? null, allowlist]);
}

/**
 * Stable hash of the arguments that define "the same call", independent of key order and of omitted (undefined) fields.
 * `mcp_allowlist` is hashed in `canonicalMcpAllowlist` form, the same normalization the MCP policy comparison uses.
 */
export function runFingerprint(request: object): string {
  const entries = Object.entries(request)
    .filter(([key, value]) => value !== undefined && !FINGERPRINT_EXCLUDED_KEYS.has(key))
    .map(([key, value]): [string, unknown] => [key, key === "mcp_allowlist" && Array.isArray(value) ? canonicalMcpAllowlist(value) : value])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/**
 * Remembers which job answered each `client_request_id` independently of the runner's plan cache and job pruning, so a replay
 * after the plan was evicted (or the job pruned) still resolves to the original job instead of PLAN_NOT_FOUND or a duplicate run.
 * Bounded: remembering beyond the capacity drops the least recently used entry.
 */
export class RunIdempotencyLedger {
  private readonly entries = new Map<string, IdempotentRun>();

  constructor(private readonly capacity = MAX_IDEMPOTENT_RUNS) {}

  get size(): number {
    return this.entries.size;
  }

  /** Looks up the stored entry for `clientRequestId` without modifying LRU order. */
  peek(clientRequestId: string): IdempotentRun | undefined {
    return this.entries.get(clientRequestId);
  }

  /** The earlier run for this ID, only when the call is identical; a different payload is left for the runner to judge. */
  find(clientRequestId: string, fingerprint: string): IdempotentRun | undefined {
    const run = this.entries.get(clientRequestId);
    if (!run || (run.fingerprint !== fingerprint && !run.alternateFingerprints?.includes(fingerprint))) return undefined;
    this.entries.delete(clientRequestId);
    this.entries.set(clientRequestId, run);
    return run;
  }

  /**
   * True when `clientRequestId` is remembered for a call this one cannot be a retry of: the fingerprint differs and either the
   * MCP request changed (always a different call) or the job is gone from the runner (`jobKnown` false), so nothing
   * downstream could still judge the payload and a fresh run would silently start under a reused ID.
   */
  conflicts(clientRequestId: string, fingerprint: string, mcpRequest: string, jobKnown: (jobId: string) => boolean): boolean {
    const run = this.entries.get(clientRequestId);
    if (!run || run.fingerprint === fingerprint || run.alternateFingerprints?.includes(fingerprint)) return false;
    return (run.mcpRequest !== undefined && run.mcpRequest !== mcpRequest) || !jobKnown(run.jobId);
  }

  remember(clientRequestId: string, run: IdempotentRun): void {
    this.entries.delete(clientRequestId);
    this.entries.set(clientRequestId, run);
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }
}
