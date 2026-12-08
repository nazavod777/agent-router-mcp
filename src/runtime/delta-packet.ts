import { spawn } from "node:child_process";
import { neutralizeInlineWrapperTags } from "../adapters/parsers.js";
import { redactBoundedUnifiedDiff, redactSecrets, redactUnifiedDiffSecrets, unifiedDiffRedactionLookahead } from "../logging.js";
import { neutralizeTags } from "./checkpoint.js";
// Type-only on purpose: a value import of contracts.ts closes the ESM cycle workflows -> delta-packet -> contracts -> preview ->
// workflows, and a fresh process importing workflows.js first then reads a binding before it is initialized.
import type { CanonicalBlocker } from "./contracts.js";
import { gitInvocation, isolatedGitEnvironment } from "./guard.js";
import { truncateUtf8 } from "./output.js";
import { GIT_OPTIONS } from "./worktree.js";

/** A bare Git object name (SHA-1 or SHA-256); anything else, a ref or a flag-like `-x` included, never reaches `git`. */
export const GIT_OBJECT_HASH = /^[0-9a-f]{40,64}$/i;
export const DEFAULT_INTER_ROUND_DIFF_BYTES = 24 * 1024;
export const DEFAULT_DELTA_PACKET_BYTES = 32 * 1024;
export const DEFAULT_REPAIR_BRIEF_BYTES = 16 * 1024;
const MAX_LISTED_CHANGED_FILES = 256;
const NAME_LIST_CAPTURE_BYTES = 1024 * 1024;
const OBJECT_TYPE_CAPTURE_BYTES = 64;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const MAX_DESCRIPTION_BYTES = 240;
const MAX_PATH_BYTES = 1024;
const MAX_TREE_LABEL_BYTES = 80;
const MAX_LINEAGE_LABEL_BYTES = 128;
const PACKET_CLOSE = "</delta_review_packet>";
/** Same spelling tolerance as `neutralizeTags`: case, whitespace and zero-width characters after `<` and `/`. */
const TAG_GAP = "[\\s\\u200b-\\u200d\\ufeff]*";
const PACKET_WRAPPER_TAG = new RegExp(`<${TAG_GAP}(\\/?)${TAG_GAP}(delta_review_packet|repair_brief|upstream_artifacts)(?![\\w-])`, "gi");
const ROUND_ONE_GUIDANCE = /[ \t]*Round 1 is exhaustive: report ALL blocking findings now[^.\n]*\.[ \t]*/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
/** Strongest first, as `MUST_FIX_SEVERITIES` in contracts.ts (kept local: see the type-only import above). */
const SEVERITY_RANK: Readonly<Record<string, number>> = { critical: 0, high: 1, medium: 2, low: 3, advisory: 4 };
const UNKNOWN_SEVERITY_RANK = 5;
const COMPLETE_DIFF_NOTICE = "The complete inter-round diff follows.";
/** Most scope entries one diff takes; a longer list is `unavailable` (`pathspec_limit_exceeded`), never the whole repository. */
export const MAX_PATHSPECS = 256;
/** Pathspec entries that stand for the whole repository. */
const WHOLE_REPO_PATHSPECS: ReadonlySet<string> = new Set(["", ".", "*", "**"]);
const GLOB_METACHARACTERS = /[*?[{]/;
/** Environment switches that change how Git reads pathspec magic; dropped so `:(top,literal)` always means what it says. */
const PATHSPEC_ENV_SWITCHES = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];
/** The fail-closed notice when even the compact attestation notice does not fit (`maxBytes` below its size). */
const compactAttestationNotice = (round: number): string =>
  `<delta_review_packet untrusted="true">Round ${round}: attest open blockers in closed[].${PACKET_CLOSE}`;

export function isGitObjectHash(value: unknown): value is string {
  return typeof value === "string" && GIT_OBJECT_HASH.test(value);
}

export interface InterRoundDiffResult {
  status: "ok" | "truncated" | "identical" | "unavailable";
  prev_tree?: string;
  curr_tree?: string;
  /** Sorted, deduplicated, sanitized paths; at most `MAX_LISTED_CHANGED_FILES` (see `changed_files_omitted`). */
  changed_files: string[];
  diff_text: string;
  /** Byte size of the raw diff Git printed, before redaction and truncation. */
  total_diff_bytes: number;
  /** Changed paths left out of `changed_files` by the listing bound. */
  changed_files_omitted?: number;
  reason?: string;
}

export interface InterRoundDiffOptions {
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Job secrets redacted on top of the process-wide ones (in `diff_text` and `changed_files` alike). */
  extraSecrets?: readonly string[];
  /**
   * Repo-relative paths (or globs) the diff is limited to. Absent, empty, or holding a whole-repo entry (`.`, `*`, `**`) means
   * the whole repository. Unsafe entries (flags, NUL, `..`, absolute paths, pathspec magic) are dropped; when every entry is
   * dropped the diff is `unavailable` (`invalid_pathspec`), and more than `MAX_PATHSPECS` entries are `unavailable`
   * (`pathspec_limit_exceeded`): never silently widened.
   */
  pathspecs?: readonly string[];
  /**
   * The scope holds nothing the reviewer can see (a lineage surface entirely outside its cwd): once both trees are verified, the
   * diff is `identical` (nothing changed in scope) and Git never diffs anything wider. Takes precedence over `pathspecs`.
   */
  emptyScope?: boolean;
  /** Cancels the Git calls: a running one is killed and the result is `unavailable` (`aborted`). */
  signal?: AbortSignal;
}

/** Wrapper tags a prompt relies on neutralized in text whose secrets are already redacted. */
function neutralize(text: string): string {
  return neutralizeInlineWrapperTags(neutralizeTags(text)).replace(PACKET_WRAPPER_TAG, "&lt;$1$2");
}

/** Untrusted text made safe to embed: secrets redacted, then every wrapper tag a prompt relies on neutralized. */
function sanitize(text: string, secrets: readonly string[]): string {
  return neutralize(redactSecrets(text, [...secrets]));
}

/** `sanitize` for a unified diff: a multi-line secret is also found across the `+`/`-`/` ` line prefixes. */
function sanitizeDiff(text: string, secrets: readonly string[]): string {
  return neutralize(redactUnifiedDiffSecrets(text, [...secrets]));
}

/** The safe Git pathspec for one repo-relative entry; `whole` for a whole-repo entry, undefined for a rejected one. */
function safePathspec(entry: unknown): string | "whole" | undefined {
  if (typeof entry !== "string" || entry.includes("\0") || Buffer.byteLength(entry) > MAX_PATH_BYTES) return undefined;
  let path = entry.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/\/+$/, "");
  if (WHOLE_REPO_PATHSPECS.has(path)) return "whole";
  if (path.startsWith("-") || path.startsWith(":") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return undefined;
  const segments = path.split("/").filter((segment) => segment !== ".");
  if (segments.some((segment) => segment === "..")) return undefined;
  const normalized = segments.join("/");
  if (WHOLE_REPO_PATHSPECS.has(normalized)) return "whole";
  // `top`: relative to the repository root whatever `cwd` is; `literal`/`glob`: no other magic is ever read from the entry.
  return `:(top,${GLOB_METACHARACTERS.test(normalized) ? "glob" : "literal"})${normalized}`;
}

/**
 * The Git pathspecs (for after `--`) of `pathspecs`: empty for the whole repository (absent, empty, or holding a whole-repo
 * entry). Every entry is validated, however many there are; when entries were given and every one was rejected the result is
 * `invalid_pathspec`, and more than `MAX_PATHSPECS` entries (counted before or after deduplication) are
 * `pathspec_limit_exceeded`: a scope is never silently widened to the whole repository.
 */
function resolvePathspecs(pathspecs: readonly string[] | undefined): string[] | { failure: "invalid_pathspec" | "pathspec_limit_exceeded" } {
  if (pathspecs === undefined || pathspecs.length === 0) return [];
  const resolved = pathspecs.map(safePathspec);
  const hasWhole = resolved.includes("whole");
  const safe = [...new Set(resolved.filter((spec): spec is string => spec !== undefined && spec !== "whole"))];
  if (!hasWhole && safe.length === 0) return { failure: "invalid_pathspec" };
  if (pathspecs.length > MAX_PATHSPECS) return { failure: "pathspec_limit_exceeded" };
  return hasWhole ? [] : safe;
}

/** One line of untrusted text: sanitized, control characters dropped and whitespace collapsed; never clipped. */
function flatten(text: string, secrets: readonly string[]): string {
  return sanitize(text, secrets).replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
}

/** `flatten`, then clipped at a UTF-8 boundary (an ellipsis marks the cut). */
function inline(text: string, secrets: readonly string[], maxBytes = MAX_DESCRIPTION_BYTES): string {
  const flat = flatten(text, secrets);
  const clipped = truncateUtf8(flat, maxBytes);
  return clipped.truncated ? `${clipped.text}…` : flat;
}

/** F8b: whether `inline(path, secrets, MAX_PATH_BYTES)` cuts this path, so the listed name is not the real one. */
function isClippedPath(path: string, secrets: readonly string[]): boolean {
  return truncateUtf8(flatten(path, secrets), MAX_PATH_BYTES).truncated;
}

const normalizeId = (id: string | undefined): string => (id ?? "").replace(/\s+/g, " ").trim();

interface BoundedOutput {
  stdout: Buffer;
  totalBytes: number;
}

/**
 * Runs Git without a shell, keeping the first `captureBytes` of stdout and counting the rest; a non-zero exit rejects. An
 * aborted `options.signal` rejects before Git starts, or kills a running Git (the listener is removed once Git ends).
 */
function runGitBounded(cwd: string, args: string[], captureBytes: number, options: InterRoundDiffOptions): Promise<BoundedOutput> {
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(new Error(`git ${args[0]} aborted`));
  const invocation = gitInvocation([...GIT_OPTIONS, ...args]);
  const env: NodeJS.ProcessEnv = { ...isolatedGitEnvironment(), ...options.env };
  for (const name of PATHSPEC_ENV_SWITCHES) delete env[name];
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd, env, timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      killSignal: "SIGKILL", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    const onAbort = (): void => { child.kill("SIGKILL"); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const detach = (): void => signal?.removeEventListener("abort", onAbort);
    const chunks: Buffer[] = [];
    let captured = 0;
    let totalBytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (captured >= captureBytes) return;
      const kept = chunk.subarray(0, captureBytes - captured);
      chunks.push(kept);
      captured += kept.length;
    });
    child.on("error", (error) => {
      detach();
      reject(error);
    });
    child.on("close", (code, exitSignal) => {
      detach();
      if (signal?.aborted) reject(new Error(`git ${args[0]} aborted`));
      else if (code === 0) resolve({ stdout: Buffer.concat(chunks), totalBytes });
      else reject(new Error(`git ${args[0]} failed (${exitSignal ?? `exit ${code}`})`));
    });
  });
}

/** Whether `hash` names an existing Git `tree` object in `cwd` (never a blob, a commit, a missing object, or a failed lookup). */
async function isTreeObject(cwd: string, hash: string, options: InterRoundDiffOptions): Promise<boolean> {
  try {
    const typed = await runGitBounded(cwd, ["cat-file", "-t", hash], OBJECT_TYPE_CAPTURE_BYTES, options);
    return typed.stdout.toString("utf8").trim() === "tree";
  } catch {
    return false;
  }
}

function unavailable(reason: string): InterRoundDiffResult {
  return { status: "unavailable", changed_files: [], diff_text: "", total_diff_bytes: 0, reason };
}

/**
 * The repair diff between the trees two review rounds saw. Fails closed: a missing or malformed hash is `missing_review_tree`,
 * a hash that is not an existing Git tree in `cwd` is `invalid_review_tree`, and any later Git failure is `git_diff_failed`;
 * never an empty or identical diff. Unsafe `pathspecs` alone are `invalid_pathspec`, and a cancelled `signal` is `aborted`.
 * `diff_text` and `changed_files` are redacted (multi-line secrets across diff line prefixes included) and tag-neutralized,
 * then clipped.
 */
export async function computeInterRoundDiff(
  cwd: string, prevTree: string | undefined, currTree: string | undefined, options: InterRoundDiffOptions = {},
): Promise<InterRoundDiffResult> {
  const aborted = (): boolean => options.signal?.aborted === true;
  if (aborted()) return unavailable("aborted");
  if (!isGitObjectHash(prevTree) || !isGitObjectHash(currTree)) return unavailable("missing_review_tree");
  const pathspecs = options.emptyScope === true ? [] : resolvePathspecs(options.pathspecs);
  if (!Array.isArray(pathspecs)) return unavailable(pathspecs.failure);
  const trees = { prev_tree: prevTree, curr_tree: currTree };
  const same = prevTree.toLowerCase() === currTree.toLowerCase();
  for (const hash of same ? [prevTree] : [prevTree, currTree]) {
    const isTree = await isTreeObject(cwd, hash, options);
    if (aborted()) return unavailable("aborted");
    if (!isTree) return unavailable("invalid_review_tree");
  }
  if (same || options.emptyScope === true) return { status: "identical", ...trees, changed_files: [], diff_text: "", total_diff_bytes: 0 };
  const secrets = options.extraSecrets ?? [];
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_INTER_ROUND_DIFF_BYTES));
  const common = ["--no-ext-diff", "--no-textconv", "--no-relative"];
  const scope = ["--", ...pathspecs];
  let names: BoundedOutput;
  let diff: BoundedOutput;
  try {
    names = await runGitBounded(
      cwd, ["diff", "--name-only", "-z", "--no-renames", ...common, prevTree, currTree, ...scope], NAME_LIST_CAPTURE_BYTES, options,
    );
    if (aborted()) return unavailable("aborted");
    // Extra bytes past the cap keep a secret straddling it whole while it is redacted (diff line prefixes included).
    const capture = maxBytes + unifiedDiffRedactionLookahead(secrets);
    diff = await runGitBounded(
      cwd, ["diff", "--unified=3", "--find-renames", "--no-color", ...common, prevTree, currTree, ...scope], capture, options,
    );
  } catch {
    return unavailable(aborted() ? "aborted" : "git_diff_failed");
  }
  if (aborted()) return unavailable("aborted");
  const records = names.stdout.toString("utf8").split("\0");
  // A capped listing may end inside a path: that partial record is dropped (and counted as omitted).
  if (names.totalBytes > names.stdout.length || records.at(-1) !== "") records.pop();
  const rawPaths = records.filter(Boolean);
  const paths = [...new Set(rawPaths.map((path) => inline(path, secrets, MAX_PATH_BYTES)))].sort();
  const listed = paths.slice(0, MAX_LISTED_CHANGED_FILES);
  const omitted = paths.length - listed.length + (names.totalBytes > names.stdout.length ? 1 : 0);
  // F8b: a clipped path names no real file, so a listing holding one is never presented as complete.
  const pathClipped = rawPaths.some((path) => isClippedPath(path, secrets));
  // F4: a capture cut by Git's output size never shows raw text from past the `maxBytes` boundary (see redactBoundedUnifiedDiff).
  const rawTruncated = diff.totalBytes > diff.stdout.length;
  const redacted = redactBoundedUnifiedDiff(diff.stdout.toString("utf8"), maxBytes, rawTruncated, secrets);
  const clipped = truncateUtf8(neutralize(redacted.text), maxBytes);
  const truncated = redacted.truncated || clipped.truncated || rawTruncated || omitted > 0 || pathClipped;
  return {
    status: truncated ? "truncated" : "ok", ...trees, changed_files: listed, diff_text: clipped.text,
    total_diff_bytes: diff.totalBytes, ...(omitted > 0 ? { changed_files_omitted: omitted } : {}),
  };
}

// --- blocker rendering ------------------------------------------------------------------------------------------------

const rank = (severity: string): number => (Object.hasOwn(SEVERITY_RANK, severity) ? SEVERITY_RANK[severity] : UNKNOWN_SEVERITY_RANK);
const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const bytes = (text: string): number => Buffer.byteLength(text);

/** How blockers are rendered: the job's secrets, and the ordinal `id` aliases that name more than one blocker (never shown). */
interface RenderContext {
  secrets: readonly string[];
  ambiguousIds: ReadonlySet<string>;
}

/**
 * Ordinal `id` aliases that cannot identify a single blocker: shared by two or more blockers, or equal to another blocker's
 * `finding_id`. Such a blocker is listed (and must be attested) by its canonical `finding_id` alone.
 */
export function ambiguousBlockerAliases(blockers: readonly CanonicalBlocker[]): Set<string> {
  const counts = new Map<string, number>();
  for (const blocker of blockers) {
    const id = normalizeId(blocker.id);
    if (id && id !== normalizeId(blocker.finding_id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const findingIds = new Set(blockers.map((blocker) => normalizeId(blocker.finding_id)));
  return new Set([...counts].filter(([id, count]) => count > 1 || findingIds.has(id)).map(([id]) => id));
}

/**
 * GLM F3: the ambiguous aliases of `blockers` together with those the caller knows of (an ordinal shared with another lineage of
 * the same review), normalized like every blocker `id`.
 */
function ambiguousIdsOf(
  blockers: readonly CanonicalBlocker[], extraAmbiguousIds: ReadonlySet<string> | readonly string[] | undefined,
): Set<string> {
  const ids = ambiguousBlockerAliases(blockers);
  for (const id of extraAmbiguousIds ?? []) {
    const normalized = normalizeId(id);
    if (normalized) ids.add(normalized);
  }
  return ids;
}

/** A blocker's canonical `finding_id` (and its unambiguous `id` alias), sanitized but never clipped. */
function blockerIds(blocker: CanonicalBlocker, context: RenderContext): string {
  const canonical = flatten(blocker.finding_id, context.secrets);
  const id = normalizeId(blocker.id);
  return id && id !== normalizeId(blocker.finding_id) && !context.ambiguousIds.has(id)
    ? `${canonical} / ${flatten(id, context.secrets)}` : canonical;
}

function blockerLine(blocker: CanonicalBlocker, withDescription: boolean, context: RenderContext): string {
  const { secrets } = context;
  const where = blocker.file ? ` ${inline(blocker.file, secrets)}${blocker.line !== undefined ? `:${blocker.line}` : ""}` : "";
  const requirement = blocker.requirement_id ? ` [req: ${inline(blocker.requirement_id, secrets)}]` : "";
  const description = withDescription ? ` — ${inline(blocker.description, secrets)}` : "";
  return `- [${blockerIds(blocker, context)}] (${blocker.severity})${where}${requirement}${description}`;
}

function sortBlockers(blockers: readonly CanonicalBlocker[]): CanonicalBlocker[] {
  return [...blockers].sort((a, b) => rank(a.severity) - rank(b.severity) || byCodeUnits(a.finding_id, b.finding_id));
}

/**
 * Every blocker within `budget` bytes, degrading detail rather than dropping any: full lines, then lines without descriptions,
 * then the bare IDs. Undefined when not even the bare IDs fit.
 */
function blockerChecklist(blockers: readonly CanonicalBlocker[], budget: number, context: RenderContext): string | undefined {
  const variants = [
    blockers.map((blocker) => blockerLine(blocker, true, context)).join("\n"),
    blockers.map((blocker) => blockerLine(blocker, false, context)).join("\n"),
    `IDs: ${blockers.map((blocker) => blockerIds(blocker, context)).join(", ")}`,
  ];
  return variants.find((text) => bytes(text) <= budget);
}

/**
 * The longest prefix of `ids` (comma-separated) that fits in `budget` bytes together with the `more(rest)` note for the IDs left
 * out; the note alone when no ID fits. Undefined when not even the note fits.
 */
function fitIdList(ids: readonly string[], budget: number, more: (rest: number) => string): string | undefined {
  const reserve = bytes(more(ids.length)) + 1;
  let used = 0;
  let count = 0;
  for (const id of ids) {
    const cost = bytes(id) + (count > 0 ? 2 : 0);
    if (used + cost + (count + 1 < ids.length ? reserve : 0) > budget) break;
    used += cost;
    count += 1;
  }
  const rest = ids.length - count;
  const text = [ids.slice(0, count).join(", "), rest > 0 ? more(rest) : ""].filter(Boolean).join(" ");
  return bytes(text) <= budget ? text : undefined;
}

/** Sanitized, deduplicated, sorted IDs; never clipped (an ID is only useful whole). */
function sortedUniqueIds(ids: readonly string[] | undefined, secrets: readonly string[]): string[] {
  return [...new Set((ids ?? []).map((id) => flatten(id, secrets)).filter(Boolean))].sort(byCodeUnits);
}

/** Sanitized, deduplicated, sorted display strings (paths), clipped like any other untrusted line. */
function sortedUniqueLines(values: readonly string[] | undefined, secrets: readonly string[]): string[] {
  return [...new Set((values ?? []).map((value) => inline(value, secrets)).filter(Boolean))].sort(byCodeUnits);
}

// --- delta review packet ----------------------------------------------------------------------------------------------

export interface DeltaReviewPacketInput {
  lineageId: string;
  round: number;
  baseRounds: number;
  ceiling: number;
  isConfirmation?: boolean;
  openBlockers: readonly CanonicalBlocker[];
  closedIds?: readonly string[];
  diff?: InterRoundDiffResult;
  repairScope?: readonly string[];
  maxBytes?: number;
  /** Job secrets redacted from every untrusted string of the packet, on top of the process-wide ones. */
  extraSecrets?: readonly string[];
  /** The durable lineage store, named when the packet cannot list every open blocker ID. */
  ledgerPath?: string;
  /**
   * F10b: the same review also holds a lineage still on its exhaustive round 1, so these delta rules apply to this lineage only and
   * never supersede the round-one guidance.
   */
  mixedRoundOne?: boolean;
  /**
   * GLM F3: ordinal `id` aliases ambiguous beyond this lineage (shared with another lineage of the same review); never offered as
   * an alias, on top of those `ambiguousBlockerAliases` finds among `openBlockers`.
   */
  extraAmbiguousIds?: ReadonlySet<string> | readonly string[];
}

/** The R>=2 banner line's scope statement: a pure delta review supersedes round one, a mixed one scopes the rules to this lineage. */
const SUPERSEDE_ROUND_ONE = "These rules supersede any earlier round-one instruction to report everything exhaustively";
const LINEAGE_ONLY_RULES = "These delta rules apply ONLY to this lineage; the round-1 lineages of this same review still require " +
  "the exhaustive round-1 audit";
const COMPACT_SUPERSEDE_ROUND_ONE = "These rules supersede any earlier round-one instruction.";
const COMPACT_LINEAGE_ONLY_RULES = "Delta rules for THIS lineage only; round-1 lineages here still need the exhaustive round-1 audit.";
const COMPACT_TREE_LABEL_BYTES = 12;

function diffNotice(diff: InterRoundDiffResult | undefined, secrets: readonly string[]): string {
  if (!diff) return "WARNING: the inter-round diff was not provided. Do NOT assume the repair changed nothing; inspect the working tree.";
  if (diff.status === "unavailable") {
    return `WARNING: the inter-round diff is UNAVAILABLE (${inline(diff.reason ?? "unknown", secrets)}). Do NOT assume an empty diff; ` +
      "inspect the changed files in the working tree yourself.";
  }
  if (diff.status === "identical") return "The reviewed tree is IDENTICAL to the previous round's: the repair changed nothing.";
  if (diff.status === "truncated") {
    return `WARNING: the inter-round diff is TRUNCATED (${diff.total_diff_bytes} bytes in total). Do NOT assume the omitted part is ` +
      "empty; read the remaining changes of the files listed below in the working tree.";
  }
  return diff.diff_text
    ? COMPLETE_DIFF_NOTICE
    : "The inter-round diff has no textual hunks; inspect the changed files listed below in the working tree.";
}

/** The notice of a complete (`ok`) diff that did not fit this packet whole. */
function packetClippedNotice(diff: InterRoundDiffResult): string {
  return `WARNING: the inter-round diff (${diff.total_diff_bytes} bytes in total) did not fit this packet and is TRUNCATED below. ` +
    "Do NOT assume the omitted part is empty; read the remaining changes of the files listed below in the working tree.";
}

/** `packetClippedNotice` for the compact framing of a tight budget. */
function compactClippedNotice(diff: InterRoundDiffResult): string {
  return `WARNING: the inter-round diff (${diff.total_diff_bytes} bytes in total) is TRUNCATED below. Do NOT assume the omitted part ` +
    "is empty; read the rest in the working tree.";
}

/** As many `lines` as fit in `budget` bytes (joined by newlines), plus a count of those left out. */
function fitLines(lines: readonly string[], budget: number): { text: string; omitted: number } {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = bytes(line) + 1;
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return { text: kept.join("\n"), omitted: lines.length - kept.length };
}

/** The open-blocker IDs that fit, plus a note that every unlisted one stays open (and where the full list lives). */
function partialIdChecklist(
  blockers: readonly CanonicalBlocker[], budget: number, context: RenderContext, ledgerPath: string | undefined,
): string | undefined {
  const prefix = "IDs (partial):";
  const where = ledgerPath ? `; every ID is in the durable lineage ledger ${inline(ledgerPath, context.secrets, MAX_PATH_BYTES)}` : "";
  const more = (rest: number) => `(+${rest} more open blocker ID(s) not listed for size: each stays OPEN and vetoes approve unless ` +
    `you attest its finding_id in closed[]${where})`;
  const listed = fitIdList(blockers.map((blocker) => blockerIds(blocker, context)), budget - bytes(prefix) - 1, more);
  return listed === undefined ? undefined : `${prefix} ${listed}`;
}

/** How much framing a packet carries: the full rules and tree labels, or (at a tight budget) the compact essentials. */
interface PacketFraming {
  verbose: boolean;
  /** Named in the partial-ID note only while it fits. */
  ledgerPath?: string;
}

function lineageTag(lineageId: string, secrets: readonly string[]): string {
  return `<delta_review_packet untrusted="true" lineage="${inline(lineageId, secrets, MAX_LINEAGE_LABEL_BYTES).replace(/"/g, "'")}">`;
}

/** The packet's header up to the open-blocker heading: the four R>=2 rules, or (compact) the attestation rule and its focus. */
function packetHeader(input: DeltaReviewPacketInput, secrets: readonly string[], verbose: boolean): string {
  const banner = input.isConfirmation
    ? `Earned Confirmation Round ${input.round} (single cross-vendor reviewer)`
    : `Review Round ${input.round} of ${input.baseRounds} (ceiling ${input.ceiling})`;
  const mixed = input.mixedRoundOne === true;
  if (!verbose) {
    return [
      lineageTag(input.lineageId, secrets),
      `${banner}. ${mixed ? COMPACT_LINEAGE_ONLY_RULES : COMPACT_SUPERSEDE_ROUND_ONE}`,
      "Attestation rule: a prior open blocker closes only when you list its finding_id in closed[]; one omitted from both must_fix[] and closed[] stays OPEN and vetoes approve.",
      "Verify every open blocker; focus on the repair diff and what it causally affects.",
      `Open blockers to verify (${input.openBlockers.length}):`,
    ].join("\n");
  }
  return [
    lineageTag(input.lineageId, secrets),
    `${banner}. ${mixed ? LINEAGE_ONLY_RULES : SUPERSEDE_ROUND_ONE}:`,
    "(a) Focus on the inter-round repair diff below and what it causally affects; do NOT re-audit untouched legacy code unless the repair introduced a causal regression.",
    "(b) Verify EVERY prior open blocker listed below.",
    "(c) Attestation rule: to close a prior open blocker you MUST list its finding_id (or id) in closed[]. Any prior open blocker omitted from both must_fix[] and closed[] stays OPEN and vetoes approve.",
    "(d) Never re-report already-closed IDs unless a repair re-introduced the defect (provenance: \"regression\").",
    "",
    `Open blockers to verify (${input.openBlockers.length}):`,
  ].join("\n");
}

/**
 * The round >= 2 reviewer packet: banner and attestation rules, then the open-blocker checklist, closed IDs, and the repair diff,
 * in that priority within `maxBytes`. The diff status notice (UNAVAILABLE, IDENTICAL, TRUNCATED) is reserved up front, so it is
 * never dropped, and "complete diff" is promised only when the whole patch (and every changed path, unclipped) is in the packet.
 * Blocker IDs are never clipped: a checklist too large even as bare IDs lists those that fit and says the rest stay open. When the
 * full framing does not fit, the ledger path is dropped from that note, then the compact framing (attestation rule, short tree
 * labels) is used. Throws only when `maxBytes` cannot hold even the compact rules, the diff notice and that note.
 */
export function renderDeltaReviewPacket(input: DeltaReviewPacketInput): string {
  const maxBytes = Math.floor(input.maxBytes ?? DEFAULT_DELTA_PACKET_BYTES);
  const framings: PacketFraming[] = [
    { verbose: true, ...(input.ledgerPath !== undefined ? { ledgerPath: input.ledgerPath } : {}) },
    ...(input.ledgerPath !== undefined ? [{ verbose: true }] : []),
    { verbose: false },
  ];
  for (const framing of framings) {
    const packet = layoutDeltaPacket(input, maxBytes, framing);
    if (packet !== undefined) return packet;
  }
  throw new RangeError(`Delta review packet needs more than ${maxBytes} bytes for its rules, diff notice and open-blocker note.`);
}

/** One packet layout under `framing`; undefined when its mandatory part (rules, diff notice, open-blocker note) does not fit. */
function layoutDeltaPacket(input: DeltaReviewPacketInput, maxBytes: number, framing: PacketFraming): string | undefined {
  const secrets = input.extraSecrets ?? [];
  const header = packetHeader(input, secrets, framing.verbose);
  const footer = `\n${PACKET_CLOSE}`;
  const diff = input.diff;
  const treeLabel = (tree: string | undefined) => {
    const label = inline(tree ?? "unknown", secrets, MAX_TREE_LABEL_BYTES);
    return framing.verbose ? label : truncateUtf8(label, COMPACT_TREE_LABEL_BYTES).text;
  };
  const heading = (notice: string) =>
    `\n${framing.verbose ? "Inter-round repair diff" : "Repair diff"} (${treeLabel(diff?.prev_tree)} -> ${treeLabel(diff?.curr_tree)}):\n${notice}`;
  const notice = diffNotice(diff, secrets);
  const fullPatch = diff?.status === "ok" && diff.diff_text !== "";
  const clippedNotice = framing.verbose ? packetClippedNotice : compactClippedNotice;
  // The diff heading with its status notice is mandatory framing: its worst case is held back before anything optional.
  const noticeReserve = Math.max(bytes(heading(notice)), fullPatch ? bytes(heading(clippedNotice(diff))) : 0) + 1;
  const blockers = sortBlockers(input.openBlockers);
  const context: RenderContext = { secrets, ambiguousIds: ambiguousIdsOf(blockers, input.extraAmbiguousIds) };
  const checklistBudget = maxBytes - bytes(header) - bytes(footer) - 1 - noticeReserve;
  const checklist = blockers.length === 0
    ? (bytes("- (none)") <= checklistBudget ? "- (none)" : undefined)
    : blockerChecklist(blockers, checklistBudget, context) ?? partialIdChecklist(blockers, checklistBudget, context, framing.ledgerPath);
  if (checklist === undefined) return undefined;
  const sections = [header, checklist];
  let remaining = checklistBudget - bytes(checklist);
  const append = (text: string): boolean => {
    if (bytes(text) + 1 > remaining) return false;
    sections.push(text);
    remaining -= bytes(text) + 1;
    return true;
  };
  const closed = sortedUniqueIds(input.closedIds, secrets);
  if (closed.length > 0) {
    const label = "\nRecently closed IDs (do not re-report): ";
    const more = (rest: number) => `(+${rest} more)`;
    const listed = fitIdList(closed, remaining - 1 - bytes(label), more);
    // A list that fits no single ID is just the count: the explicit note below says the same more clearly.
    if (listed === undefined || listed === more(closed.length) || !append(`${label}${listed}`)) {
      append(`\n${closed.length} recently closed IDs omitted for size; do not re-report closed findings.`);
    }
  }
  const scope = sortedUniqueLines(input.repairScope, secrets);
  const scopeFit = fitLines(scope, Math.max(0, remaining - 64));
  if (scopeFit.text) {
    append(`Repair scope: ${scopeFit.text.split("\n").join(", ")}${scopeFit.omitted > 0 ? ` (+${scopeFit.omitted} more)` : ""}`);
  }
  remaining += noticeReserve;
  appendDiffSection(diff, { heading, notice, fullPatch, clippedNotice, secrets, append, room: () => remaining });
  return `${sections.join("\n")}${footer}`;
}

interface DiffSectionOptions {
  heading: (notice: string) => string;
  notice: string;
  fullPatch: boolean;
  /** The TRUNCATED notice of a complete diff that is not shown whole (its size was reserved with the heading). */
  clippedNotice: (diff: InterRoundDiffResult) => string;
  secrets: readonly string[];
  append: (text: string) => boolean;
  room: () => number;
}

/**
 * The diff heading (its notice always fits: it was reserved), the changed files and the patch. A complete diff is announced as
 * complete only when the heading, every changed file (none clipped, none omitted) and the whole patch fit; otherwise it is
 * announced as TRUNCATED.
 */
function appendDiffSection(diff: InterRoundDiffResult | undefined, options: DiffSectionOptions): void {
  const { heading, secrets, append, room } = options;
  const files = diff?.changed_files.map((file) => `- ${inline(file, secrets, MAX_PATH_BYTES)}`) ?? [];
  const patch = diff?.diff_text ? sanitizeDiff(diff.diff_text, secrets) : "";
  const pathClipped = diff?.changed_files.some((file) => isClippedPath(file, secrets)) ?? false;
  if (options.fullPatch && !diff?.changed_files_omitted && !pathClipped) {
    const complete = [heading(options.notice), ...(files.length > 0 ? [`Changed files:\n${files.join("\n")}`] : []), `\`\`\`diff\n${patch}\n\`\`\``];
    if (complete.reduce((total, text) => total + bytes(text) + 1, 0) <= room()) {
      for (const text of complete) append(text);
      return;
    }
  }
  append(heading(options.fullPatch ? options.clippedNotice(diff!) : options.notice));
  if (files.length > 0) {
    const listed = fitLines(files, Math.max(0, room() - 96));
    const extra = listed.omitted + (diff?.changed_files_omitted ?? 0);
    append(`Changed files:\n${listed.text}${extra > 0 ? `\n- (+${extra} more changed files not listed)` : ""}`);
  }
  if (patch) {
    const note = "\n[diff clipped to fit the packet; read the rest in the working tree]";
    const fence = "```diff\n\n```";
    const space = room() - bytes(fence) - 1;
    const body = truncateUtf8(patch, space);
    const text = body.truncated ? truncateUtf8(body.text, space - bytes(note)).text + note : body.text;
    if (space > bytes(note)) append(`\`\`\`diff\n${text}\n\`\`\``);
  }
}

export interface AttestationNoticeInput {
  lineageId: string;
  round: number;
  /** Prior open blocker IDs of the lineage (`finding_id` and `id` aliases), as the reservation returned them. */
  priorOpenIds: readonly string[];
  maxBytes?: number;
  extraSecrets?: readonly string[];
  /** F8a: the inter-round diff, when it was computed before the full packet failed; its status is kept in the notice. */
  diff?: InterRoundDiffResult;
  /** F10b: the review also holds a round-1 lineage; the rules then apply to this lineage only (see `DeltaReviewPacketInput`). */
  mixedRoundOne?: boolean;
}

/** The notice's diff line: the computed diff's status (never its hunks, which the notice does not carry), else UNAVAILABLE. */
function attestationDiffNotice(diff: InterRoundDiffResult | undefined, secrets: readonly string[]): string {
  if (diff?.status === "identical") return diffNotice(diff, secrets);
  if (diff?.status === "unavailable") {
    return `WARNING: the inter-round diff is UNAVAILABLE (${inline(diff.reason ?? "unknown", secrets)}). Do NOT assume the repair changed ` +
      "nothing; inspect the working tree yourself.";
  }
  if (diff?.status === "truncated") {
    return `WARNING: the inter-round diff is TRUNCATED (${diff.total_diff_bytes} bytes in total) and not included here. Do NOT assume ` +
      "the omitted part is empty; inspect the working tree yourself.";
  }
  if (diff?.status === "ok") {
    return "WARNING: the inter-round diff is not included in this notice. Do NOT assume the repair changed nothing; inspect the working tree yourself.";
  }
  return "WARNING: the inter-round diff is UNAVAILABLE. Do NOT assume the repair changed nothing; inspect the working tree yourself.";
}

/**
 * The compact fail-closed packet injected when the full delta packet could not be built (the lineage could not be read, or the
 * packet could not be rendered): the attestation rule still holds, the diff status is kept, and every prior open blocker ID that
 * fits is named. Never throws, and never exceeds `maxBytes`: a budget too small for the full notice gets the compact one, cut to
 * `maxBytes` when even that does not fit.
 */
export function renderAttestationNotice(input: AttestationNoticeInput): string {
  const maxBytes = Math.floor(input.maxBytes ?? DEFAULT_DELTA_PACKET_BYTES);
  const secrets = input.extraSecrets ?? [];
  const ids = sortedUniqueIds(input.priorOpenIds, secrets);
  const scope = input.mixedRoundOne === true ? `${LINEAGE_ONLY_RULES}:` : "These rules supersede any earlier round-one instruction:";
  const head = [
    lineageTag(input.lineageId, secrets),
    `Review Round ${input.round}: the full delta review packet could not be built. ${scope}`,
    "Attestation rule: to close a prior open blocker you MUST list its finding_id in closed[]. Any prior open blocker omitted from both must_fix[] and closed[] stays OPEN and vetoes approve.",
    attestationDiffNotice(input.diff, secrets),
    `Prior open blocker IDs (${ids.length}): `,
  ].join("\n");
  const footer = `\n${PACKET_CLOSE}`;
  const more = (rest: number) => `(+${rest} more not listed for size; each stays OPEN unless attested)`;
  const listed = fitIdList(ids, maxBytes - bytes(head) - bytes(footer), more) ?? more(ids.length);
  const full = `${head}${listed}${footer}`;
  if (bytes(full) <= maxBytes) return full;
  const compact = compactAttestationNotice(input.round);
  return bytes(compact) <= maxBytes ? compact : truncateUtf8(compact, maxBytes).text;
}

// --- repair brief -------------------------------------------------------------------------------------------------------

export interface RepairBriefInput {
  lineageId?: string;
  round: number;
  openBlockers: readonly CanonicalBlocker[];
  closedIds?: readonly string[];
  maxBytes?: number;
  /** Job secrets redacted from every untrusted string of the brief, on top of the process-wide ones. */
  extraSecrets?: readonly string[];
  /** GLM F3: ordinal aliases ambiguous across lineages; see `DeltaReviewPacketInput.extraAmbiguousIds`. */
  extraAmbiguousIds?: ReadonlySet<string> | readonly string[];
}

interface BlockerGroup {
  /** Raw (unclipped) invariant key: two long keys sharing a display prefix are never merged. */
  key: string;
  label: string;
  blockers: CanonicalBlocker[];
  topRank: number;
}

/** Blockers grouped by invariant key (requirement, else file, else general); groups holding critical/high findings first. */
function groupBlockers(blockers: readonly CanonicalBlocker[], secrets: readonly string[]): BlockerGroup[] {
  const groups = new Map<string, BlockerGroup>();
  for (const blocker of sortBlockers(blockers)) {
    const requirement = blocker.requirement_id?.trim();
    const file = blocker.file?.trim();
    const key = requirement ? `req:\0${requirement}` : file ? `file:\0${file}` : "general";
    const label = requirement ? `requirement ${inline(requirement, secrets)}` : file ? `file ${inline(file, secrets)}` : "general";
    const group = groups.get(key) ?? { key, label, blockers: [], topRank: rank(blocker.severity) };
    group.blockers.push(blocker);
    group.topRank = Math.min(group.topRank, rank(blocker.severity));
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.topRank - b.topRank || byCodeUnits(a.label, b.label) || byCodeUnits(a.key, b.key));
}

/**
 * Class-wide repair sweep brief for the repair worker of `round`, bounded by `maxBytes`. Open blockers come first (their detail
 * degrades, then whole groups are announced as omitted); the closed IDs not to regress get only the room the open blockers left.
 */
export function buildRepairBrief(input: RepairBriefInput): string {
  const maxBytes = Math.floor(input.maxBytes ?? DEFAULT_REPAIR_BRIEF_BYTES);
  const secrets = input.extraSecrets ?? [];
  const closed = sortedUniqueIds(input.closedIds, secrets);
  const lineage = input.lineageId ? ` of lineage ${inline(input.lineageId, secrets, MAX_LINEAGE_LABEL_BYTES)}` : "";
  const head = [
    `<repair_brief untrusted="true">`,
    `Repair brief after review round ${input.round}${lineage}: ${input.openBlockers.length} open blocker(s).`,
    "1. Fix the bug class, not just the cited line: for each group below, state the root invariant, search the repository for ALL sibling call-sites and entry points that must enforce it, and prefer ONE shared helper over N branch patches.",
    "2. Verify locally BEFORE the next review wave: run typecheck and the targeted tests, plus a negative control showing each new regression test fails without the fix.",
  ].join("\n");
  const closedLine = (list: string) => `\n3. Do not regress closed items${list}`;
  const moreClosed = (rest: number) => `(+${rest} more closed)`;
  // F11: only the constant closed-items line is held back, so the closed IDs never change the open blockers' layout.
  const emptyClosed = closedLine(".");
  const tail = "\n4. Open blockers by class:";
  const footer = "\n</repair_brief>";
  const groups = groupBlockers(input.openBlockers, secrets);
  const context: RenderContext = { secrets, ambiguousIds: ambiguousIdsOf(input.openBlockers, input.extraAmbiguousIds) };
  const omissionNote = (blockerCount: number, groupCount: number) => `\n(${blockerCount} more blocker(s) in ${groupCount} group(s) omitted for size)`;
  // Room for the omission note and the closed-items line is held back up front, so neither is ever crowded out.
  const omissionReserve = bytes(omissionNote(input.openBlockers.length, groups.length));
  let remaining = maxBytes - bytes(head) - bytes(emptyClosed) - bytes(tail) - bytes(footer) - omissionReserve;
  if (remaining < 0) throw new RangeError(`Repair brief needs more than ${maxBytes} bytes for its guidance.`);
  const parts: string[] = [];
  let omitted = false;
  for (const [index, group] of groups.entries()) {
    const heading = `\n## ${group.label}`;
    const checklist = blockerChecklist(group.blockers, remaining - bytes(heading) - 1, context);
    if (checklist === undefined) {
      const left = groups.slice(index).reduce((count, rest) => count + rest.blockers.length, 0);
      parts.push(omissionNote(left, groups.length - index));
      omitted = true;
      break;
    }
    parts.push(`${heading}\n${checklist}`);
    remaining -= bytes(heading) + 1 + bytes(checklist);
  }
  let closedText = emptyClosed;
  if (closed.length > 0) {
    const free = remaining + bytes(emptyClosed) + (omitted ? 0 : omissionReserve);
    const listed = fitIdList(closed, free - bytes(closedLine(": ")), moreClosed);
    if (listed !== undefined) closedText = closedLine(`: ${listed}`);
  }
  return `${head}${closedText}${tail}${parts.join("")}${footer}`;
}

// --- stale guidance -----------------------------------------------------------------------------------------------------

/**
 * Removes the stored round-one "report everything exhaustively" sentence from a prompt relaunched for round >= 2, so the reviewer
 * never gets contradictory round-one and delta-round instructions. Surrounding text keeps a single separating space.
 */
export function stripStaleRoundOneGuidance(prompt: string): string {
  return prompt.replace(ROUND_ONE_GUIDANCE, (match: string, offset: number, whole: string) => {
    const end = offset + match.length;
    const atLineStart = offset === 0 || whole[offset - 1] === "\n";
    const atLineEnd = end === whole.length || whole[end] === "\n" || whole[end] === "\r";
    return atLineStart || atLineEnd ? "" : " ";
  });
}
