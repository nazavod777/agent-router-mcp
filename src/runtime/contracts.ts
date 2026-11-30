import { z } from "zod";
import { createSecretRedactor } from "../logging.js";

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

export const VerdictSchema = z.object({
  decision: z.enum(VERDICT_DECISIONS),
  reasons: textList(),
  must_fix: z.array(z.object({
    id: identifier().optional(),
    requirement_id: identifier().optional(),
    file: nonEmpty(1024).optional(),
    line: lineNumber().optional(),
    description: nonEmpty(),
    /** Optional so legacy items (description only) stay valid; such an item always blocks. */
    severity: z.enum(MUST_FIX_SEVERITIES).optional(),
    /** An explicit flag wins over the severity default. */
    blocking: z.boolean().optional(),
  })).max(MAX_LIST_ITEMS),
  spec_gaps: textList().optional(),
  extra_scope: textList().optional(),
});

// --- patch_report ---------------------------------------------------------------------------------------------------

/** The only provenance a worker-written report can have: the host never trusts prose as mechanical verification. */
export const SELF_REPORTED = "self_reported" as const;

const patchReportFields = {
  files_changed: textList(),
  requirements_covered: textList().optional(),
  checks_run: textList(),
  checks_passed: z.boolean().nullable(),
  open_issues: textList(),
};

/** Parser schema: whatever the worker passes for `verification_source` is discarded and replaced by `self_reported`. */
export const PatchReportSchema = z.object({
  ...patchReportFields,
  verification_source: z.unknown().optional(),
}).transform((report) => ({ ...report, verification_source: SELF_REPORTED }));

/** Shape published to native schema flags; it pins `verification_source` to the single value the parser enforces. */
const PatchReportShapeSchema = z.object({
  ...patchReportFields,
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
 * Whether a must_fix item blocks approval. An explicit `blocking` wins; otherwise "low" and "advisory" severities are
 * advisory and everything else, including a legacy item with neither field, blocks.
 */
export function isBlockingMustFix(item: Pick<MustFixItem, "severity" | "blocking">): boolean {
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
    '"must_fix":[{"id":"M1","requirement_id":"R1","file":"path","line":12,"severity":"critical|high|medium|low|advisory",',
    '"blocking":true,"description":"what to change"}],',
    '"spec_gaps":["requirement not met"],"extra_scope":["change nobody asked for"]}',
    "Optional: must_fix[].id, requirement_id, file, line, severity, blocking, spec_gaps, extra_scope.",
    'A must_fix item without severity and blocking counts as blocking; "approve" is refused while any blocking item is open.',
  ].join(""),
  patch_report: [
    '{"files_changed":["path"],"requirements_covered":["R1"],"checks_run":["npm test"],',
    '"checks_passed":true,"open_issues":["anything left undone"],"verification_source":"self_reported"}',
    "checks_passed is true, false, or null when no check ran. Optional: requirements_covered.",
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

/** Options that tighten validation with facts only the host knows. */
export interface ContractValidationOptions {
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

/** An approval can never coexist with an open blocking must_fix: the server, not the reviewer's prose, decides. */
function verdictDomainErrors(verdict: VerdictContract): string[] {
  if (verdict.decision !== "approve") return [];
  const blocking = verdict.must_fix.filter(isBlockingMustFix).length;
  return blocking === 0 ? [] : [
    `decision: "approve" is not allowed while ${blocking} blocking must_fix item(s) are open; ` +
    'use "request_changes", or mark an item blocking:false / severity "low" or "advisory" when it does not block',
  ];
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
    const errors = verdictDomainErrors(parsed.data as VerdictContract);
    if (errors.length) return invalid(errors, redact);
  }
  return { status: "valid", structured: parsed.data };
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
