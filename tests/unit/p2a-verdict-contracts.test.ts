import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { toStrictCodexOutputSchema } from "../../src/adapters/codex.js";
import { ConfigManager, type ConfigSnapshot } from "../../src/config/resolver.js";
import {
  PlanPreviewError, buildPlanPreview, rightSizedDeltaEffort, type PlanPreviewItem, type PlanSubtaskInput,
} from "../../src/planner/preview.js";
import {
  WorkflowSpecError, acceptanceCriterionIds, buildConfirmationReviewSubtask, buildDeltaReviewSubtasks, buildUnifiedDeltaReviewSubtask,
  expandWorkflow, type DeltaReviewInput, type RepairBriefInput, type WorkflowSpec,
} from "../../src/planner/workflows.js";
import { buildRepairBrief } from "../../src/runtime/delta-packet.js";
import { buildPersistedPlanRecord } from "../../src/runtime/plan-ledger.js";
import {
  VerdictSchema, buildContractSystemContext, canonicalFindingId, contractJsonSchema, extractAndValidateContract, extractCanonicalBlockers,
  isBlockingMustFix, normalizeVerdictForRound, openBlockingCount, verdictApprovalEvidence,
  type ContractValidationOptions, type MustFixItem, type VerdictContract,
} from "../../src/runtime/contracts.js";

const FENCE = "```";
const CATALOG_PATH = join(import.meta.dirname, "../../defaults/catalog.toml");
const MISSING_USER_PATH = join(import.meta.dirname, "__no_user_config__.toml");
const FRESH_DATE = new Date("2026-11-26T00:00:00Z");

function loadConfig(): ConfigSnapshot {
  return structuredClone(new ConfigManager({ defaultPath: CATALOG_PATH, userPath: MISSING_USER_PATH, now: () => FRESH_DATE }).load());
}

const answer = (value: unknown): string => `Done.\n\n${FENCE}orch_result\n${JSON.stringify(value)}\n${FENCE}\n`;
const validate = (value: unknown, options: ContractValidationOptions = {}) => extractAndValidateContract("verdict", answer(value), [], options);
const errorsOf = (result: { errors?: string[] }): string => (result.errors ?? []).join(" | ");
const verdictOf = (fields: Partial<VerdictContract>): VerdictContract => ({ decision: "request_changes", reasons: ["r"], must_fix: [], ...fields });
const item = (plan: { items: PlanPreviewItem[] }, id: string): PlanPreviewItem => {
  const found = plan.items.find((entry) => entry.id === id);
  if (!found) throw new Error(`no item ${id}`);
  return found;
};

const V1_VERDICT = {
  decision: "request_changes",
  reasons: ["R2 is not covered"],
  must_fix: [{ id: "M1", requirement_id: "R2", file: "src/b.ts", line: 3, description: "Handle the empty list", severity: "medium" }],
  spec_gaps: ["R2"],
  extra_scope: ["Unrequested rename"],
};

describe("VerdictSchema v2: backward compatibility and new optional fields", () => {
  it("parses a stored v1 verdict unchanged", () => {
    expect(validate(V1_VERDICT)).toEqual({ status: "valid", structured: V1_VERDICT });
    const legacy = { decision: "approve", reasons: [], must_fix: [] };
    expect(validate(legacy)).toEqual({ status: "valid", structured: legacy });
  });

  it("accepts advisories, closed, verification and the per-item finding_id, provenance and evidence", () => {
    const v2 = {
      decision: "request_changes", reasons: ["one blocker left"],
      must_fix: [{
        id: "M1", description: "Empty upload list throws", file: "src/net/upload.ts", line: 40, severity: "high", blocking: true,
        finding_id: "F-empty-list", provenance: "prior_open", evidence: "upload([]) throws TypeError in the unit test",
      }],
      advisories: [{ description: "Rename tmp to buffer", severity: "low", provenance: "out_of_delta" }],
      closed: ["F-timeout"],
      verification: { executed: ["npm test -- upload"], not_run: ["e2e suite"] },
    };
    expect(validate(v2)).toEqual({ status: "valid", structured: v2 });
  });

  it("rejects an unknown provenance and an empty closed ID", () => {
    expect(validate({ ...V1_VERDICT, must_fix: [{ description: "x", provenance: "somewhere" }] }).status).toBe("invalid");
    expect(validate({ ...V1_VERDICT, closed: [""] }).status).toBe("invalid");
  });

  it("drops Codex strict-mode nulls on every v2 optional field", () => {
    const strict = {
      decision: "request_changes", reasons: ["r"], spec_gaps: null, extra_scope: null, closed: null,
      must_fix: [{
        id: null, requirement_id: null, file: null, line: null, description: "Fix the retry loop in upload()", severity: null,
        blocking: null, finding_id: null, provenance: null, evidence: null,
      }],
      advisories: null,
      verification: { executed: null, not_run: null },
    };
    const result = extractAndValidateContract("verdict", JSON.stringify(strict));
    expect(result).toEqual({
      status: "valid",
      structured: { decision: "request_changes", reasons: ["r"], must_fix: [{ description: "Fix the retry loop in upload()" }], verification: {} },
    });
  });

  it("publishes a union-free native schema that Codex strict mode can express", () => {
    // The only anyOf a schema may hold is a "may be null" wrapper: a value branch plus { type: "null" }.
    const assertOnlyNullableUnions = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(assertOnlyNullableUnions);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      expect(node).not.toHaveProperty("oneOf");
      expect(node).not.toHaveProperty("$ref");
      const anyOf = (node as { anyOf?: unknown[] }).anyOf;
      if (anyOf) {
        expect(anyOf).toHaveLength(2);
        expect(anyOf[1]).toEqual({ type: "null" });
      }
      Object.values(node).forEach(assertOnlyNullableUnions);
    };
    for (const kind of ["verdict", "patch_report"] as const) {
      const schema = contractJsonSchema(kind);
      assertOnlyNullableUnions(schema);
      const strict = toStrictCodexOutputSchema(schema);
      expect(strict, kind).toBeDefined();
      assertOnlyNullableUnions(strict);
    }
    expect(JSON.stringify(contractJsonSchema("verdict"))).not.toContain("anyOf");
    const verdict = contractJsonSchema("verdict") as any;
    expect(verdict.required).toEqual(["decision", "reasons", "must_fix"]);
    expect(verdict.properties.verification.additionalProperties).toBe(false);
    expect(verdict.properties.advisories.items.additionalProperties).toBe(false);
  });
});

describe("patch_report requirements_covered", () => {
  const base = { files_changed: ["a.ts"], checks_run: [], checks_passed: null, open_issues: [] };

  it("keeps v1 string entries and accepts v2 coverage objects", () => {
    const legacy = extractAndValidateContract("patch_report", answer({ ...base, requirements_covered: ["R1"] }));
    expect(legacy.structured).toEqual({ ...base, requirements_covered: ["R1"], verification_source: "self_reported" });
    const coverage = [{ id: "A1", status: "met", evidence: "upload.test.ts covers it" }, { id: "A2", status: "not_applicable" }];
    const v2 = extractAndValidateContract("patch_report", answer({ ...base, requirements_covered: coverage }));
    expect(v2).toEqual({ status: "valid", structured: { ...base, requirements_covered: coverage, verification_source: "self_reported" } });
  });

  it("rejects an unknown coverage status and drops a strict-mode null evidence", () => {
    expect(extractAndValidateContract("patch_report", answer({ ...base, requirements_covered: [{ id: "A1", status: "done" }] })).status).toBe("invalid");
    const strict = extractAndValidateContract("patch_report", JSON.stringify({
      ...base, requirements_covered: [{ id: "A1", status: "partial", evidence: null }], verification_source: "self_reported",
    }));
    expect(strict.structured).toMatchObject({ requirements_covered: [{ id: "A1", status: "partial" }] });
  });

  it("publishes only coverage objects to native schema flags", () => {
    const property = (contractJsonSchema("patch_report") as any).properties.requirements_covered;
    expect(property.items).toMatchObject({ type: "object", required: ["id", "status"], additionalProperties: false });
    expect(property.items.properties.status.enum).toEqual(["met", "partial", "not_applicable"]);
  });
});

describe("hard invariant 1: critical and high always block", () => {
  it.each([
    [{}, true], [{ severity: "medium" }, true], [{ severity: "medium", blocking: false }, false],
    [{ severity: "low" }, false], [{ severity: "advisory" }, false], [{ severity: "low", blocking: true }, true],
    [{ severity: "high" }, true], [{ severity: "high", blocking: false }, true], [{ severity: "critical", blocking: false }, true],
  ] as const)("isBlockingMustFix(%j) is %s", (fields, expected) => {
    expect(isBlockingMustFix(fields)).toBe(expected);
  });

  it("counts a high item marked blocking:false as open", () => {
    expect(openBlockingCount({ must_fix: [{ description: "x", severity: "high", blocking: false }, { description: "y", severity: "low" }] })).toBe(1);
  });

  it("refuses an approval with a critical/high item and never suggests blocking:false", () => {
    const result = validate({ decision: "approve", reasons: ["fine"], must_fix: [{ description: "SQL injection", severity: "critical", blocking: false }] });
    expect(result.status).toBe("invalid");
    expect(errorsOf(result)).toContain("blocking must_fix");
    expect(errorsOf(result)).toContain('"request_changes"');
    expect(errorsOf(result)).toContain('"advisories"');
    expect(errorsOf(result)).toContain("critical and high findings always block");
    expect(errorsOf(result)).not.toMatch(/blocking\s*:\s*false/);
  });

  it("accepts an approval whose remaining notes are non-blocking", () => {
    const approve = { decision: "approve", reasons: [], must_fix: [{ description: "nit", severity: "medium", blocking: false }],
      advisories: [{ description: "Consider a helper", severity: "low" }] };
    expect(validate(approve).status).toBe("valid");
  });

  it("refuses a critical or high advisory: it belongs in must_fix", () => {
    const result = validate({ decision: "approve", reasons: [], must_fix: [], advisories: [{ description: "Leaks the token", severity: "high" }] });
    expect(result.status).toBe("invalid");
    expect(errorsOf(result)).toContain("advisories.0");
  });

  it.each(["request_changes", "block"] as const)("normalizes critical/high items of a %s verdict to blocking:true", (decision) => {
    const result = validate({
      decision, reasons: ["r"],
      must_fix: [
        { description: "a", severity: "high", blocking: false }, { description: "b", severity: "critical", blocking: false },
        { description: "c", severity: "medium", blocking: false }, { description: "d", severity: "high" },
        { description: "e", severity: "critical", blocking: null }, { description: "f", severity: "low" },
      ],
    });
    expect(result.status).toBe("valid");
    const items = (result.structured as VerdictContract).must_fix;
    // M4: omitted (d) and native-schema null (e) blocking flags are materialized too; non-critical/high items stay untouched.
    expect(items.map((entry) => entry.blocking)).toEqual([true, true, false, true, true, undefined]);
  });

  it("M4: leaves approvals and medium-only rejections without a materialized blocking flag", () => {
    const approval = { decision: "approve", reasons: [], must_fix: [{ description: "nit", severity: "medium", blocking: false }] };
    expect(validate(approval)).toEqual({ status: "valid", structured: approval });
    expect(validate(V1_VERDICT)).toEqual({ status: "valid", structured: V1_VERDICT });
  });

  it("explains the rule in the verdict system context", () => {
    const context = buildContractSystemContext("verdict");
    expect(context).toContain('"critical" and "high" findings ALWAYS block');
    expect(context).toContain("never set blocking:false to get an approval through");
    for (const field of ['"advisories"', '"closed"', '"verification"', '"finding_id"', '"provenance"', '"evidence"']) expect(context).toContain(field);
    expect(buildContractSystemContext("patch_report")).toContain('"requirements_covered":[{"id":"A1","status":"met|partial|not_applicable"');
  });
});

describe("hard invariant 2: empty rejections", () => {
  it.each(["request_changes", "block"] as const)("refuses an empty %s", (decision) => {
    const result = validate({ decision, reasons: [], must_fix: [] });
    expect(result.status).toBe("invalid");
    expect(errorsOf(result)).toContain(`"${decision}" requires at least one blocking must_fix item (or concrete reasons/spec_gaps)`);
  });

  it("refuses a rejection whose only items are non-blocking and whose reasons are blank", () => {
    expect(validate({ decision: "request_changes", reasons: ["  "], must_fix: [{ description: "nit", severity: "low" }], spec_gaps: [""] }).status)
      .toBe("invalid");
  });

  it("keeps a rejection backed by reasons, spec_gaps or access denials, with its decision", () => {
    const byReasons = validate({ decision: "block", reasons: ["blocked"], must_fix: [] });
    expect(byReasons).toMatchObject({ status: "valid", structured: { decision: "block" } });
    expect(validate({ decision: "request_changes", reasons: [], must_fix: [], spec_gaps: ["A2 is not implemented"] }).status).toBe("valid");
    const denied = validate({ decision: "request_changes", reasons: [], must_fix: [] }, { hasAccessDenials: true });
    expect(denied).toMatchObject({ status: "valid", structured: { decision: "request_changes" } });
  });

  it("still accepts an empty approval and a rejection with one blocking item", () => {
    expect(validate({ decision: "approve", reasons: [], must_fix: [] }).status).toBe("valid");
    expect(validate({ decision: "request_changes", reasons: [], must_fix: [{ description: "Handle the empty list in upload()" }] }).status).toBe("valid");
  });
});

describe("canonicalFindingId", () => {
  const base = { requirement_id: "A1", file: "src/net/upload.ts", description: "Empty list throws a TypeError" };

  it("prefers an explicit finding_id, trimmed and whitespace-collapsed", () => {
    expect(canonicalFindingId({ ...base, finding_id: "  F  empty\tlist " })).toBe("F empty list");
  });

  it("derives a deterministic f:<12 hex> ID", () => {
    const id = canonicalFindingId(base);
    expect(id).toMatch(/^f:[0-9a-f]{12}$/);
    expect(canonicalFindingId({ ...base })).toBe(id);
    expect(canonicalFindingId({ ...base, finding_id: "   " })).toBe(id);
  });

  it("ignores path spelling, case, whitespace, trailing punctuation and line references", () => {
    const id = canonicalFindingId(base);
    for (const variant of [
      { ...base, file: "./src/net/upload.ts" }, { ...base, file: "src\\net\\upload.ts" }, { ...base, file: "src//net/upload.ts" },
      { ...base, description: "  empty LIST throws   a typeerror.  " }, { ...base, description: "Empty list throws a TypeError (line 42)" },
      { ...base, description: "Empty list throws a TypeError at L12" }, { ...base, description: "Empty list throws a TypeError at line 12!" },
    ]) expect(canonicalFindingId(variant), JSON.stringify(variant)).toBe(id);
  });

  it("separates findings with a different requirement, file or description", () => {
    const id = canonicalFindingId(base);
    expect(canonicalFindingId({ ...base, requirement_id: "A2" })).not.toBe(id);
    expect(canonicalFindingId({ ...base, file: "src/net/download.ts" })).not.toBe(id);
    expect(canonicalFindingId({ ...base, description: "Timeout is never applied" })).not.toBe(id);
    expect(canonicalFindingId({ description: base.description })).not.toBe(id);
  });
});

describe("normalizeVerdictForRound", () => {
  const medium = (fields: Partial<MustFixItem>): MustFixItem => ({ description: "Rename the helper for clarity", severity: "medium", ...fields });

  it("returns a clone and never mutates its input", () => {
    const input = verdictOf({ must_fix: [{ description: "x", severity: "high", blocking: false }, medium({ provenance: "out_of_delta" })], closed: ["a", "a"] });
    const snapshot = structuredClone(input);
    const output = normalizeVerdictForRound(input, { round: 2 });
    expect(input).toEqual(snapshot);
    expect(output).not.toBe(input);
    expect(output.must_fix[0].blocking).toBe(true);
  });

  it("leaves round 1 alone apart from the blocking and closed rules", () => {
    const input = verdictOf({ must_fix: [medium({ provenance: "out_of_delta", file: "src/elsewhere.ts" })] });
    expect(normalizeVerdictForRound(input, { round: 1, repairScope: ["src/net/upload.ts"] })).toEqual(input);
    expect(normalizeVerdictForRound(input)).toEqual(input);
  });

  it("demotes out_of_delta and preexisting non-high items to advisories from round 2 on, without approving", () => {
    const input = verdictOf({
      must_fix: [medium({ provenance: "out_of_delta" }), medium({ provenance: "preexisting", description: "Old TODO in upload()" })],
      advisories: [{ description: "Existing advisory", severity: "low" }],
    });
    const output = normalizeVerdictForRound(input, { round: 2 });
    expect(output.decision).toBe("request_changes");
    expect(output.must_fix).toEqual([]);
    expect(output.advisories?.map((entry) => [entry.description, entry.blocking])).toEqual([
      ["Existing advisory", undefined], ["Rename the helper for clarity", false], ["Old TODO in upload()", false],
    ]);
  });

  it("demotes a finding whose file is outside the repair scope, and keeps in-scope and file-less ones", () => {
    const input = verdictOf({
      must_fix: [medium({ file: "src/other/x.ts" }), medium({ file: "./src/net/upload.ts" }), medium({ description: "General concern" })],
    });
    const output = normalizeVerdictForRound(input, { round: 3, repairScope: ["src/net/**"] });
    expect(output.must_fix.map((entry) => entry.file)).toEqual(["./src/net/upload.ts", undefined]);
    expect(output.advisories?.map((entry) => entry.file)).toEqual(["src/other/x.ts"]);
  });

  it("never demotes critical/high, prior_open, regression or a prior open ID", () => {
    const outside = { file: "src/other/x.ts", provenance: "out_of_delta" as const };
    const prior = medium({ ...outside, description: "Carried over from round 1" });
    const input = verdictOf({
      must_fix: [
        medium({ ...outside, severity: "high" }), medium({ ...outside, severity: "critical" }),
        medium({ file: "src/other/x.ts", provenance: "prior_open" }), medium({ file: "src/other/x.ts", provenance: "regression" }),
        medium({ ...outside, id: "M7" }), medium({ ...outside, finding_id: "F-9" }), prior,
      ],
    });
    const output = normalizeVerdictForRound(input, {
      round: 2, repairScope: ["src/net/**"], priorOpenIds: new Set(["M7", "F-9", canonicalFindingId(prior)]),
    });
    expect(output.must_fix).toHaveLength(7);
    expect(output.advisories).toBeUndefined();
  });

  it("removes closed IDs that still name an open blocker and deduplicates the rest", () => {
    const open = medium({ id: "M1", finding_id: "F-open", file: "src/a.ts" });
    const input = verdictOf({
      must_fix: [open, { description: "Nit", severity: "low", id: "M2" }],
      closed: ["F-open", "M1", canonicalFindingId(open), " F-done ", "F-done", "M2", "  "],
    });
    expect(normalizeVerdictForRound(input).closed).toEqual(["F-done", "M2"]);
  });

  it("runs inside contract validation when the host passes round context", () => {
    const raw = {
      decision: "request_changes", reasons: ["r"],
      must_fix: [{ description: "Typo in a comment far away", file: "docs/x.md", severity: "medium" }, { description: "Retry loop never stops", file: "src/net/upload.ts" }],
      closed: ["F-1", "F-1"],
    };
    const result = validate(raw, { round: 2, repairScope: ["src/net/upload.ts"] });
    expect(result.status).toBe("valid");
    const structured = result.structured as VerdictContract;
    expect(structured.must_fix.map((entry) => entry.file)).toEqual(["src/net/upload.ts"]);
    expect(structured.advisories).toEqual([{ description: "Typo in a comment far away", file: "docs/x.md", severity: "medium", blocking: false }]);
    expect(structured.closed).toEqual(["F-1"]);
  });
});

describe("extractCanonicalBlockers", () => {
  it("maps every blocking item, with the canonical ID and a medium default severity", () => {
    const found: MustFixItem = { description: "The `retryCount` option is ignored by upload()" };
    const verdict = verdictOf({
      must_fix: [found, { description: "Just a nit about naming", severity: "low" }, { id: "M3", description: "Upload retries forever on 500", file: "src/net/upload.ts", line: 9, severity: "high", blocking: false, provenance: "regression", evidence: "loop at upload.ts:9" }],
    });
    const blockers = extractCanonicalBlockers(verdict);
    expect(blockers).toEqual([
      { finding_id: canonicalFindingId(found), severity: "medium", description: found.description, grounded: true },
      {
        finding_id: canonicalFindingId(verdict.must_fix[2]), id: "M3", severity: "high", file: "src/net/upload.ts", line: 9,
        description: "Upload retries forever on 500", provenance: "regression", evidence: "loop at upload.ts:9", grounded: true,
      },
    ]);
  });

  it.each([
    [{ description: "Empty list throws a TypeError", file: "src/a.ts" }, true],
    [{ description: "Retries are not capped at three", requirement_id: "A1" }, true],
    [{ description: "Uploads silently drop the last chunk", evidence: "test output shows 9 of 10 chunks" }, true],
    [{ description: "uploadFile ignores the configured timeout value" }, true],
    [{ description: "Fix it." }, false],
    [{ description: "Needs changes", file: "src/a.ts" }, false],
    [{ description: "Too short", file: "src/a.ts" }, false],
    [{ description: "Could not read the repository files to verify the change", file: "src/a.ts" }, false],
    [{ description: "The implementation seems incomplete overall" }, false],
  ] as const)("grounds %j as %s", (fields, grounded) => {
    expect(extractCanonicalBlockers(verdictOf({ must_fix: [{ ...fields }] }))[0].grounded).toBe(grounded);
  });

  it("requires a file or evidence after access denials", () => {
    const byRequirement = verdictOf({ must_fix: [{ description: "Retries are not capped at three", requirement_id: "A1" }] });
    expect(extractCanonicalBlockers(byRequirement, { hasAccessDenials: true })[0].grounded).toBe(false);
    const byFile = verdictOf({ must_fix: [{ description: "Retries are not capped at three", file: "src/a.ts" }] });
    expect(extractCanonicalBlockers(byFile, { hasAccessDenials: true })[0].grounded).toBe(true);
  });

  it("turns a rejection without blocking items into ONE synthetic ungrounded blocker", () => {
    const byReason = extractCanonicalBlockers(verdictOf({ reasons: ["", "Tests are missing"], must_fix: [{ description: "nit", severity: "low" }] }));
    expect(byReason).toEqual([{ finding_id: canonicalFindingId({ description: "Tests are missing" }), severity: "medium", description: "Tests are missing", grounded: false }]);
    const byGap = extractCanonicalBlockers(verdictOf({ decision: "block", reasons: ["blocked"], spec_gaps: ["A2 is not implemented"] }));
    expect(byGap).toMatchObject([{ severity: "high", description: "A2 is not implemented", grounded: false }]);
    expect(extractCanonicalBlockers(verdictOf({ reasons: [] }), { hasAccessDenials: true })[0].description).toBe("Rejection after tool/access denials");
    expect(extractCanonicalBlockers(verdictOf({ reasons: [] }))[0].description).toBe("Unstructured rejection");
  });

  it("returns no blockers for an approval, and a synthetic one when round 2 demotion empties a rejection", () => {
    expect(extractCanonicalBlockers({ decision: "approve", reasons: [], must_fix: [] })).toEqual([]);
    const demoted = normalizeVerdictForRound(verdictOf({ reasons: ["Out of delta only"], must_fix: [{ description: "Old style issue", provenance: "preexisting" }] }), { round: 2 });
    expect(extractCanonicalBlockers(demoted)).toMatchObject([{ description: "Out of delta only", grounded: false }]);
  });
});

describe("verdictApprovalEvidence", () => {
  const approve = (verification?: VerdictContract["verification"]): VerdictContract =>
    ({ decision: "approve", reasons: [], must_fix: [], ...(verification ? { verification } : {}) });

  it("classifies verified, unverified and unspecified evidence", () => {
    expect(verdictApprovalEvidence(approve({ executed: ["npm test"] }))).toBe("verified");
    expect(verdictApprovalEvidence(approve({ executed: ["npm test"], not_run: ["e2e"] }))).toBe("unverified");
    expect(verdictApprovalEvidence(approve({ not_run: ["e2e"] }))).toBe("unverified");
    expect(verdictApprovalEvidence(approve({ executed: ["  "] }))).toBe("unspecified");
    expect(verdictApprovalEvidence(approve({}))).toBe("unspecified");
    expect(verdictApprovalEvidence(approve())).toBe("unspecified");
    expect(verdictApprovalEvidence(verdictOf({ verification: { executed: ["npm test"] } }))).toBe("verified");
  });
});

const SMALL = { title: "Add retries", prompt: "Retry failed uploads", scope: ["src/net/upload.ts"], acceptance: ["retries 3 times", "logs each retry"] } as const;
const spec = (kind: WorkflowSpec["kind"], fields: Partial<WorkflowSpec> = {}): WorkflowSpec =>
  ({ kind, ...SMALL, scope: [...SMALL.scope], acceptance: [...SMALL.acceptance], ...fields });
const promptOf = (subtasks: PlanSubtaskInput[], id: string): string => {
  const prompt = subtasks.find((node) => node.id === id)?.prompt;
  if (prompt === undefined) throw new Error(`no prompt for ${id}`);
  return prompt;
};

describe("workflow acceptance IDs and first-round review guidance", () => {
  it("assigns positional A1..An IDs and keeps an explicit [A<n>] prefix", () => {
    expect(acceptanceCriterionIds(["a", " ", "b", "c"])).toEqual(["A1", "A2", "A3"]);
    expect(acceptanceCriterionIds(["[A7] keeps its id", "second"])).toEqual(["A7", "A1"]);
    expect(acceptanceCriterionIds(["[t1] deliverable tag is not an acceptance id"])).toEqual(["A1"]);
    expect(acceptanceCriterionIds(undefined)).toEqual([]);
  });

  it("lists the criteria verbatim followed by their IDs in stage prompts", () => {
    const prompt = promptOf(expandWorkflow(spec("two_stage_review")).subtasks, "spec_review");
    expect(prompt).toContain("Acceptance criteria:\n- retries 3 times\n- logs each retry\nAcceptance IDs, in the order listed: A1, A2.");
    expect(prompt).toContain("requirement_id");
    expect(prompt).toContain("requirements_covered[].id");
  });

  it("asks every first-round reviewer for an exhaustive pass, advisories for nits, and an English reply", () => {
    const sequential = expandWorkflow(spec("two_stage_review", { visual_review: true })).subtasks;
    const unified = expandWorkflow(spec("two_stage_review", { review_mode: "unified", tier: "fast" })).subtasks;
    const parallel = expandWorkflow(spec("two_stage_review", { review_mode: "parallel", tier: "standard", scope: ["src/net/upload.ts", "src/net/retry.ts", "src/net/log.ts"] })).subtasks;
    const coherence = expandWorkflow(spec("research_review", { deliverables: [{ id: "a", title: "A" }, { id: "b", title: "B" }] })).subtasks;
    const prompts = [
      promptOf(sequential, "spec_review"), promptOf(sequential, "code_review"), promptOf(sequential, "ui_review"),
      promptOf(unified, "unified_review"), promptOf(parallel, "code_review"), promptOf(coherence, "coherence"),
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain("Round 1 is exhaustive: report ALL blocking findings now (critical and high always block)");
      expect(prompt).toContain("put non-blocking nits in advisories");
      expect(prompt.endsWith("Reply in English.")).toBe(true);
    }
  });
});

describe("delta review P09 shared isolation and the earned confirmation round", () => {
  // N1: a mutable string[] (not an `as const` readonly tuple), so `{ ...base }` type-checks as a DeltaReviewInput.
  const base: Pick<DeltaReviewInput, "repair_id" | "prior_review_ids" | "round"> = {
    repair_id: "repair", prior_review_ids: ["spec_review", "code_review"], round: 2,
  };
  const verdictInputs = [{ from: "repair", part: "diff" }, { from: "spec_review", part: "structured" }, { from: "code_review", part: "structured" }];

  it("keeps cwd_from for a worktree repair (the default) and drops it for a shared repair", () => {
    const worktree = buildDeltaReviewSubtasks({ ...base });
    expect(buildDeltaReviewSubtasks({ ...base, repair_isolation: "worktree" })).toEqual(worktree);
    for (const node of worktree) {
      expect(node.cwd_from).toBe("repair");
      expect(node.prompt).toContain("your working directory is the repair's worktree.");
    }
    const shared = buildDeltaReviewSubtasks({ ...base, repair_isolation: "shared" });
    expect(shared.map((node) => node.id)).toEqual(["spec_review_r2", "code_review_r2"]);
    for (const node of shared) {
      expect(node).not.toHaveProperty("cwd_from");
      expect(node.prompt).toContain("your working directory is the shared checkout containing the repair.");
    }
    expect(shared[0]).toMatchObject({ depends_on: ["repair"], inputs: verdictInputs, mode: "readonly", output: "verdict" });
    expect(shared[1].inputs).toEqual([...verdictInputs, { from: "spec_review_r2", part: "structured" }]);
  });

  it("asks delta reviewers for closed[], advisories[], provenance and an English reply", () => {
    for (const node of buildDeltaReviewSubtasks({ ...base, review_mode: "unified" })) {
      expect(node.prompt).toContain("closed[]");
      expect(node.prompt).toContain("advisories[]");
      expect(node.prompt).toContain("provenance");
      expect(node.prompt!.endsWith("Reply in English.")).toBe(true);
    }
  });

  it("builds one unified confirmation reviewer that honors repair_isolation and ignores review_mode", () => {
    const [node] = buildDeltaReviewSubtasks({ ...base, round: 3, confirmation: true, review_mode: "sequential", repair_scope: ["src/net/upload.ts"], acceptance: ["retries 3 times"], title: "Add retries" });
    expect(node).toMatchObject({
      id: "review_r3", title: "Confirmation review (round 3): Add retries", task_type: "review", mode: "readonly", output: "verdict",
      depends_on: ["repair"], inputs: verdictInputs, cwd_from: "repair", scope: ["src/net/upload.ts"], acceptance: ["retries 3 times"],
    });
    expect(node.prompt).toContain("final earned confirmation round");
    expect(node.prompt).toContain("Verify ONLY that each blocking must_fix finding still open");
    expect(node.prompt).toContain("no regressions inside src/net/upload.ts");
    expect(node.prompt).toContain("Do not reopen findings that were already closed and do not widen the scope");
    expect(node.prompt).toContain("advisories");
    expect(node.prompt!.endsWith("Reply in English.")).toBe(true);

    const shared = buildConfirmationReviewSubtask({ ...base, id_prefix: "d1", repair_isolation: "shared" });
    expect(shared.id).toBe("d1.review_r2");
    expect(shared).not.toHaveProperty("cwd_from");
    expect(shared.inputs).toEqual(verdictInputs);
    expect(shared.prompt).toContain("shared checkout containing the repair");
    expect(buildConfirmationReviewSubtask({ ...base })).toEqual(buildDeltaReviewSubtasks({ ...base, confirmation: true })[0]);
  });

  it("rejects an unknown repair_isolation or a non-boolean confirmation with INVALID_INPUT", () => {
    for (const bad of [{ ...base, repair_isolation: "copy" as never }, { ...base, confirmation: "yes" as never }]) {
      try {
        buildDeltaReviewSubtasks(bad);
        throw new Error("expected a throw");
      } catch (error) {
        expect(error).toBeInstanceOf(WorkflowSpecError);
        expect((error as WorkflowSpecError).code).toBe("INVALID_INPUT");
      }
    }
  });

  it("W1: marks every delta and confirmation node delta_review: true and states attested closure in each prompt", () => {
    const nodes = [
      ...buildDeltaReviewSubtasks({ ...base }), ...buildDeltaReviewSubtasks({ ...base, review_mode: "parallel" }),
      ...buildDeltaReviewSubtasks({ ...base, review_mode: "unified" }), buildConfirmationReviewSubtask({ ...base }),
    ];
    for (const node of nodes) {
      expect(node.delta_review, node.id).toBe(true);
      expect(node.prompt, node.id).toMatch(/stays\s+open and vetoes approve/);
    }
    // The default stays sequential for existing callers.
    expect(buildDeltaReviewSubtasks({ ...base }).map((node) => node.id)).toEqual(["spec_review_r2", "code_review_r2"]);
  });

  it("W1: buildUnifiedDeltaReviewSubtask is the single unified delta reviewer", () => {
    const node = buildUnifiedDeltaReviewSubtask({ ...base, id_prefix: "d1", repair_scope: ["src/a.ts"] });
    expect(node).toEqual(buildDeltaReviewSubtasks({ ...base, id_prefix: "d1", repair_scope: ["src/a.ts"], review_mode: "unified" })[0]);
    expect(node).toMatchObject({ id: "d1.unified_review_r2", task_type: "review", mode: "readonly", output: "verdict", delta_review: true });
  });

  it("W1: workflows re-exports buildRepairBrief cleanly without a module-init cycle", async () => {
    const input: RepairBriefInput = { round: 2, openBlockers: [] };
    const workflows = await import("../../src/planner/workflows.js");
    expect(workflows.buildRepairBrief).toBe(buildRepairBrief);
    expect(workflows.buildRepairBrief(input)).toContain("Fix the bug class, not just the cited line");
  });

  describe("W1/P2: delta_review effort right-sizing in the planner", () => {
    const review = (extra: Partial<PlanSubtaskInput> = {}): PlanSubtaskInput =>
      ({ id: "r", title: "Review", task_type: "review", mode: "readonly", output: "verdict", ...extra });
    /** A deep model whose card lists medium, high and xhigh, so a plan route can ask for a round-one effort above the pool's. */
    const ROUTE_MODEL = "claude-opus-5-5";
    const routesFor = (subtask: PlanSubtaskInput, effort?: string) =>
      effort ? { routes: { [subtask.task_type]: { model: ROUTE_MODEL, effort } } } : {};
    const preview = (subtask: PlanSubtaskInput, routeEffort?: string) =>
      item(buildPlanPreview({ config: loadConfig(), subtasks: [subtask], ...routesFor(subtask, routeEffort) }), subtask.id);

    it.each([
      ["review", "high"], ["spec_review", "high"], ["review", "xhigh"], ["security", "xhigh"],
    ])("%s routed at %s: round 1 stays exempt, delta_review runs medium on the same model", (taskType, roundOneEffort) => {
      const roundOne = preview(review({ task_type: taskType }), roundOneEffort);
      expect(roundOne).toMatchObject({ model: ROUTE_MODEL, effort: roundOneEffort, selection_source: "route" });
      expect(preview(review({ task_type: taskType, delta_review: false }), roundOneEffort).effort).toBe(roundOneEffort);
      const delta = preview(review({ task_type: taskType, delta_review: true }), roundOneEffort);
      expect(delta).toMatchObject({ effort: "medium", harness: roundOne.harness, model: roundOne.model, tier: roundOne.tier });
    });

    it("leaves a pool-routed review alone when the pool already gave it the right-sized effort", () => {
      const roundOne = preview(review());
      expect(roundOne).toMatchObject({ effort: "medium", selection_source: "pool" });
      const delta = preview(review({ delta_review: true }));
      expect(delta).toMatchObject({ effort: "medium", harness: roundOne.harness, model: roundOne.model });
      expect(delta).not.toHaveProperty("base_effort");
    });

    it("an explicit override.effort always wins, and a write subtask is never right-sized", () => {
      expect(preview(review({ delta_review: true, override: { effort: "high" } })).effort).toBe("high");
      expect(preview(review({ delta_review: true, override: { effort: "xhigh" } })).effort).toBe("xhigh");
      const write = { id: "w", title: "Write", task_type: "implementation", mode: "write" as const };
      expect(preview({ ...write, delta_review: true }).effort).toBe(preview(write).effort);
      expect(preview(write).effort).toBe("high");
    });

    it("plans a buildUnifiedDeltaReviewSubtask node on its independent route, right-sized only where the model supports medium", () => {
      const pipeline: PlanSubtaskInput[] = [
        { id: "author", title: "Author", task_type: "implementation", mode: "write", isolation: "worktree" },
        { id: "rev1", title: "Review", task_type: "review", mode: "readonly", depends_on: ["author"], cwd_from: "author", output: "verdict" },
        { id: "repair", title: "Repair", task_type: "implementation", mode: "write", isolation: "worktree", depends_on: ["rev1"] },
      ];
      const node = buildUnifiedDeltaReviewSubtask({ repair_id: "repair", prior_review_ids: ["rev1"], round: 2 });
      const config = loadConfig();
      const routed = (delta: boolean) => item(buildPlanPreview({ config, subtasks: [...pipeline, { ...node, delta_review: delta }] }), node.id);
      const plain = routed(false);
      const sized = routed(true);
      expect(plain.effort).toBe("high");
      expect(sized).toMatchObject({ harness: plain.harness, model: plain.model, tier: plain.tier });
      expect(sized.effort).toBe(rightSizedDeltaEffort(plain.effort, config.models[plain.model].efforts));
      // The independent route of this catalog has no "medium": the effort is kept, the model is never swapped for a lighter one.
      expect(config.models[plain.model].efforts.includes("medium") ? "medium" : "high").toBe(sized.effort);
    });

    it.each([["the string yes", "yes"], ["the string true", "true"], ["the number 1", 1], ["null", null], ["the number 42", 42]])(
      "refuses %s as delta_review with INVALID_INPUT", (_label, value) => {
        let caught: unknown;
        try {
          preview(review({ delta_review: value as never }));
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(PlanPreviewError);
        expect((caught as PlanPreviewError).structured).toMatchObject({ code: "INVALID_INPUT", details: { field: "delta_review" } });
      });

    it("F10: marks effort_pinned only for an explicit override.effort, never for a model- or harness-only override", () => {
      const roundOne = preview(review());
      expect(preview(review({ override: { effort: "high" } }))).toMatchObject({ effort_pinned: true, selection_source: "override" });
      const modelOnly = preview(review({ override: { model: roundOne.model } }));
      expect(modelOnly.selection_source).toBe("override");
      expect(modelOnly).not.toHaveProperty("effort_pinned");
      expect(preview(review({ override: { harness: roundOne.harness } }))).not.toHaveProperty("effort_pinned");
      expect(roundOne).not.toHaveProperty("effort_pinned");
      // Persisted with the plan node, so the runner reads it after a restart too.
      const record = buildPersistedPlanRecord(
        buildPlanPreview({ config: loadConfig(), subtasks: [review({ override: { effort: "high" } }), { ...review({ override: { model: roundOne.model } }), id: "m" }] }),
      );
      expect(record.nodes.r.effort_pinned).toBe(true);
      expect(record.nodes.m).not.toHaveProperty("effort_pinned");
    });

    it("F10a: a right-sized delta_review row keeps its routed effort as base_effort, persisted with the plan node", () => {
      expect(preview(review({ delta_review: true }), "high")).toMatchObject({ effort: "medium", base_effort: "high" });
      expect(preview(review({ task_type: "security", delta_review: true }), "xhigh")).toMatchObject({ effort: "medium", base_effort: "xhigh" });
      // Negative controls: a round-1 row, a pinned effort and a write row were never right-sized, so they carry no base_effort.
      expect(preview(review(), "high")).not.toHaveProperty("base_effort");
      expect(preview(review({ delta_review: true, override: { effort: "high" } }))).not.toHaveProperty("base_effort");
      expect(preview({ id: "w", title: "Write", task_type: "implementation", mode: "write", delta_review: true })).not.toHaveProperty("base_effort");
      const subtasks = [review({ delta_review: true }), { ...review(), id: "plain" }];
      const record = buildPersistedPlanRecord(buildPlanPreview({ config: loadConfig(), subtasks, ...routesFor(subtasks[0], "high") }));
      expect(record.nodes.r).toMatchObject({ effort: "medium", base_effort: "high" });
      expect(record.nodes.plain).not.toHaveProperty("base_effort");
    });
  });

  describe("planner acceptance", () => {
    const pipeline = (repairIsolation: "shared" | "worktree"): PlanSubtaskInput[] => [
      { id: "author", title: "Author", task_type: "implementation", mode: "write", scope: ["src/net/upload.ts"] },
      { id: "rev1", title: "Review", task_type: "review", mode: "readonly", depends_on: ["author"], cwd_from: "author", output: "verdict" },
      { id: "repair", title: "Repair", task_type: "implementation", mode: "write", isolation: repairIsolation, depends_on: ["rev1"], scope: ["src/net/upload.ts"] },
    ];

    it("plans a shared repair followed by a cwd_from-free confirmation reviewer", () => {
      const confirmation = buildConfirmationReviewSubtask({ repair_id: "repair", prior_review_ids: ["rev1"], round: 2, repair_isolation: "shared" });
      const plan = buildPlanPreview({ config: loadConfig(), subtasks: [...pipeline("shared"), confirmation] });
      expect(item(plan, "repair").isolation).toBe("shared");
      expect(item(plan, "review_r2").cwd_from).toBeUndefined();
    });

    it("still refuses a cwd_from reader of a shared-isolation repair", () => {
      const confirmation = buildConfirmationReviewSubtask({ repair_id: "repair", prior_review_ids: ["rev1"], round: 2 });
      let caught: unknown;
      try {
        buildPlanPreview({ config: loadConfig(), subtasks: [...pipeline("shared"), confirmation] });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PlanPreviewError);
      expect((caught as Error).message).toContain('a cwd_from target must use isolation "worktree"');
      const worktree = buildPlanPreview({ config: loadConfig(), subtasks: [...pipeline("worktree"), confirmation] });
      expect(item(worktree, "review_r2").cwd_from).toBe("repair");
    });
  });
});

describe("bounded_checker_scope preview advisory", () => {
  const run = (subtask: Partial<PlanSubtaskInput>) => {
    const plan = buildPlanPreview({ config: loadConfig(), subtasks: [{ id: "t", title: "Task", task_type: "implementation", mode: "write", ...subtask }] });
    return { plan, warning: item(plan, "t").warnings.find((warning) => warning.startsWith("bounded_checker_scope — ")) };
  };

  it("warns, advisory only, when a checker is built without acceptance bounds", () => {
    const { plan, warning } = run({ scope: ["src/runtime/guard.ts"] });
    expect(warning).toContain("t builds or reviews a guard");
    expect(warning).toContain("Advisory only");
    expect(plan.launchable).toBe(true);
    expect(run({ scope: ["src/inputValidator.ts"], acceptance: ["works well"] }).warning).toContain("a validator");
    expect(run({ title: "Write the config parser" }).warning).toContain("a parser");
    expect(run({ task_type: "review", mode: "readonly", title: "Review the lint classifiers" }).warning).toContain("a classifier");
  });

  it("stays quiet with explicit bounds, for other roles, and for words that only contain a checker name", () => {
    expect(run({ scope: ["src/runtime/guard.ts"], acceptance: ["blocks writes", "allows reads"] }).warning).toBeUndefined();
    expect(run({ scope: ["src/runtime/guard.ts"], acceptance: ["rejects paths outside the allowed roots"] }).warning).toBeUndefined();
    expect(run({ scope: ["src/runtime/guard.ts"], acceptance: ["handles `..` segments"] }).warning).toBeUndefined();
    expect(run({ task_type: "research", mode: "readonly", scope: ["src/runtime/guard.ts"] }).warning).toBeUndefined();
    expect(run({ scope: ["src/guardian.ts", "src/parsers-old/notes.md"] }).warning).toContain("a parser");
    expect(run({ scope: ["src/guardian.ts"] }).warning).toBeUndefined();
  });
});

describe("P2A review repairs: verdict contracts (M1-M7)", () => {
  /** Validating the returned structured verdict again (as persistence replay does) gives the same result. */
  const expectReplayStable = (result: ReturnType<typeof validate>, options: ContractValidationOptions): void => {
    expect(result.status).toBe("valid");
    expect(VerdictSchema.safeParse(result.structured).success).toBe(true);
    expect(validate(result.structured, options)).toEqual(result);
  };

  describe("M1: empty-rejection invariant after round normalization", () => {
    const demotedOnly = {
      decision: "block", reasons: [], spec_gaps: [],
      must_fix: [{ description: "Old naming issue in the helper", severity: "medium", provenance: "preexisting" }],
    };

    it("refuses a rejection that round 2 demotion would leave empty, and never auto-approves it", () => {
      expect(validate(demotedOnly).status).toBe("valid");
      const result = validate(demotedOnly, { round: 2 });
      expect(result.status).toBe("invalid");
      expect(result).not.toHaveProperty("structured");
      expect(errorsOf(result)).toContain("after round 2 delta normalization moved 1 out-of-delta must_fix item(s) to advisories");
      expect(errorsOf(result)).toContain('"block" requires at least one blocking must_fix item');
    });

    it("keeps a demoted rejection valid when reasons, spec_gaps or access denials still justify it, and replays it unchanged", () => {
      const byReasons = { ...demotedOnly, reasons: ["Preexisting issue only"] };
      expectReplayStable(validate(byReasons, { round: 2 }), { round: 2 });
      expect(validate(byReasons, { round: 2 }).structured).toMatchObject({ decision: "block", must_fix: [] });
      expectReplayStable(validate(demotedOnly, { round: 2, hasAccessDenials: true }), { round: 2, hasAccessDenials: true });
    });
  });

  describe("M2: advisories cap after demotion", () => {
    const advisories = (count: number) => Array.from({ length: count }, (_unused, index) => ({ description: `Advisory ${index}`, severity: "low" }));
    const verdict = (existing: number) => ({
      decision: "request_changes", reasons: ["one blocker left"], advisories: advisories(existing),
      must_fix: [
        { description: "Retry loop never stops in upload()", file: "src/net/upload.ts", severity: "medium" },
        { description: "Old style issue far away", file: "src/other.ts", severity: "medium", provenance: "out_of_delta" },
      ],
    });

    it("refuses a demotion that would push advisories past 200 instead of emitting 201 items", () => {
      const result = validate(verdict(200), { round: 2 });
      expect(result.status).toBe("invalid");
      expect(errorsOf(result)).toContain("advisories: demoting 1 out-of-delta must_fix item(s) in round 2 would leave 201 advisories");
      expect(errorsOf(result)).toContain("more than the 200 allowed");
    });

    it("accepts a demotion that reaches exactly 200 advisories and the result replays through the schema", () => {
      const result = validate(verdict(199), { round: 2 });
      expect((result.structured as VerdictContract).advisories).toHaveLength(200);
      expectReplayStable(result, { round: 2 });
    });
  });

  describe("M3: literal repair-scope paths and malformed globs", () => {
    const medium = (file: string): MustFixItem => ({ description: "Missing null check in the handler", severity: "medium", file });

    it.each(["app/[id]/page.tsx", "app/[z-a]/page.tsx"])("keeps %s in scope when the scope names it literally", (path) => {
      const input = verdictOf({ must_fix: [medium(path), medium(`./${path}`), medium("src/other.ts")] });
      const output = normalizeVerdictForRound(input, { round: 2, repairScope: [path] });
      expect(output.must_fix.map((entry) => entry.file)).toEqual([path, `./${path}`]);
      expect(output.advisories?.map((entry) => entry.file)).toEqual(["src/other.ts"]);
    });

    it("never throws a SyntaxError out of contract validation for an uncompilable glob", () => {
      const raw = { decision: "request_changes", reasons: ["r"], must_fix: [{ description: "Handler crashes on empty id", file: "app/x/page.tsx" }] };
      expect(() => validate(raw, { round: 2, repairScope: ["app/[z-a]/page.tsx"] })).not.toThrow();
      expect(validate(raw, { round: 2, repairScope: ["app/[z-a]/page.tsx"] })).toMatchObject({
        status: "valid", structured: { must_fix: [], advisories: [{ file: "app/x/page.tsx", blocking: false }] },
      });
    });

    it("normalizes interior dot segments and duplicate slashes before matching", () => {
      const output = normalizeVerdictForRound(verdictOf({ must_fix: [medium("src/./net//upload.ts")] }), { round: 2, repairScope: ["./src/net/**"] });
      expect(output.must_fix).toHaveLength(1);
      expect(output.advisories).toBeUndefined();
    });
  });

  describe("M5: closed[] normalization and synthetic blockers", () => {
    it("collapses closed[] whitespace like finding_id, deduplicates it, and removes open blocker IDs", () => {
      const input = verdictOf({
        must_fix: [{ description: "Retry loop never stops", finding_id: "F   open", severity: "medium" }],
        closed: ["  F  open ", "F open", "  F  done ", "F done", "F\tdone"],
      });
      expect(normalizeVerdictForRound(input).closed).toEqual(["F done"]);
      expect(validate(input).structured).toMatchObject({ closed: ["F done"] });
    });

    it("removes the ID of a synthetic blocker of a reasons-only or spec_gaps-only rejection from closed[]", () => {
      const byReason = verdictOf({ reasons: ["Tests are missing"], closed: [canonicalFindingId({ description: "Tests are missing" }), "F-x"] });
      expect(normalizeVerdictForRound(byReason).closed).toEqual(["F-x"]);
      const byGap = verdictOf({ reasons: [], spec_gaps: ["A2 is not implemented"], closed: [canonicalFindingId({ description: "A2 is not implemented" })] });
      expect(normalizeVerdictForRound(byGap).closed).toEqual([]);
      const deniedId = canonicalFindingId({ description: "Rejection after tool/access denials" });
      const denied = verdictOf({ reasons: [], closed: [deniedId, "F-y"] });
      expect(normalizeVerdictForRound(denied, { hasAccessDenials: true }).closed).toEqual(["F-y"]);
      expect(validate(denied, { hasAccessDenials: true }).structured).toMatchObject({ closed: ["F-y"] });
    });

    it("removes a closed ID that names the synthetic blocker left after round 2 demotion", () => {
      const input = verdictOf({
        reasons: ["Out of delta only"], must_fix: [{ description: "Old style issue", provenance: "preexisting" }],
        closed: [canonicalFindingId({ description: "Out of delta only" })],
      });
      expect(normalizeVerdictForRound(input, { round: 2 }).closed).toEqual([]);
    });
  });

  describe("M6: canonicalFindingId keeps ports and normalizes dot segments", () => {
    const id = (description: string, file?: string) => canonicalFindingId({ description, ...(file ? { file } : {}) });

    it.each([
      ["Drops connections to localhost:443", "Drops connections to localhost:8080"],
      ["Binds 127.0.0.1:8080 instead of the configured port", "Binds 127.0.0.1:9090 instead of the configured port"],
      ["Calls example.com:443 directly", "Calls example.com:8443 directly"],
      ["Fetches http://api.internal:8080/health without a timeout", "Fetches http://api.internal:8081/health without a timeout"],
    ])("separates %s from %s", (left, right) => {
      expect(id(left)).not.toBe(id(right));
    });

    it("strips source-code line locations only", () => {
      expect(id("Null deref in foo.ts:42")).toBe(id("Null deref in foo.ts:7"));
      expect(id("Null deref at src/a.js:12:5")).toBe(id("Null deref at src/a.js:3:1"));
      expect(id("Null deref (line 42)")).toBe(id("Null deref (line 9)"));
      expect(id("Null deref at L42")).toBe(id("Null deref"));
      expect(id("See upload.ts#L12-L20 for the leak")).toBe(id("See upload.ts#L40 for the leak"));
      // URL authorities whose TLD happens to match a source extension (.rs, .go, .sh) must preserve their port (including scheme-relative URLs).
      expect(id("Calls https://api.rs:443/check")).not.toBe(id("Calls https://api.rs:8080/check"));
      expect(id("Calls api.rs:443/check")).not.toBe(id("Calls api.rs:8080/check"));
      expect(id("Calls //api.rs:443?check")).not.toBe(id("Calls //api.rs:8080?check"));
    });

    it("gives src/./net/a.ts, ./src/net/./a.ts and src/net/a.ts the same ID", () => {
      const reference = id("Leaks the socket", "src/net/a.ts");
      for (const file of ["src/./net/a.ts", "./src/net/./a.ts", "src//net/a.ts", "src\\net\\a.ts"]) expect(id("Leaks the socket", file), file).toBe(reference);
      expect(id("Leaks the socket", "src/../net/a.ts")).not.toBe(reference);
    });
  });

  describe("M7: grounded heuristic separates reviewer access failures from product defects", () => {
    const grounded = (fields: MustFixItem, hasAccessDenials = false) =>
      extractCanonicalBlockers(verdictOf({ must_fix: [fields] }), { hasAccessDenials })[0].grounded;

    it("grounds a product defect that says the software cannot read something", () => {
      const defect: MustFixItem = {
        description: "Parser cannot read valid CSV rows", file: "src/csv.ts", evidence: "parse('a,b\\n1,2') returns [] in csv.test.ts",
      };
      expect(grounded(defect)).toBe(true);
      expect(grounded(defect, true)).toBe(true);
      expect(grounded({ description: "Upload cannot open files larger than 2 GB", file: "src/net/upload.ts" })).toBe(true);
      expect(grounded({
        description: "Sandbox rejects valid relative paths as outside_cwd", file: "src/runtime/guard.ts", evidence: "guard.test.ts fails on ./a.ts",
      })).toBe(true);
      expect(grounded({
        description: "Sandbox returned outside_cwd for a valid relative path", file: "src/runtime/guard.ts", evidence: "guard.test.ts fails on ./a.ts",
      })).toBe(true);
    });

    it.each([
      "I was denied access to src/a.ts",
      "Access to src/a.ts was denied during review",
      "Access to `src/my file.ts` was denied during review",
      "Cannot inspect src/a.ts due to sandbox/permission denied",
      "Reading src/a.ts failed with tool_not_allowed",
      "The path src/a.ts is outside_cwd for this run",
      "Unable to access/read files in this sandbox",
      "We could not open src/a.ts to check the change",
      "Could not read the repository files to verify the change",
    ])("never grounds the reviewer access failure %j, even with a file", (description) => {
      expect(grounded({ description, file: "src/a.ts", evidence: "tool error" })).toBe(false);
    });

    it("rejects normalized verdicts whose serialized JSON exceeds the 262,144-char replay cap (M1)", () => {
      // 200 demotable findings whose serialization fits just under 262,144 chars before round-2 demotion adds `"blocking":false` to each.
      const basePayload = {
        decision: "request_changes" as const,
        reasons: ["r"],
        must_fix: Array.from({ length: 200 }, (_unused, index) => ({
          description: `Item ${String(index).padStart(3, "0")} ${"a".repeat(1232)}`,
          severity: "medium" as const,
          provenance: "preexisting" as const,
        })),
      };
      const rawBoundary = JSON.stringify(basePayload);
      expect(rawBoundary.length).toBeLessThanOrEqual(262_144);
      expect(rawBoundary.length).toBeGreaterThan(260_000);
      const overflow = extractAndValidateContract("verdict", rawBoundary, [], { round: 2 });
      expect(overflow.status).toBe("invalid");
      expect(overflow.errors?.join(" ")).toContain("262144");
      // Just below the post-normalization cap stays valid and replays cleanly.
      const fittingPayload = {
        decision: "request_changes" as const,
        reasons: ["r"],
        must_fix: Array.from({ length: 200 }, (_unused, index) => ({
          description: `Item ${String(index).padStart(3, "0")} ${"a".repeat(1190)}`,
          severity: "medium" as const,
          provenance: "preexisting" as const,
        })),
      };
      const fitting = extractAndValidateContract("verdict", JSON.stringify(fittingPayload), [], { round: 2 });
      expect(fitting.status).toBe("valid");
      expect(extractAndValidateContract("verdict", JSON.stringify(fitting.structured), [], { round: 2 }).status).toBe("valid");
    });
  });
});

describe("P2A review repairs: workflows (M8-M12)", () => {
  const caught = (action: () => unknown): WorkflowSpecError => {
    try {
      action();
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowSpecError);
      return error as WorkflowSpecError;
    }
    throw new Error("expected a WorkflowSpecError");
  };

  describe("M8: explicit IDs are reserved before implicit ones", () => {
    it("allocates the smallest free ID to implicit criteria", () => {
      expect(acceptanceCriterionIds(["[A2] explicit", "implicit"])).toEqual(["A2", "A1"]);
      expect(acceptanceCriterionIds(["a", "[A1] x", "b", "[A3] y", "c"])).toEqual(["A2", "A1", "A4", "A3", "A5"]);
      const ids = acceptanceCriterionIds(["one", "[A2] two", "three", "[A4] four"]);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("diagnoses a duplicate explicit ID with INVALID_INPUT, also when no stage prompt is generated", () => {
      const direct = caught(() => acceptanceCriterionIds(["[A2] first", "[A2] second"]));
      expect(direct.code).toBe("INVALID_INPUT");
      expect(direct.message).toContain("Acceptance criteria 1 and 2 both declare the explicit acceptance ID [A2]");
      expect(direct.details).toMatchObject({ field: "workflow.acceptance", acceptance_id: "A2" });
      const untitled = caught(() => expandWorkflow({ kind: "two_stage_review", acceptance: ["[A1] a", "[A1] b"] }));
      expect(untitled.code).toBe("INVALID_INPUT");
      const unifiedSpec: WorkflowSpec = {
        kind: "two_stage_review", layout: "unified", acceptance: ["[A1] shared"],
        deliverables: [{ id: "a", title: "A", acceptance: ["[A1] clash"] }, { id: "b", title: "B" }],
      };
      expect(caught(() => expandWorkflow(unifiedSpec)).details).toMatchObject({ field: "workflow.deliverables.acceptance", acceptance_id: "A1" });
    });
  });

  describe("M9: one criterion-to-ID mapping across a unified pipeline", () => {
    const workflow: WorkflowSpec = {
      kind: "two_stage_review", layout: "unified", coherence: true, visual_review: true, title: "Templates", prompt: "Build both templates.",
      acceptance: ["passes lint"],
      deliverables: [
        { id: "t1", title: "T1", acceptance: ["[A1] t1 renders"] },
        { id: "t2", title: "T2", acceptance: ["t2 renders", "t2 is responsive"] },
      ],
    };

    it("renders the same IDs to the author, every reviewer and the coherence review, with the criteria text intact", () => {
      const subtasks = expandWorkflow(workflow).subtasks;
      expect(subtasks.map((node) => node.id)).toEqual(["author", "spec_review", "code_review", "ui_review", "coherence"]);
      for (const node of subtasks) {
        const prompt = promptOf(subtasks, node.id);
        expect(prompt, node.id).toContain("Acceptance:\n- [A1] t1 renders\n");
        expect(prompt, node.id).toContain("Acceptance:\n- t2 renders (A3)\n- t2 is responsive (A4)");
        expect(prompt, node.id).not.toContain("[A1] t1 renders (A1)");
        if (node.id === "author") {
          expect(prompt).toContain("Acceptance IDs, in the order of the acceptance criteria list: A2, A1, A3, A4.");
        } else {
          // The shared criterion is A2 everywhere, never a locally recomputed A1 that would clash with t1's explicit [A1].
          expect(prompt, node.id).toContain("Acceptance criteria:\n- passes lint\nAlso verify each deliverable's Acceptance criteria listed above.\n" +
            "Acceptance IDs, in the order listed: A2. Each deliverable's criteria above carry their acceptance ID in parentheses.");
        }
      }
      expect(subtasks[0].acceptance).toEqual(["passes lint", "[t1] [A1] t1 renders", "[t2] t2 renders", "[t2] t2 is responsive"]);
    });

    it("filters blank criteria before deliverable tagging so author acceptance and positional IDs stay aligned (M9)", () => {
      const withBlank: WorkflowSpec = {
        kind: "two_stage_review", layout: "unified", title: "Templates", prompt: "Build.",
        acceptance: ["passes lint", "   "],
        deliverables: [
          { id: "one", title: "One", acceptance: ["   ", "one renders"] },
          { id: "two", title: "Two", acceptance: ["two renders"] },
        ],
      };
      const subtasks = expandWorkflow(withBlank).subtasks;
      const author = subtasks.find((node) => node.id === "author")!;
      expect(author.acceptance).toEqual(["passes lint", "[one] one renders", "[two] two renders"]);
      expect(author.prompt).toContain("Acceptance IDs, in the order of the acceptance criteria list: A1, A2, A3.");
    });

    it("numbers deliverable-only criteria once and points every stage at them", () => {
      const subtasks = expandWorkflow({ ...workflow, acceptance: undefined, kind: "research_review", visual_review: undefined }).subtasks;
      for (const id of ["verify", "coherence"]) {
        const prompt = promptOf(subtasks, id);
        expect(prompt, id).toContain("Acceptance criteria: each deliverable's Acceptance criteria listed above.\n" +
          "Each deliverable's criteria above carry their acceptance ID in parentheses.");
        expect(prompt, id).toContain("- [A1] t1 renders\n");
        expect(prompt, id).toContain("- t2 renders (A2)\n- t2 is responsive (A3)");
      }
    });
  });

  describe("M10: round-one closing guidance on spec_critic and verify", () => {
    it.each<[WorkflowSpec["kind"], string]>([["spec_driven", "spec_critic"], ["research_review", "verify"]])("%s.%s", (kind, id) => {
      const prompt = promptOf(expandWorkflow(spec(kind)).subtasks, id);
      expect(prompt).toContain("Round 1 is exhaustive: report ALL blocking findings now (critical and high always block)");
      expect(prompt).toContain("put non-blocking nits in advisories");
      expect(prompt.endsWith("Reply in English.")).toBe(true);
    });
  });

  describe("M11: generated guidance stays under the 65,536-byte stored-prompt cap", () => {
    const STORED_PROMPT_CAP = 65_536;
    const CRITERION_BYTES = 64_800;
    const criterion = "Rejects every malformed row ".padEnd(CRITERION_BYTES, "r");

    it("fits a two_stage_review titled Task with one 64,800-byte criterion and still plans it", () => {
      expect(Buffer.byteLength(criterion, "utf8")).toBe(CRITERION_BYTES);
      const workflow: WorkflowSpec = { kind: "two_stage_review", title: "Task", acceptance: [criterion] };
      const subtasks = expandWorkflow(workflow).subtasks;
      for (const id of ["spec_review", "code_review"]) {
        const prompt = promptOf(subtasks, id);
        expect(Buffer.byteLength(prompt, "utf8"), id).toBeLessThanOrEqual(STORED_PROMPT_CAP);
        expect(prompt, id).toContain(`Acceptance criteria:\n- ${criterion}\nAcceptance IDs: A1.`);
        expect(prompt, id).toContain("Round 1 is exhaustive");
        expect(prompt.endsWith("Reply in English."), id).toBe(true);
      }
      const plan = buildPlanPreview({ config: loadConfig(), workflow });
      expect(plan.items.map((entry) => entry.id)).toEqual(["author", "spec_review", "code_review"]);
      for (const entry of plan.items.filter((row) => row.prompt !== undefined)) {
        expect(Buffer.byteLength(entry.prompt!, "utf8"), entry.id).toBeLessThanOrEqual(STORED_PROMPT_CAP);
      }
    });

    it("keeps the verbose ID line and closing whenever they fit", () => {
      const prompt = promptOf(expandWorkflow(spec("two_stage_review")).subtasks, "spec_review");
      expect(prompt).toContain("Acceptance IDs, in the order listed: A1, A2. Cite them as requirement_id");
      expect(prompt).toContain("Check each acceptance criterion one by one");
    });
  });

  describe("M12: truthful shared-repair delta and confirmation prompts", () => {
    const base: Pick<DeltaReviewInput, "repair_id" | "prior_review_ids" | "round"> = { repair_id: "repair", prior_review_ids: ["rev1"], round: 2 };
    const sharedNote = "If no diff artifact is attached, inspect the shared checkout directly against the prior verdicts.";

    it("keeps the diff edge and says the diff is present only if captured", () => {
      const nodes = [
        ...buildDeltaReviewSubtasks({ ...base, repair_isolation: "shared" }),
        ...buildDeltaReviewSubtasks({ ...base, repair_isolation: "shared", review_mode: "unified" }),
        buildConfirmationReviewSubtask({ ...base, repair_isolation: "shared" }),
      ];
      for (const node of nodes) {
        expect(node.inputs, node.id).toContainEqual({ from: "repair", part: "diff" });
        expect(node.prompt, node.id).toContain("the repair diff if one was captured");
        expect(node.prompt, node.id).toContain(sharedNote);
        expect(node.prompt, node.id).not.toContain("holds the repair diff");
      }
    });

    it("leaves worktree prompts unchanged", () => {
      for (const node of [...buildDeltaReviewSubtasks({ ...base }), buildConfirmationReviewSubtask({ ...base })]) {
        expect(node.prompt, node.id).toContain("<upstream_artifacts> holds the repair diff and the previous");
        expect(node.prompt, node.id).not.toContain(sharedNote);
      }
    });
  });
});

describe("P2A review repairs: bounded_checker_scope precision (M13)", () => {
  const WARNING_PREFIX = "bounded_checker_scope — ";
  const warningOf = (plan: { items: PlanPreviewItem[] }, id: string) => item(plan, id).warnings.find((warning) => warning.startsWith(WARNING_PREFIX));
  const run = (subtask: Partial<PlanSubtaskInput>, locale: "en" | "ru" = "en") => {
    const plan = buildPlanPreview({ config: loadConfig(), locale, subtasks: [{ id: "t", title: "Task", task_type: "implementation", mode: "write", ...subtask }] });
    return { plan, warning: warningOf(plan, "t") };
  };

  it("1: checks effective criteria, including those propagated from the workflow or embedded in a reviewer prompt", () => {
    const bounded = buildPlanPreview({ config: loadConfig(), workflow: { kind: "two_stage_review", title: "Build a parser", acceptance: ["rejects blank files"] } });
    for (const id of ["author", "spec_review", "code_review"]) expect(warningOf(bounded, id), id).toBeUndefined();
    const unbounded = buildPlanPreview({ config: loadConfig(), workflow: { kind: "two_stage_review", title: "Build a parser" } });
    expect(warningOf(unbounded, "code_review")).toContain("a parser");
    const prompt = "Review the parser change.\n\nAcceptance criteria:\n- rejects blank files\nAcceptance IDs, in the order listed: A1.";
    expect(run({ task_type: "review", mode: "readonly", title: "Review the parser", prompt }).warning).toBeUndefined();
    expect(run({ task_type: "review", mode: "readonly", title: "Review the parser", prompt: "Review the parser change." }).warning).toContain("a parser");
  });

  it("2: ignores documentation and copy tasks", () => {
    expect(run({ title: "Update parser documentation" }).warning).toBeUndefined();
    expect(run({ title: "Document guard behavior" }).warning).toBeUndefined();
    expect(run({ title: "Write the parser", scope: ["docs/**"] }).warning).toBeUndefined();
    expect(run({ title: "Write the parser", scope: ["docs/parser.md", "*.md"] }).warning).toBeUndefined();
    expect(run({ title: "Document guard behavior", scope: ["src/runtime/guard.ts"] }).warning).toContain("a guard");
  });

  it("3: ignores acceptance ID digits", () => {
    expect(run({ title: "Write the config parser", acceptance: ["[A1] works well"] }).warning).toContain("a parser");
    expect(run({ title: "Write the config parser", acceptance: ["A1: works well"] }).warning).toContain("a parser");
    expect(run({ title: "Write the config parser", acceptance: ["[A1] rejects lines over 4096 bytes"] }).warning).toBeUndefined();
  });

  it("4: recognizes Russian acceptance and rejection bounds", () => {
    expect(run({ title: "Write the config parser", acceptance: ["Отклоняет пустые строки"] }).warning).toBeUndefined();
    expect(run({ title: "Write the config parser", acceptance: ["Принимает только UTF-8"] }).warning).toBeUndefined();
    expect(run({ title: "Write the config parser", acceptance: ["Работает хорошо"] }).warning).toContain("a parser");
  });

  it("5: stays advisory only in both locales", () => {
    const en = run({ title: "Write the config parser" });
    expect(en.warning).toContain("Advisory only: the plan stays launchable");
    expect(en.plan.launchable).toBe(true);
    const ru = run({ title: "Write the config parser" }, "ru");
    expect(ru.warning).toContain("Только совет: план остаётся запускаемым");
    expect(ru.plan.launchable).toBe(true);
    expect(run({ title: "Write the config parser", acceptance: ["Отклоняет пустые строки"] }, "ru").warning).toBeUndefined();
  });

  it("6: isolates per-deliverable criteria so one deliverable's bounds never silence another's warning (M13)", () => {
    const plan = buildPlanPreview({
      config: loadConfig(),
      workflow: {
        kind: "two_stage_review",
        layout: "per_deliverable",
        deliverables: [
          { id: "parser", title: "Build a parser", scope: ["src/parser.ts"] },
          { id: "indexer", title: "Build an indexer", scope: ["src/indexer.ts"], acceptance: ["Rejects duplicate names"] },
        ],
      },
    });
    for (const id of ["parser.author", "parser.spec_review", "parser.code_review"]) {
      expect(warningOf(plan, id), id).toContain("a parser");
    }
    expect(warningOf(plan, "indexer.author")).toBeUndefined();
  });
});
