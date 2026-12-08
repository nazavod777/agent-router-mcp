/**
 * Pure, clock-free deadline policy for one running job. The runner re-arms a single timer from the returned `wakeAt`
 * and feeds monotonic millisecond timestamps (`performance.now()`), so nothing here polls or reads a clock.
 */

import type { ProgressToolStep, TimeoutKind } from "../types.js";

export type { TimeoutKind };
export type OutputMode = "streaming" | "buffered";

/** Minimum CPU time (ms) burned since the previous sample for a process group to count as busy. */
export const CPU_ACTIVE_THRESHOLD_MS = 500;
/** This many identical consecutive tool calls (same tool, target and arguments) are treated as a stuck loop, not progress. */
export const TOOL_LOOP_WINDOW = 10;
/** How long before a soft deadline or idle edge the runner samples CPU, so the sample is fresh when evaluated. */
export const CPU_PRESAMPLE_LEAD_MS = 2_000;

/**
 * v0.4.0 progress-gated extensions (write jobs, streaming and buffered alike). Reading the gate is pure: `lastProductiveAt` is a closure over the runner's
 * monotonic clock reading of the last mutating edit/write/new-file/artifact event, and the number of extensions already
 * used is derived from how far the soft deadline has moved since `startedAt`, so evaluating twice never double-counts.
 */
export interface ExtensionGate {
  /** `performance.now()` at which the job's clock started (the same value the timer was started with). */
  startedAt: number;
  /** Most extensions the job may receive (`defaults.max_extensions`). */
  maxExtensions: number;
  /** Monotonic ms of the last productive (mutating) event, or undefined while there was none. */
  lastProductiveAt: () => number | undefined;
  /**
   * How long (seconds) one verified edit keeps a write job productive; defaults to `windowSec`. The runner passes
   * `max(activity_window_sec, timeout_extension_sec)`, so an edit followed by a long test run is not judged stale. It also
   * widens the output window of a streaming write job, which is silent while one long shell command runs.
   */
  productiveWindowSec?: number;
}

export interface DeadlinePolicy {
  /** Present for write jobs only: an extension then also needs productive progress and a spare extension. */
  extensionGate?: ExtensionGate;
  outputMode: OutputMode;
  /** Soft limit, seconds. */
  softSec: number;
  /** Absolute cap, seconds; nothing extends past it. */
  hardSec: number;
  /** 0 disables idle detection. */
  idleSec: number;
  autoExtend: boolean;
  strict: boolean;
  /** One extension step, seconds. */
  chunkSec: number;
  /** A job counts as active when it produced output within this window, seconds. */
  windowSec: number;
  /**
   * True while an unresolved diagnostic (a high-confidence stall signal or a long polling command without file progress) forbids
   * any extension at `now`. Read only at a soft deadline; it never kills by itself and never moves the hard cap.
   */
  extensionVeto?: (now: number) => boolean;
}

export interface DeadlineState {
  spawnedAt?: number;
  softDeadline: number;
  hardDeadline: number;
  lastOutputAt?: number;
  lastStderrAt?: number;
  /** Last time the parser's semantic progress counter advanced. */
  lastProgressAt?: number;
  /** True when the adapter's parser exposes a semantic progress counter. */
  progressCounterAvailable: boolean;
  /** The most recent tool calls, oldest first, used to spot a stuck loop. */
  toolTrail?: ReadonlyArray<Pick<ProgressToolStep, "tool" | "target" | "variant" | "followedByText">>;
}

export interface DeadlineSample {
  now: number;
  /** CPU ms burned by the job's process group since the previous sample; undefined when unavailable. */
  cpuDeltaMs?: number;
}

export type DeadlineDecision =
  | { action: "kill"; kind: TimeoutKind }
  | { action: "extend"; softDeadline: number }
  | { action: "wait"; wakeAt: number; presampleAt?: number };

/** Upper bound on how many times the soft deadline can move before it hits the hard deadline. */
export function maxExtensions(policy: Pick<DeadlinePolicy, "softSec" | "hardSec" | "chunkSec">): number {
  if (policy.hardSec <= policy.softSec || policy.chunkSec <= 0) return 0;
  return Math.ceil((policy.hardSec - policy.softSec) / policy.chunkSec);
}

/** Extensions already granted: how many chunks the soft deadline has moved past its initial value. */
export function extensionsUsed(policy: Pick<DeadlinePolicy, "softSec" | "chunkSec" | "extensionGate">, state: Pick<DeadlineState, "softDeadline">): number {
  const gate = policy.extensionGate;
  if (!gate || policy.chunkSec <= 0) return 0;
  const moved = state.softDeadline - (gate.startedAt + policy.softSec * 1_000);
  return Math.max(0, Math.ceil(moved / (policy.chunkSec * 1_000) - 1e-9));
}

/** The extension cap in force: the gate's `maxExtensions` bounded by what fits between the soft and hard limit. */
export function effectiveMaxExtensions(policy: Pick<DeadlinePolicy, "softSec" | "hardSec" | "chunkSec" | "extensionGate">): number {
  const fits = maxExtensions(policy);
  return policy.extensionGate ? Math.min(fits, Math.max(0, policy.extensionGate.maxExtensions)) : fits;
}

/** How long one verified edit keeps a write job productive: the gate's productive window, never below the activity window. */
function productiveWindowMs(policy: DeadlinePolicy): number {
  return Math.max(policy.windowSec, policy.extensionGate?.productiveWindowSec ?? 0) * 1_000;
}

/**
 * A write job counts as productive only when a mutating edit, write, new file or artifact was verified within the productive
 * window: a streaming job from its tool events and checkout probes, a buffered job (which emits no events) from the runner's
 * own check of the checkout it works in. CPU or stderr activity alone never extends a write job.
 */
function isProductive(policy: DeadlinePolicy, sample: DeadlineSample): boolean {
  const lastAt = policy.extensionGate?.lastProductiveAt();
  return lastAt !== undefined && sample.now - lastAt <= productiveWindowMs(policy);
}

function extensionAllowed(policy: DeadlinePolicy, state: DeadlineState, sample: DeadlineSample): boolean {
  if (policy.extensionVeto?.(sample.now) === true) return false;
  const gate = policy.extensionGate;
  if (!gate) return true;
  return extensionsUsed(policy, state) < Math.max(0, gate.maxExtensions) && isProductive(policy, sample);
}

function cpuBusy(sample: DeadlineSample): boolean {
  return sample.cpuDeltaMs !== undefined && sample.cpuDeltaMs >= CPU_ACTIVE_THRESHOLD_MS;
}

/**
 * A stuck loop is the same call (tool, target and arguments) repeated with no assistant text after the latest one. Reading
 * one file at ten different offsets is paging, and text after the repeats shows the model went back to real work.
 */
function inToolLoop(trail: DeadlineState["toolTrail"]): boolean {
  if (!trail || trail.length < TOOL_LOOP_WINDOW) return false;
  const recent = trail.slice(-TOOL_LOOP_WINDOW);
  const first = recent[0];
  const identical = recent.every((step) => step.tool === first.tool && step.target === first.target && step.variant === first.variant);
  return identical && recent[recent.length - 1].followedByText !== true;
}

function idleEdge(policy: DeadlinePolicy, state: DeadlineState): number | undefined {
  if (policy.outputMode !== "streaming" || policy.idleSec <= 0 || policy.strict || state.spawnedAt === undefined) return undefined;
  const reference = state.progressCounterAvailable ? state.lastProgressAt : state.lastOutputAt;
  return Math.max(state.spawnedAt, reference ?? 0) + policy.idleSec * 1_000;
}

function isActive(policy: DeadlinePolicy, state: DeadlineState, sample: DeadlineSample): boolean {
  const windowMs = policy.windowSec * 1_000;
  if (policy.outputMode === "streaming") {
    // A streaming write job with a productive window prints nothing while one long command (a test run) executes: its output
    // window is the productive window, and a busy process group counts too. The extension itself still needs a verified edit.
    const widened = policy.extensionGate?.productiveWindowSec !== undefined;
    const outputWindowMs = widened ? Math.max(windowMs, productiveWindowMs(policy)) : windowMs;
    // A verified checkout mutation within the productive window is itself evidence that the live job is working: a parser event
    // a little older than one extension step (a long silent shell command) must not soft-kill it. The tool-loop check, the
    // extension veto, `max_extensions` and the hard cap still apply unchanged.
    const verifiedEdit = isProductive(policy, sample);
    const recentOutput = verifiedEdit || (state.lastOutputAt !== undefined && sample.now - state.lastOutputAt <= outputWindowMs) ||
      (widened && cpuBusy(sample));
    const recentProgress = verifiedEdit || !state.progressCounterAvailable
      || (state.lastProgressAt !== undefined && sample.now - state.lastProgressAt <= policy.chunkSec * 1_000);
    return recentOutput && recentProgress && !inToolLoop(state.toolTrail);
  }
  const recentStderr = state.lastStderrAt !== undefined && sample.now - state.lastStderrAt <= windowMs;
  return recentStderr || cpuBusy(sample);
}

/**
 * Decides what to do with a job at `sample.now`. Order: hard cap, idle stall, soft deadline (kill or extend), else
 * sleep until the earliest moment any of those can change. An extension returns the new soft deadline; the caller
 * stores it and evaluates again.
 */
export function evaluateDeadline(policy: DeadlinePolicy, state: DeadlineState, sample: DeadlineSample): DeadlineDecision {
  const { now } = sample;
  if (now >= state.hardDeadline) return { action: "kill", kind: "hard" };

  const idleAt = idleEdge(policy, state);
  if (idleAt !== undefined && now >= idleAt && !cpuBusy(sample)) return { action: "kill", kind: "idle" };

  if (now >= state.softDeadline) {
    if (policy.strict || !policy.autoExtend) return { action: "kill", kind: "soft" };
    if (isActive(policy, state, sample) && extensionAllowed(policy, state, sample) && state.softDeadline < state.hardDeadline) {
      return { action: "extend", softDeadline: Math.min(state.softDeadline + policy.chunkSec * 1_000, state.hardDeadline) };
    }
    return { action: "kill", kind: "soft" };
  }

  // An idle edge that was passed while the CPU was busy is re-checked after one activity window.
  const idleWake = idleAt === undefined ? undefined : idleAt > now ? idleAt : now + policy.windowSec * 1_000;
  const wakeAt = Math.min(state.softDeadline, state.hardDeadline, idleWake ?? Infinity);
  const presampleAt = wakeAt - CPU_PRESAMPLE_LEAD_MS;
  return { action: "wait", wakeAt, ...(presampleAt > now ? { presampleAt } : {}) };
}
