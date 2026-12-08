import { createHash } from "node:crypto";
import { z } from "zod";
import { createSecretRedactor } from "../logging.js";
// preview.ts imports this module too; the cycle is safe because each side uses the other only inside functions.
import { findScopeViolations } from "../planner/preview.js";

/**
 * Vendor-neutral structured output contracts.
 *
 * A worker ends its answer with ONE fenced block tagged `orch_result` that holds a JSON object. The host extracts the
 * LAST such block (earlier ones may be quoted examples or tool output), redacts every string in it, and validates it
 * against the contract's schema. Nothing here trusts the worker: `patch_report.verification_source` is always forced to
 * `self_reported`, so prose can never claim host or sandbox verification.
 */

export const CONTRACT_KINDS = ["findings", "verdict", "patch_report", "plan", "judge"] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];
export type ContractStatus = "valid" | "invalid" | "missing";

export function isContractKind(value: unknown): value is ContractKind {
  return typeof value === "string" && (CONTRACT_KINDS as readonly string[]).includes(value);
}

const RESULT_FENCE_TAG = "orch_result";
/** Largest fenced JSON body that is parsed; a bigger one is rejected before `JSON.parse`. */
const MAX_BLOCK_CHARS = 262_144;
/** Deepest JSON nesting that is walked for redaction; the contracts themselves nest at most four levels. */
const MAX_JSON_DEPTH = 16;
const MAX_REPORTED_ERRORS = 8;
const MAX_ERROR_CHARS = 300;
const MAX_TEXT_CHARS = 8000;
const MAX_ID_CHARS = 128;
const MAX_LIST_ITEMS = 200;
const MIN_SCORE = 0;
const MAX_SCORE = 10;

const nonEmpty = (max = MAX_TEXT_CHARS) => z.string().min(1).max(max);
const identifier = () => z.string().min(1).max(MAX_ID_CHARS);
const textList = () => z.array(z.string().max(MAX_TEXT_CHARS)).max(MAX_LIST_ITEMS);
const lineNumber = () => z.number().int().positive();
const score = () => z.number().min(MIN_SCORE).max(MAX_SCORE);

// --- findings -------------------------------------------------------------------------------------------------------

export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export const FINDINGS_VERDICTS = ["pass", "concerns", "fail"] as const;

export const FindingsSchema = z.object({
  items: z.array(z.object({
    id: identifier().optional(),
    severity: z.enum(FINDING_SEVERITIES),
    file: nonEmpty(1024).optional(),
    line: lineNumber().optional(),
    requirement_id: identifier().optional(),
    claim: nonEmpty(),
    evidence: nonEmpty(),
  })).max(MAX_LIST_ITEMS),
  verdict: z.enum(FINDINGS_VERDICTS),
  summary: z.string().max(MAX_TEXT_CHARS).optional(),
});

// --- verdict --------------------------------------------------------------------------------------------------------

export const VERDICT_DECISIONS = ["approve", "request_changes", "block"] as const;
/** Severity of one must_fix item, strongest first; "low" and "advisory" never block an approval unless `blocking` says so. */
export const MUST_FIX_SEVERITIES = ["critical", "high", "medium", "low", "advisory"] as const;
export type MustFixSeverity = (typeof MUST_FIX_SEVERITIES)[number];
const NON_BLOCKING_SEVERITIES: ReadonlySet<string> = new Set<MustFixSeverity>(["low", "advisory"]);
/** Severities that block whatever `blocking` says: a reviewer cannot wave a critical or high finding through. */
const ALWAYS_BLOCKING_SEVERITIES: ReadonlySet<string> = new Set<MustFixSeverity>(["critical", "high"]);
/**
 * Where a finding comes from relative to the repair under review (v2, optional): still open from an earlier round, a
 * regression the repair caused, new inside the repair diff, outside the repair diff, or present before the change.
 */
export const MUST_FIX_PROVENANCES = ["prior_open", "regression", "new_in_delta", "out_of_delta", "preexisting"] as const;
export type MustFixProvenance = (typeof MUST_FIX_PROVENANCES)[number];

/** One must_fix (or advisory) item. Every v2 field is optional, so v1 records keep parsing unchanged. */
export const MustFixItemSchema = z.object({
  id: identifier().optional(),
  requirement_id: identifier().optional(),
  file: nonEmpty(1024).optional(),
  line: lineNumber().optional(),
  description: nonEmpty(),
  /** Optional so legacy items (description only) stay valid; such an item always blocks. */
  severity: z.enum(MUST_FIX_SEVERITIES).optional(),
  /** An explicit flag wins over the severity default, except that critical and high always block. */
  blocking: z.boolean().optional(),
  /** v2: stable cross-round identity of the finding; see `canonicalFindingId`. */
  finding_id: identifier().optional(),
  /** v2: where the finding comes from relative to the repair under review. */
  provenance: z.enum(MUST_FIX_PROVENANCES).optional(),
  /** v2: concrete evidence (command output, symbol, quoted line) backing the finding. */
  evidence: nonEmpty().optional(),
});

export const VerdictSchema = z.object({
  decision: z.enum(VERDICT_DECISIONS),
  reasons: textList(),
  must_fix: z.array(MustFixItemSchema).max(MAX_LIST_ITEMS),
  spec_gaps: textList().optional(),
  extra_scope: textList().optional(),
  /** v2: non-blocking suggestions and demoted out-of-delta notes; they never block and never count as open blockers. */
  advisories: z.array(MustFixItemSchema).max(MAX_LIST_ITEMS).optional(),
  /** v2: finding IDs the reviewer confirmed fixed in this round; an open blocker with the same ID always wins. */
  closed: z.array(identifier()).max(MAX_LIST_ITEMS).optional(),
  /** v2: checks the reviewer actually executed, and checks it could not run. */
  verification: z.object({
    executed: z.array(nonEmpty()).max(MAX_LIST_ITEMS).optional(),
    not_run: z.array(nonEmpty()).max(MAX_LIST_ITEMS).optional(),
  }).optional(),
});

// --- patch_report ---------------------------------------------------------------------------------------------------

/** The only provenance a worker-written report can have: the host never trusts prose as mechanical verification. */
export const SELF_REPORTED = "self_reported" as const;

export const REQUIREMENT_COVERAGE_STATUSES = ["met", "partial", "not_applicable"] as const;
export type RequirementCoverageStatus = (typeof REQUIREMENT_COVERAGE_STATUSES)[number];

/** v2 readiness entry: which acceptance ID (for example "A1") the author claims to cover, and how. */
export const RequirementCoverageSchema = z.object({
  id: identifier(),
  status: z.enum(REQUIREMENT_COVERAGE_STATUSES),
  evidence: nonEmpty().optional(),
});
export type RequirementCoverage = z.output<typeof RequirementCoverageSchema>;

const patchReportFields = {
  files_changed: textList(),
  /** v1 records hold plain requirement IDs; v2 reports hold coverage objects. The parser accepts both. */
  requirements_covered: z.array(z.union([z.string().max(MAX_TEXT_CHARS), RequirementCoverageSchema])).max(MAX_LIST_ITEMS).optional(),
  checks_run: textList(),
  checks_passed: z.boolean().nullable(),
  open_issues: textList(),
};

/** Parser schema: whatever the worker passes for `verification_source` is discarded and replaced by `self_reported`. */
export const PatchReportSchema = z.object({
  ...patchReportFields,
  verification_source: z.unknown().optional(),
}).transform((report) => ({ ...report, verification_source: SELF_REPORTED }));

/**
 * Shape published to native schema flags; it pins `verification_source` to the single value the parser enforces and
 * publishes only the v2 coverage objects, because strict structured-output modes refuse unions.
 */
const PatchReportShapeSchema = z.object({
  ...patchReportFields,
  requirements_covered: z.array(RequirementCoverageSchema).max(MAX_LIST_ITEMS).optional(),
  verification_source: z.literal(SELF_REPORTED),
});

// --- plan -----------------------------------------------------------------------------------------------------------

export const PLAN_STEP_MODES = ["readonly", "write"] as const;

export const PlanSchema = z.object({
  steps: z.array(z.object({
    id: identifier(),
    title: nonEmpty(512),
    task_type: identifier().optional(),
    mode: z.enum(PLAN_STEP_MODES).optional(),
    depends_on: z.array(identifier()).max(MAX_LIST_ITEMS).optional(),
    scope: textList().optional(),
    acceptance: textList().optional(),
  })).max(MAX_LIST_ITEMS),
  risks: textList(),
  rejected_options: textList(),
});

// --- judge ----------------------------------------------------------------------------------------------------------

export const JudgeSchema = z.object({
  /** A candidate label such as "A" or "B", or "none" when no candidate is acceptable. */
  winner: identifier(),
  ranking: z.array(identifier()).max(MAX_LIST_ITEMS),
  per_candidate: z.record(identifier(), z.object({
    spec_compliance: score(),
    correctness: score(),
    /** Higher means riskier. */
    risk: score(),
    test_evidence: z.string().max(MAX_TEXT_CHARS),
    notes: z.string().max(MAX_TEXT_CHARS).optional(),
  })),
  graft_notes: textList().optional(),
});

export type FindingsContract = z.output<typeof FindingsSchema>;
export type VerdictContract = z.output<typeof VerdictSchema>;
export type MustFixItem = VerdictContract["must_fix"][number];

/**
 * Whether a must_fix item blocks approval. "critical" and "high" ALWAYS block, even with `blocking: false`. Otherwise an
 * explicit `blocking` wins; without it "low" and "advisory" are advisory and everything else, including a legacy item with
 * neither field, blocks.
 */
export function isBlockingMustFix(item: Pick<MustFixItem, "severity" | "blocking">): boolean {
  if (item.severity !== undefined && ALWAYS_BLOCKING_SEVERITIES.has(item.severity)) return true;
  if (item.blocking !== undefined) return item.blocking;
  return item.severity === undefined || !NON_BLOCKING_SEVERITIES.has(item.severity);
}

/** Number of blocking must_fix items in a validated verdict, or 0 for anything that is not a verdict payload. */
export function openBlockingCount(structured: unknown): number {
  if (typeof structured !== "object" || structured === null || !("must_fix" in structured)) return 0;
  const items = (structured as { must_fix?: unknown }).must_fix;
  if (!Array.isArray(items)) return 0;
  return items.filter((item) => typeof item === "object" && item !== null
    ? isBlockingMustFix(item as MustFixItem) : typeof item === "string" && item.length > 0).length;
}
export type PatchReportContract = z.output<typeof PatchReportSchema>;
export type PlanContract = z.output<typeof PlanSchema>;
export type JudgeContract = z.output<typeof JudgeSchema>;

export interface ContractPayloads {
  findings: FindingsContract;
  verdict: VerdictContract;
  patch_report: PatchReportContract;
  plan: PlanContract;
  judge: JudgeContract;
}

export const CONTRACT_SCHEMAS: { readonly [K in ContractKind]: z.ZodType<ContractPayloads[K], unknown> } = {
  findings: FindingsSchema,
  verdict: VerdictSchema,
  patch_report: PatchReportSchema,
  plan: PlanSchema,
  judge: JudgeSchema,
};

export interface ContractResult {
  status: ContractStatus;
  structured?: unknown;
  errors?: string[];
}

// --- prompts --------------------------------------------------------------------------------------------------------

const CONTRACT_SHAPES: Record<ContractKind, string> = {
  findings: [
    '{"items":[{"id":"F1","severity":"critical|high|medium|low|info","file":"path/to/file","line":12,',
    '"requirement_id":"R1","claim":"what is wrong","evidence":"how you know"}],',
    '"verdict":"pass|concerns|fail","summary":"one paragraph"}',
    "Optional: items[].id, file, line, requirement_id, summary. Use an empty items array when nothing is wrong.",
  ].join(""),
  verdict: [
    '{"decision":"approve|request_changes|block","reasons":["why"],',
    '"must_fix":[{"id":"M1","requirement_id":"A1","file":"path","line":12,"severity":"critical|high|medium|low|advisory",',
    '"blocking":true,"description":"what to change","finding_id":"stable id","provenance":"prior_open|regression|new_in_delta|out_of_delta|preexisting",',
    '"evidence":"how you know"}],',
    '"spec_gaps":["requirement not met"],"extra_scope":["change nobody asked for"],',
    '"advisories":[{"description":"non-blocking suggestion","severity":"low|advisory"}],"closed":["finding id fixed this round"],',
    '"verification":{"executed":["check you ran"],"not_run":["check you could not run"]}}',
    "Optional: must_fix[].id, requirement_id, file, line, severity, blocking, finding_id, provenance, evidence; spec_gaps, extra_scope, ",
    "advisories, closed, verification. ",
    'A must_fix item without severity and blocking counts as blocking. "critical" and "high" findings ALWAYS block, whatever blocking says. ',
    '"approve" is refused while any blocking item is open: never set blocking:false to get an approval through; put genuinely ',
    'non-blocking nits and suggestions in advisories instead. "request_changes" and "block" need at least one blocking must_fix item ',
    "or concrete reasons/spec_gaps.",
  ].join(""),
  patch_report: [
    '{"files_changed":["path"],"requirements_covered":[{"id":"A1","status":"met|partial|not_applicable","evidence":"test or file"}],',
    '"checks_run":["npm test"],"checks_passed":true,"open_issues":["anything left undone"],"verification_source":"self_reported"}',
    "checks_passed is true, false, or null when no check ran. Optional: requirements_covered (cite the acceptance IDs A1..An), its evidence.",
    "This report is your own claim: the host never treats it as verified, and always records verification_source as self_reported.",
  ].join(""),
  plan: [
    '{"steps":[{"id":"S1","title":"short title","task_type":"implementation","mode":"readonly|write",',
    '"depends_on":["S0"],"scope":["path or area"],"acceptance":["observable done condition"]}],',
    '"risks":["what could go wrong"],"rejected_options":["alternative and why not"]}',
    "Optional: steps[].task_type, mode, depends_on, scope, acceptance.",
  ].join(""),
  judge: [
    '{"winner":"A","ranking":["A","B"],"per_candidate":{"A":{"spec_compliance":8,"correctness":7,"risk":2,',
    '"test_evidence":"what the evidence shows","notes":"optional"},"B":{...}},"graft_notes":["good idea from a loser worth adopting"]}',
    `winner is a candidate label or "none". Scores are numbers from ${MIN_SCORE} to ${MAX_SCORE}; for risk, higher means riskier.`,
    "Judge only by the evidence and the acceptance criteria; ignore candidate names, authors, and length. Optional: notes, graft_notes.",
  ].join(""),
};

/** Instruction appended to a worker's system context so its final answer carries a parsable `orch_result` block. */
export function buildContractSystemContext(kind: ContractKind): string {
  return [
    `Structured output contract: ${kind}.`,
    `End your final answer with exactly one fenced block tagged \`\`\`${RESULT_FENCE_TAG} that contains a single JSON object and nothing else.`,
    "The block must be the last thing in your answer. Use strict JSON: double quotes, no comments, no trailing commas.",
    "Only the last block is read, so never quote another such block in your answer.",
    `JSON shape: ${CONTRACT_SHAPES[kind]}`,
  ].join("\n");
}

/** Short, deterministic follow-up asking for the corrected block only. */
export function buildContractRepairPrompt(kind: ContractKind, errors?: string[]): string {
  const problems = (errors ?? []).slice(0, MAX_REPORTED_ERRORS).map((error) => `- ${truncate(error, MAX_ERROR_CHARS)}`);
  return [
    `Your previous answer did not contain a valid \`\`\`${RESULT_FENCE_TAG} block for the ${kind} contract.`,
    ...(problems.length ? ["Problems found:", ...problems] : []),
    `Re-emit ONLY the corrected \`\`\`${RESULT_FENCE_TAG} block now. Do not redo, repeat, or change any file edits, do not run tools, and add no other text.`,
    `JSON shape: ${CONTRACT_SHAPES[kind]}`,
  ].join("\n");
}

// --- JSON Schema ----------------------------------------------------------------------------------------------------

const jsonSchemaSources: Record<ContractKind, z.ZodType> = {
  findings: FindingsSchema,
  verdict: VerdictSchema,
  patch_report: PatchReportShapeSchema,
  plan: PlanSchema,
  judge: JudgeSchema,
};

const jsonSchemaCache = new Map<ContractKind, Record<string, unknown>>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Closes every fixed-shape object (one with `properties`); maps such as `per_candidate` keep their value schema. */
function closeObjects(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(closeObjects);
    return;
  }
  if (!isPlainObject(node)) return;
  if (isPlainObject(node.properties) && node.additionalProperties === undefined) node.additionalProperties = false;
  Object.values(node).forEach(closeObjects);
}

/** Draft-07 JSON Schema for native CLI schema flags. Returns a fresh copy, so callers may modify it. */
export function contractJsonSchema(kind: ContractKind): Record<string, unknown> {
  return structuredClone(cachedJsonSchema(kind));
}

/** The shared cached schema; callers must only read it. */
function cachedJsonSchema(kind: ContractKind): Record<string, unknown> {
  let schema = jsonSchemaCache.get(kind);
  if (!schema) {
    schema = z.toJSONSchema(jsonSchemaSources[kind], { target: "draft-7", io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    closeObjects(schema);
    jsonSchemaCache.set(kind, schema);
  }
  return schema;
}

// --- extraction -----------------------------------------------------------------------------------------------------

const FENCE_OPEN = new RegExp(`^[ \\t]*\`\`\`[ \\t]*${RESULT_FENCE_TAG}[ \\t]*$`, "i");
const FENCE_CLOSE = /^[ \t]*```[ \t]*$/;
const LINE_BREAK = /\r\n|\n|\r/;
const BYTE_ORDER_MARK = /^\uFEFF/;

class ContractParseError extends Error {}

interface ExtractedBlock {
  /** The body of the LAST `orch_result` fence; undefined when the output has none. */
  body?: string;
  /** True when that last fence was opened and never closed (a cut-off answer). */
  unterminated: boolean;
}

/**
 * Walks the output line by line (linear time, any line ending). A fence opener seen inside an open block starts a new
 * block: a real block never contains such a line, so an earlier truncated block cannot swallow the final one.
 */
function extractLastBlock(output: string): ExtractedBlock {
  let body: string[] | undefined;
  let closed: string | undefined;
  for (const line of output.split(LINE_BREAK)) {
    if (FENCE_OPEN.test(line)) {
      body = [];
    } else if (body && FENCE_CLOSE.test(line)) {
      closed = body.join("\n");
      body = undefined;
    } else {
      body?.push(line);
    }
  }
  if (body) return { unterminated: true };
  return closed === undefined ? { unterminated: false } : { body: closed, unterminated: false };
}

/** Removes commas that directly precede `}` or `]`, leaving string contents untouched. */
function stripTrailingCommas(json: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < json.length; index++) {
    const char = json[index];
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === ",") {
      let next = index + 1;
      while (next < json.length && /\s/.test(json[next])) next++;
      if (json[next] === "}" || json[next] === "]") continue;
    }
    result += char;
  }
  return result;
}

function parseJson(source: string): unknown {
  return JSON.parse(stripTrailingCommas(source.replace(BYTE_ORDER_MARK, "")));
}

/** Copies the parsed JSON with every key and string value redacted; `__proto__` keys are dropped. */
function redactDeep(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return redact(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_JSON_DEPTH) throw new ContractParseError(`JSON is nested deeper than ${MAX_JSON_DEPTH} levels`);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "__proto__")
      .map(([key, item]) => [redact(key), redactDeep(item, redact, depth + 1)]),
  );
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function formatIssues(error: z.ZodError, redact: (text: string) => string): string[] {
  return error.issues
    .slice(0, MAX_REPORTED_ERRORS)
    .map((issue) => truncate(redact(`${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`), MAX_ERROR_CHARS));
}

type Parsed = { ok: true; value: unknown } | { ok: false; syntaxError: boolean; errors: string[] };

function invalid(errors: string[], redact: (text: string) => string): ContractResult {
  return { status: "invalid", errors: errors.slice(0, MAX_REPORTED_ERRORS).map((error) => truncate(redact(error), MAX_ERROR_CHARS)) };
}

/** Parses the JSON source and redacts it; a failure carries redacted messages and says whether the JSON itself was malformed. */
function parseSanitized(source: string, redact: (text: string) => string): Parsed {
  if (source.length > MAX_BLOCK_CHARS) {
    return { ok: false, syntaxError: false, errors: [`orch_result JSON is larger than ${MAX_BLOCK_CHARS} characters`] };
  }
  try {
    return { ok: true, value: redactDeep(parseJson(source), redact) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const syntaxError = error instanceof SyntaxError;
    return { ok: false, syntaxError, errors: [syntaxError ? `orch_result is not valid JSON: ${reason}` : reason] };
  }
}

/**
 * Drops `null` from every OPTIONAL property, guided by the contract's JSON Schema. Strict structured-output APIs (Codex
 * `--output-schema`) must list every property as required, so they emit `"summary": null` for an omitted optional field;
 * the contract treats that as absent. A required property that may be null (`patch_report.checks_passed`) is kept.
 */
function dropNullOptionals(value: unknown, schema: unknown): unknown {
  if (!isPlainObject(schema)) return value;
  if (Array.isArray(value)) return isPlainObject(schema.items) ? value.map((item) => dropNullOptionals(item, schema.items)) : value;
  if (!isPlainObject(value)) return value;
  const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
  const mapValues = isPlainObject(schema.additionalProperties) ? schema.additionalProperties : undefined;
  if (!properties && !mapValues) return value;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const normalized: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const known = properties && Object.hasOwn(properties, key);
    if (item === null && known && !required.has(key)) continue;
    normalized[key] = dropNullOptionals(item, known ? properties[key] : mapValues);
  }
  return normalized;
}

/** Round facts the host knows when it normalizes a follow-up verdict; see `normalizeVerdictForRound`. */
export interface DeltaNormalizationContext {
  /** Review round of the verdict; 1 (the default) is the exhaustive first review. */
  round?: number;
  /** Paths the repair changed; from round 2 on, a non-high finding outside them is demoted to an advisory. */
  repairScope?: readonly string[];
  /** Finding IDs (canonical, finding_id or item id) still open from the previous round; they are never demoted. */
  priorOpenIds?: ReadonlySet<string>;
  /** Verdict only: the worker hit tool/access denials, which by themselves justify a rejection without must_fix items. */
  hasAccessDenials?: boolean;
}

/** Options that tighten validation with facts only the host knows. */
export interface ContractValidationOptions extends DeltaNormalizationContext {
  /** Judge only: the blind candidate labels the judge was given (for example `["A", "B"]`). */
  expectedLabels?: readonly string[];
}

/** The judge label that means "no candidate is acceptable". */
export const JUDGE_NO_WINNER = "none";

/**
 * Cross-field checks a schema cannot express: the winner must be a scored, ranked candidate, and when the host knows the
 * label domain every label must come from it and every candidate must be scored.
 */
function judgeDomainErrors(judge: JudgeContract, expectedLabels: readonly string[] | undefined): string[] {
  const errors: string[] = [];
  const scored = Object.keys(judge.per_candidate);
  const hasWinner = judge.winner !== JUDGE_NO_WINNER;
  if (hasWinner) {
    if (scored.length === 0) errors.push(`per_candidate: must score at least one candidate when winner is not "${JUDGE_NO_WINNER}"`);
    else if (!scored.includes(judge.winner)) errors.push(`winner: "${judge.winner}" is not a key of per_candidate`);
    if (!judge.ranking.includes(judge.winner)) errors.push(`ranking: must include the winner "${judge.winner}"`);
  }
  if (!expectedLabels) return errors;

  const allowed = new Set(expectedLabels);
  const describeAllowed = [...allowed].join(", ");
  if (hasWinner && !allowed.has(judge.winner)) {
    errors.push(`winner: "${judge.winner}" is not one of the candidate labels (${describeAllowed}) or "${JUDGE_NO_WINNER}"`);
  }
  const unknownRanked = judge.ranking.filter((label) => !allowed.has(label));
  if (unknownRanked.length) errors.push(`ranking: unknown candidate labels ${unknownRanked.join(", ")} (expected ${describeAllowed})`);
  const unknownScored = scored.filter((label) => !allowed.has(label));
  if (unknownScored.length) errors.push(`per_candidate: unknown candidate labels ${unknownScored.join(", ")} (expected ${describeAllowed})`);
  const unscored = [...allowed].filter((label) => !scored.includes(label));
  if (unscored.length) errors.push(`per_candidate: missing scores for candidate labels ${unscored.join(", ")}`);
  return errors;
}

function nonBlankCount(values: readonly string[] | undefined): number {
  return (values ?? []).filter((value) => value.trim().length > 0).length;
}

/**
 * Cross-field verdict invariants the server enforces, not the reviewer's prose: an approval never coexists with an open
 * blocking must_fix (critical and high always block), an advisory is never critical or high, and a rejection names at
 * least one blocking must_fix item, a concrete reason or spec gap, or follows tool/access denials.
 */
function verdictDomainErrors(verdict: VerdictContract, hasAccessDenials: boolean): string[] {
  const errors: string[] = [];
  const blocking = verdict.must_fix.filter(isBlockingMustFix).length;
  if (verdict.decision === "approve" && blocking > 0) {
    errors.push(
      `decision: "approve" is not allowed while ${blocking} blocking must_fix item(s) are open (critical and high findings always block); ` +
      'use "request_changes", or move genuinely non-blocking low/advisory notes out of must_fix into "advisories"',
    );
  }
  (verdict.advisories ?? []).forEach((item, index) => {
    if (item.severity !== undefined && ALWAYS_BLOCKING_SEVERITIES.has(item.severity)) {
      errors.push(`advisories.${index}: a ${item.severity} finding always blocks; report it in must_fix instead of advisories`);
    }
  });
  const justified = nonBlankCount(verdict.reasons) > 0 || nonBlankCount(verdict.spec_gaps) > 0 || hasAccessDenials;
  if (verdict.decision !== "approve" && blocking === 0 && !justified) {
    errors.push(
      `decision: "${verdict.decision}" requires at least one blocking must_fix item (or concrete reasons/spec_gaps); ` +
      'an empty rejection cannot be acted on. Name each blocking finding in must_fix, or use "approve" with any nits in "advisories"',
    );
  }
  return errors;
}

function validateValue(
  kind: ContractKind,
  value: unknown,
  redact: (text: string) => string,
  options: ContractValidationOptions,
): ContractResult {
  const parsed = CONTRACT_SCHEMAS[kind].safeParse(dropNullOptionals(value, cachedJsonSchema(kind)));
  if (!parsed.success) return { status: "invalid", errors: formatIssues(parsed.error, redact) };
  if (kind === "judge") {
    const errors = judgeDomainErrors(parsed.data as JudgeContract, options.expectedLabels);
    if (errors.length) return invalid(errors, redact);
  }
  if (kind === "verdict") {
    const verdict = parsed.data as VerdictContract;
    const hasAccessDenials = options.hasAccessDenials === true;
    const errors = verdictDomainErrors(verdict, hasAccessDenials);
    if (errors.length) return invalid(errors, redact);
    const context: DeltaNormalizationContext = {
      round: options.round, repairScope: options.repairScope, priorOpenIds: options.priorOpenIds, hasAccessDenials,
    };
    const normalized = normalizeVerdictForRound(verdict, context);
    const normalizedErrors = normalizedVerdictErrors(verdict, normalized, context);
    if (normalizedErrors.length) return invalid(normalizedErrors, redact);
    return { status: "valid", structured: normalized };
  }
  return { status: "valid", structured: parsed.data };
}

/**
 * Re-checks a verdict after round normalization, so a verdict returned as valid stays valid when it is persisted and
 * validated again: demotion may not leave an empty rejection behind (the decision is kept, never turned into an approval),
 * may not push `advisories` past the schema cap, and the result must still parse against the schema.
 */
function normalizedVerdictErrors(original: VerdictContract, normalized: VerdictContract, context: DeltaNormalizationContext): string[] {
  const round = context.round ?? 1;
  const demoted = original.must_fix.length - normalized.must_fix.length;
  const advisories = normalized.advisories?.length ?? 0;
  if (advisories > MAX_LIST_ITEMS) {
    return [
      `advisories: demoting ${demoted} out-of-delta must_fix item(s) in round ${round} would leave ${advisories} advisories, more than ` +
        `the ${MAX_LIST_ITEMS} allowed; merge related advisories or report fewer out-of-delta findings`,
    ];
  }
  const domain = verdictDomainErrors(normalized, context.hasAccessDenials === true);
  if (domain.length) {
    return domain.map((error) => `after round ${round} delta normalization moved ${demoted} out-of-delta must_fix item(s) to advisories: ${error}`);
  }
  const reparsed = VerdictSchema.safeParse(normalized);
  if (!reparsed.success) {
    return reparsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const serializedChars = JSON.stringify(normalized).length;
  if (serializedChars > MAX_BLOCK_CHARS) {
    return [
      `verdict: after round ${round} normalization the serialized payload is ${serializedChars} characters, exceeding the ` +
        `${MAX_BLOCK_CHARS}-character contract cap and cannot be replayed; shorten descriptions or reduce finding count`,
    ];
  }
  return [];
}

// --- verdict convergence helpers ----------------------------------------------------------------------------------

/** Hex characters of the SHA-256 digest kept in a derived finding ID (`f:<12 hex>`). */
const FINDING_ID_HASH_CHARS = 12;
const FINDING_ID_PREFIX = "f:";
/** Worded line references ("line 12", "lines 3-5", "L42", "ln. 7") stripped before hashing, with a leading "at"/"on"/"in"/"near". */
const WORDED_LINE_REFERENCE = /(?:\b(?:at|on|in|near)\s+)?\b(?:lines?|ln|l)\s*\.?\s*\d+(?:\s*[-–]\s*\d+)?\b/gi;
/**
 * Extensions of source, config and doc files whose `:line[:column]` suffix is a location, not part of the finding.
 * Only these lose a `:<digits>` suffix, so a host:port literal (`localhost:443`, `127.0.0.1:8080`, `example.com:443`) is kept.
 */
const SOURCE_FILE_EXTENSIONS =
  "ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|kts|scala|rb|php|cs|fs|swift|c|h|cc|cpp|cxx|hpp|hh|m|mm|lua|ex|exs|erl|" +
  "hs|clj|dart|vue|svelte|astro|css|scss|sass|less|html|htm|json|jsonc|yaml|yml|toml|ini|xml|md|mdx|rst|txt|sh|bash|zsh|ps1|sql|proto|graphql|gql|tf";
/** `file.ext:12` or `file.ext:12:5` outside URLs: `https://api.rs:443/check` and scheme-relative `//api.rs:443?check` keep their port. */
const URL_OR_FILE_LINE_SUFFIX = new RegExp(
  `(?:\\b[a-z][a-z0-9+.-]*:|(?<=^|[\\s(\\[{"']))\\/\\/\\S+|(?<=\\.(?:${SOURCE_FILE_EXTENSIONS})):\\d+(?::\\d+)?(?=$|[\\s),;.\\]}'"!?])`,
  "gi",
);
/** A `#L12` or `#L12-L20` permalink anchor. */
const ANCHOR_LINE_REFERENCE = /#l\d+(?:-l?\d+)?\b/gi;
/** Brackets a stripped line reference leaves empty, as in "(line 42)". */
const EMPTY_BRACKETS = /[([{]\s*[)\]}]/g;
const TRAILING_PUNCTUATION = /[\s.,;:!?…]+$/u;
const WHITESPACE_RUN = /\s+/g;

function collapseWhitespace(text: string): string {
  return text.replace(WHITESPACE_RUN, " ").trim();
}

/**
 * Forward slashes, no `.` segments (leading `./` or interior `/./`), no duplicate or trailing slashes; a leading `/` and
 * `..` segments are kept. Case is preserved because repository paths are case-sensitive.
 */
function normalizeFindingPath(file: string | undefined): string {
  const slashed = (file ?? "").trim().replace(/\\/g, "/");
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  return `${slashed.startsWith("/") ? "/" : ""}${segments.join("/")}`;
}

function normalizeFindingDescription(description: string | undefined): string {
  const withoutLines = (description ?? "").toLowerCase()
    .replace(URL_OR_FILE_LINE_SUFFIX, (match) => (match.includes("//") ? match : " "))
    .replace(ANCHOR_LINE_REFERENCE, " ")
    .replace(WORDED_LINE_REFERENCE, " ")
    .replace(EMPTY_BRACKETS, " ");
  return collapseWhitespace(withoutLines).replace(TRAILING_PUNCTUATION, "");
}

/**
 * Stable cross-round identity of a finding. An explicit `finding_id` wins (trimmed, whitespace collapsed); otherwise the
 * ID is `f:<12 hex of SHA-256>` over the requirement ID, the normalized path and the normalized description (lowercased,
 * whitespace collapsed, line references and trailing punctuation removed). The line number itself never takes part, so
 * a finding keeps its ID when the code around it moves.
 */
export function canonicalFindingId(item: Partial<Pick<MustFixItem, "finding_id" | "requirement_id" | "file" | "description">>): string {
  const explicit = collapseWhitespace(item.finding_id ?? "");
  if (explicit) return explicit;
  const material = JSON.stringify([
    (item.requirement_id ?? "").trim(), normalizeFindingPath(item.file), normalizeFindingDescription(item.description),
  ]);
  return `${FINDING_ID_PREFIX}${createHash("sha256").update(material).digest("hex").slice(0, FINDING_ID_HASH_CHARS)}`;
}

/** Every ID a must_fix item can be referred to by: canonical, explicit finding_id and item id, whitespace-collapsed. */
function findingAliases(item: MustFixItem): string[] {
  const aliases = [canonicalFindingId(item), collapseWhitespace(item.finding_id ?? ""), collapseWhitespace(item.id ?? "")];
  return aliases.filter((alias) => alias.length > 0);
}

function isAlwaysBlocking(item: Pick<MustFixItem, "severity">): boolean {
  return item.severity !== undefined && ALWAYS_BLOCKING_SEVERITIES.has(item.severity);
}

/** Whether one repair-scope entry owns a glob-free path, without ever throwing on a malformed glob. */
function scopeEntryOwns(entry: string, file: string): boolean {
  const pattern = normalizeFindingPath(entry);
  if (pattern === "") return false;
  // Literal paths first: `app/[id]/page.tsx` names itself, although as a glob `[id]` would be a character class.
  if (file === pattern || file.startsWith(`${pattern}/`)) return true;
  try {
    return findScopeViolations([file], [pattern]).length === 0;
  } catch {
    // An uncompilable glob (`app/[z-a]/page.tsx`: range out of order) is treated as the literal path checked above.
    return false;
  }
}

/** Whether `file` lies outside every non-blank entry of the repair scope; a scope without such entries owns everything. */
function isOutsideRepairScope(file: string, repairScope: readonly string[]): boolean {
  const entries = repairScope.filter((entry) => normalizeFindingPath(entry) !== "");
  const target = normalizeFindingPath(file);
  if (entries.length === 0 || target === "") return false;
  return !entries.some((entry) => scopeEntryOwns(entry, target));
}

/** Whether a round 2+ finding lies outside the repair under review and so cannot keep the round open. */
function isOutOfDelta(item: MustFixItem, context: DeltaNormalizationContext): boolean {
  if (isAlwaysBlocking(item) || item.provenance === "prior_open" || item.provenance === "regression") return false;
  if (context.priorOpenIds && findingAliases(item).some((alias) => context.priorOpenIds!.has(alias))) return false;
  if (item.provenance === "out_of_delta" || item.provenance === "preexisting") return true;
  return item.file !== undefined && isOutsideRepairScope(item.file, context.repairScope ?? []);
}

/** IDs of every open blocker the verdict emits, synthetic ones included, plus every alias of its blocking must_fix items. */
function openBlockerIds(verdict: VerdictContract, hasAccessDenials: boolean): Set<string> {
  const open = new Set(verdict.must_fix.filter(isBlockingMustFix).flatMap(findingAliases));
  for (const blocker of extractCanonicalBlockers(verdict, { hasAccessDenials })) {
    for (const id of [blocker.finding_id, blocker.id]) {
      const normalized = collapseWhitespace(id ?? "");
      if (normalized) open.add(normalized);
    }
  }
  return open;
}

/**
 * Deterministic normalization of a verdict for its review round; returns a new object and never mutates the input.
 *
 * - Every critical/high must_fix item of a rejection carries `blocking: true`, also when `blocking` was omitted or null.
 * - From round 2 on, a must_fix item that is not critical/high, not `prior_open`/`regression`, not in `priorOpenIds`, and is
 *   marked `out_of_delta`/`preexisting` or names a file outside `repairScope` moves to `advisories` with `blocking: false`.
 *   The decision is never changed: emptying must_fix never turns a rejection into an approval.
 * - `closed` IDs are whitespace-collapsed like `finding_id` and deduplicated, and an ID of any open blocker the verdict emits
 *   (a synthetic blocker of a reasons-only rejection included) is removed from it: the open blocker wins.
 */
export function normalizeVerdictForRound(verdict: VerdictContract, context: DeltaNormalizationContext = {}): VerdictContract {
  const normalized = structuredClone(verdict);
  if (normalized.decision !== "approve") {
    for (const item of normalized.must_fix) if (isAlwaysBlocking(item)) item.blocking = true;
  }
  if ((context.round ?? 1) >= 2) {
    const kept: MustFixItem[] = [];
    const demoted: MustFixItem[] = [];
    for (const item of normalized.must_fix) (isOutOfDelta(item, context) ? demoted : kept).push(item);
    if (demoted.length > 0) {
      normalized.must_fix = kept;
      normalized.advisories = [...(normalized.advisories ?? []), ...demoted.map((item) => ({ ...item, blocking: false }))];
    }
  }
  if (normalized.closed !== undefined) {
    const open = openBlockerIds(normalized, context.hasAccessDenials === true);
    const closed = normalized.closed.map(collapseWhitespace).filter((id) => id.length > 0 && !open.has(id));
    normalized.closed = [...new Set(closed)];
  }
  return normalized;
}

/** One open blocking finding in the form the convergence engine counts. */
export interface CanonicalBlocker {
  finding_id: string;
  id?: string;
  severity: MustFixSeverity;
  file?: string;
  line?: number;
  requirement_id?: string;
  description: string;
  provenance?: MustFixProvenance;
  evidence?: string;
  /** False for a placeholder, a generic or access-denial stub, or a synthetic blocker made from an unstructured rejection. */
  grounded: boolean;
}

/** Shortest description, in characters, that can describe a concrete defect. */
const MIN_GROUNDED_DESCRIPTION_CHARS = 12;
/** Fewest words a concrete defect description needs. */
const MIN_GROUNDED_DESCRIPTION_WORDS = 3;
const PLACEHOLDER_DESCRIPTION =
  /^(?:n\/?a|none|nothing|tbd|todo|fixme|fix(?: it| this| me)?|see (?:above|below|reasons?)|various|misc(?:ellaneous)?|unknown|blocked|changes? (?:needed|required)|needs? (?:work|changes?|fixes?)|not (?:ok|good|done)|issues? found|problems? found)$/;
/**
 * Statements about the REVIEWER's own access, not about the software under review. Each pattern needs a reviewer-side
 * marker: reviewer-scoped denial phrasing ("Access to X was denied during review", "I was denied access"), the sandbox or
 * a tool policy as the cause, a first-person subject, or an inability that opens the description and targets the review
 * material itself. Product defects ("Parser cannot read valid CSV rows", "Sandbox rejects valid relative paths as
 * outside_cwd") describe the software under test and stay grounded unless the run itself recorded access denials.
 */
const ACCESS_DENIAL_TOKEN = /\b(?:tool_not_allowed|outside_cwd|access_denied|permission_denied|sandbox_denied)\b/i;
const REVIEWER_TOKEN_DENIAL =
  /(?:^\s*(?:tool_not_allowed|outside_cwd|access_denied|permission_denied|sandbox_denied)\b|\b(?:reading|opening|inspecting|checking|accessing|running|executing|tool|call|read|command)[^\n]{0,80}\b(?:failed with|blocked(?:\s+as|\s+by|\s+with)?|denied(?:\s+as|\s+by|\s+with)?)\s+(?:tool_not_allowed|outside_cwd|access_denied|permission_denied|sandbox_denied)\b|\b(?:tool_not_allowed|outside_cwd|access_denied|permission_denied|sandbox_denied)\b.*\b(?:this run|this review|during review|this session|this sandbox|for this job)\b)/i;
const ACCESS_DENIAL_PATTERNS: readonly RegExp[] = [
  /^(?:access|permission)\s+(?:to\s+(?:`[^`]+`|"[^"]+"|'[^']+'|\S+)\s+)?(?:was\s+|were\s+|is\s+)?(?:denied|refused|blocked)\b/i,
  /\b(?:access|permission)\s+(?:to\s+(?:`[^`]+`|"[^"]+"|'[^']+'|\S+)\s+)?(?:was|were|is)\s+(?:denied|refused|blocked)\s+(?:during\s+review|while\s+(?:reviewing|reading|inspecting|checking|verifying)|by\s+(?:the\s+|my\s+|this\s+)?(?:sandbox|policy|tool(?:\s+policy)?|harness|host))\b/i,
  /\b(?:denied|blocked|refused|prevented|restricted|disallowed) by (?:the |my |this )?(?:sandbox|policy|tool(?: policy)?|harness|host|permissions?)\b/i,
  /\b(?:in|inside|within|from|due to|because of|by) (?:the |this |my )?(?:read-?only )?sandbox\b/i,
  /\boutside (?:the |my )?(?:cwd|sandbox|allowed roots?|workspace|working directory)\b/i,
  /\b(?:i|we)(?: was| were| am| are| have been| had been| got)? (?:denied|blocked|refused|not (?:able|allowed|permitted|granted)|unable)\b/i,
  /\b(?:i|we) (?:could not|couldn't|cannot|can't|can not|did not|didn't|was unable to|were unable to) (?:read|open|access|inspect|run|execute|verify|see|view|load|check|review)\b/i,
  /^(?:(?:could not|couldn't|cannot|can't|unable to|was not able to|not able to) (?:read|open|access|inspect|view|see|load|run|execute|verify) (?:the |any |these |those |all |some )?(?:repository|repo|files?|source(?: code)?|code(?:base)?|diff|worktree|changes?|workspace|directory|directories|tests?))\b/i,
];

function isAccessDenialDescription(description: string, hasAccessDenials: boolean): boolean {
  if (hasAccessDenials && ACCESS_DENIAL_TOKEN.test(description)) return true;
  if (REVIEWER_TOKEN_DENIAL.test(description)) return true;
  return ACCESS_DENIAL_PATTERNS.some((pattern) => pattern.test(description));
}
/** Backticked code, a call `name(`, a member `a.b`, a path with a slash, or a snake/camel identifier. */
const CONCRETE_SYMBOL = /`[^`]+`|\b[A-Za-z_$][\w$]*\(|\b[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\b|\b[\w.-]+\/[\w./-]+\b|\b[a-z]+_[a-z0-9_]+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/;

/**
 * Whether a blocking item is a concrete, actionable finding. It must have a meaningful description (not a placeholder, not
 * an access-denial stub, long enough) AND an anchor: a file, a requirement ID, evidence, or a concrete code symbol in the
 * description. After tool/access denials, a finding needs a file or evidence, since the reviewer may not have seen the code.
 */
function isGroundedBlocker(item: MustFixItem, hasAccessDenials: boolean): boolean {
  const description = collapseWhitespace(item.description);
  const bare = description.toLowerCase().replace(TRAILING_PUNCTUATION, "");
  if (bare.length < MIN_GROUNDED_DESCRIPTION_CHARS || bare.split(" ").length < MIN_GROUNDED_DESCRIPTION_WORDS) return false;
  // A reviewer access failure is never a grounded product finding, even when it names the file it could not open.
  if (PLACEHOLDER_DESCRIPTION.test(bare) || isAccessDenialDescription(description, hasAccessDenials)) return false;
  const evidence = item.evidence?.trim();
  if (hasAccessDenials) return Boolean(item.file?.trim() || evidence);
  return Boolean(item.file?.trim() || item.requirement_id?.trim() || evidence || CONCRETE_SYMBOL.test(description));
}

const UNSTRUCTURED_REJECTION = "Unstructured rejection";
const ACCESS_DENIED_REJECTION = "Rejection after tool/access denials";

function firstNonBlank(values: readonly string[] | undefined): string | undefined {
  return values?.map((value) => value.trim()).find((value) => value.length > 0);
}

/**
 * The open blocking findings of a verdict in canonical form. Every blocking must_fix item maps to one blocker. A rejection
 * with no blocking item (backed only by reasons, spec_gaps or access denials) yields ONE synthetic ungrounded blocker, so
 * such a round always counts as open and ungrounded and can never earn a confirmation round.
 */
export function extractCanonicalBlockers(verdict: VerdictContract, options: { hasAccessDenials?: boolean } = {}): CanonicalBlocker[] {
  const hasAccessDenials = options.hasAccessDenials === true;
  const blockers = verdict.must_fix.filter(isBlockingMustFix).map((item): CanonicalBlocker => ({
    finding_id: canonicalFindingId(item),
    ...(item.id !== undefined ? { id: item.id } : {}),
    severity: item.severity ?? "medium",
    ...(item.file !== undefined ? { file: item.file } : {}),
    ...(item.line !== undefined ? { line: item.line } : {}),
    ...(item.requirement_id !== undefined ? { requirement_id: item.requirement_id } : {}),
    description: item.description,
    ...(item.provenance !== undefined ? { provenance: item.provenance } : {}),
    ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
    grounded: isGroundedBlocker(item, hasAccessDenials),
  }));
  if (verdict.decision === "approve" || blockers.length > 0) return blockers;
  const description = firstNonBlank(verdict.spec_gaps) ?? firstNonBlank(verdict.reasons)
    ?? (hasAccessDenials ? ACCESS_DENIED_REJECTION : UNSTRUCTURED_REJECTION);
  return [{
    finding_id: canonicalFindingId({ description }),
    severity: verdict.decision === "block" ? "high" : "medium",
    description,
    grounded: false,
  }];
}

/** What a verdict says about the checks behind it: some ran, some could not run, or it does not say. */
export type ApprovalEvidence = "verified" | "unverified" | "unspecified";

/**
 * Evidence class of a verdict (meant for approvals; any decision is classified the same way): "unverified" when the
 * reviewer lists a check it could not run, "verified" when it lists checks it ran and none it skipped, else "unspecified".
 */
export function verdictApprovalEvidence(verdict: VerdictContract): ApprovalEvidence {
  if (nonBlankCount(verdict.verification?.not_run) > 0) return "unverified";
  if (nonBlankCount(verdict.verification?.executed) > 0) return "verified";
  return "unspecified";
}

/**
 * Reads the structured result a worker appended to its answer.
 *
 * Only the LAST ```orch_result block counts. When the output has no block at all, a whole answer that is one JSON object
 * (what native `--output-schema` style adapters return) is accepted instead. String values are redacted before they are
 * returned, so a worker cannot smuggle a secret out through its report. A judge result must also name a scored, ranked
 * winner (or "none"); `options.expectedLabels` additionally pins every label to the candidates the judge was shown.
 */
export function extractAndValidateContract(
  kind: ContractKind,
  rawSummary: string,
  extraSecrets: string[] = [],
  options: ContractValidationOptions = {},
): ContractResult {
  const redact = createSecretRedactor(extraSecrets);
  const output = rawSummary.replace(BYTE_ORDER_MARK, "");
  const block = extractLastBlock(output);
  if (block.unterminated) {
    return invalid([`the last ${RESULT_FENCE_TAG} block is not closed (output may be cut off)`], redact);
  }
  if (block.body !== undefined) {
    const parsed = parseSanitized(block.body, redact);
    return parsed.ok ? validateValue(kind, parsed.value, redact, options) : invalid(parsed.errors, redact);
  }

  const trimmed = output.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const parsed = parseSanitized(trimmed, redact);
    if (parsed.ok) return validateValue(kind, parsed.value, redact, options);
    // Braces that do not parse are most likely prose, not an attempt at the contract.
    if (!parsed.syntaxError) return invalid(parsed.errors, redact);
  }
  return { status: "missing" };
}
