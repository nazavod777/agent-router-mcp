import { describe, expect, it } from "vitest";
import { toStrictCodexOutputSchema } from "../../src/adapters/codex.js";
import {
  CONTRACT_KINDS,
  buildContractRepairPrompt,
  buildContractSystemContext,
  contractJsonSchema,
  extractAndValidateContract,
  isContractKind,
  type ContractKind,
} from "../../src/runtime/contracts.js";

const FENCE = "```";

const VALID: Record<ContractKind, unknown> = {
  findings: {
    items: [{ id: "F1", severity: "high", file: "src/a.ts", line: 12, requirement_id: "R1", claim: "Missing check", evidence: "line 12 skips validation" }],
    verdict: "concerns",
    summary: "One issue.",
  },
  verdict: {
    decision: "request_changes",
    reasons: ["R2 is not covered"],
    must_fix: [{ id: "M1", requirement_id: "R2", file: "src/b.ts", line: 3, description: "Handle the empty list" }],
    spec_gaps: ["R2"],
    extra_scope: ["Unrequested rename"],
  },
  patch_report: {
    files_changed: ["src/a.ts"],
    requirements_covered: ["R1"],
    checks_run: ["npm test"],
    checks_passed: true,
    open_issues: [],
    verification_source: "self_reported",
  },
  plan: {
    steps: [
      { id: "S1", title: "Add schema", task_type: "implementation", mode: "write", depends_on: [], scope: ["src/"], acceptance: ["tests pass"] },
      { id: "S2", title: "Review", depends_on: ["S1"] },
    ],
    risks: ["Schema drift"],
    rejected_options: ["Rewrite everything"],
  },
  judge: {
    winner: "A",
    ranking: ["A", "B"],
    per_candidate: {
      A: { spec_compliance: 9, correctness: 8, risk: 2, test_evidence: "all tests pass", notes: "clean" },
      B: { spec_compliance: 6, correctness: 7, risk: 5, test_evidence: "no tests" },
    },
    graft_notes: ["Reuse B's error message"],
  },
};

function block(value: unknown, tag = "orch_result"): string {
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return `${FENCE}${tag}\n${body}\n${FENCE}`;
}

function answer(value: unknown): string {
  return `Done.\n\n${block(value)}\n`;
}

describe("contract kinds", () => {
  it("lists the five contracts and recognizes only them", () => {
    expect(CONTRACT_KINDS).toEqual(["findings", "verdict", "patch_report", "plan", "judge"]);
    for (const kind of CONTRACT_KINDS) expect(isContractKind(kind)).toBe(true);
    for (const value of ["review", "", "Findings", undefined, null, 1, {}, ["findings"]]) expect(isContractKind(value)).toBe(false);
  });
});

describe("extractAndValidateContract", () => {
  it.each(CONTRACT_KINDS)("accepts a valid %s block", (kind) => {
    const result = extractAndValidateContract(kind, answer(VALID[kind]));
    expect(result).toEqual({ status: "valid", structured: VALID[kind] });
  });

  it("matches the tag case-insensitively with spaces, CRLF line endings, and a byte order mark", () => {
    const raw = `\uFEFFText\r\n${FENCE}  ORCH_Result  \r\n${JSON.stringify(VALID.plan)}\r\n${FENCE}  \r\n`;
    expect(extractAndValidateContract("plan", raw)).toEqual({ status: "valid", structured: VALID.plan });
  });

  it("tolerates a byte order mark and trailing commas inside the block, and keeps commas inside strings", () => {
    const body = '\uFEFF{"items": [{"severity": "low", "claim": "a, ]", "evidence": "b, }",},], "verdict": "pass",}';
    const result = extractAndValidateContract("findings", block(body));
    expect(result.status).toBe("valid");
    expect(result.structured).toEqual({ items: [{ severity: "low", claim: "a, ]", evidence: "b, }" }], verdict: "pass" });
  });

  it("reads only the last block, so an earlier quoted block cannot spoof the result", () => {
    const spoof = { ...(VALID.verdict as object), decision: "approve" };
    const raw = `The tool printed this example:\n${block(spoof)}\n\nMy real answer:\n${block(VALID.verdict)}\n`;
    expect(extractAndValidateContract("verdict", raw)).toEqual({ status: "valid", structured: VALID.verdict });
  });

  it("does not fall back to an earlier valid block when the last one is invalid", () => {
    const raw = `${block(VALID.verdict)}\n\n${block({ decision: "approve" })}`;
    const result = extractAndValidateContract("verdict", raw);
    expect(result.status).toBe("invalid");
    expect(result.structured).toBeUndefined();
  });

  it("treats a last block that is never closed as invalid even when an earlier block is valid", () => {
    const raw = `${block(VALID.plan)}\n\n${FENCE}orch_result\n{"steps": [`;
    const result = extractAndValidateContract("plan", raw);
    expect(result.status).toBe("invalid");
    expect(result.errors?.[0]).toContain("not closed");
  });

  it("lets a final block win over an earlier unterminated one", () => {
    const raw = `${FENCE}orch_result\n{"steps": [\n\nRetrying:\n${block(VALID.plan)}`;
    expect(extractAndValidateContract("plan", raw)).toEqual({ status: "valid", structured: VALID.plan });
  });

  it("ignores blocks with other tags", () => {
    expect(extractAndValidateContract("plan", block(VALID.plan, "json"))).toEqual({ status: "missing" });
    expect(extractAndValidateContract("plan", block(VALID.plan, "orch_results"))).toEqual({ status: "missing" });
  });

  it("accepts a raw JSON-only answer without fences", () => {
    for (const kind of CONTRACT_KINDS) {
      const raw = `\n  ${JSON.stringify(VALID[kind])}\n`;
      expect(extractAndValidateContract(kind, raw)).toEqual({ status: "valid", structured: VALID[kind] });
    }
  });

  it("rejects raw JSON that is an object but does not match the contract", () => {
    const result = extractAndValidateContract("verdict", '{"hello": "world"}');
    expect(result.status).toBe("invalid");
    expect(result.errors?.length).toBeGreaterThan(0);
  });

  it("reports missing when there is no block and the output is not a JSON object", () => {
    expect(extractAndValidateContract("plan", "I changed the files.")).toEqual({ status: "missing" });
    expect(extractAndValidateContract("plan", "")).toEqual({ status: "missing" });
    expect(extractAndValidateContract("plan", "Use {braces} like this: {not json}")).toEqual({ status: "missing" });
    expect(extractAndValidateContract("plan", JSON.stringify([VALID.plan]))).toEqual({ status: "missing" });
  });

  it("reports malformed JSON as invalid with a short error", () => {
    const result = extractAndValidateContract("plan", block('{"steps": [oops'));
    expect(result.status).toBe("invalid");
    expect(result.errors).toHaveLength(1);
    expect(result.errors?.[0]).toContain("not valid JSON");
    expect(result.structured).toBeUndefined();
  });

  it("reports an empty block as invalid", () => {
    expect(extractAndValidateContract("plan", `${FENCE}orch_result\n${FENCE}`).status).toBe("invalid");
  });

  it("reports schema violations with the path, capped at eight errors", () => {
    const one = extractAndValidateContract("findings", block({ items: [{ severity: "urgent", claim: "x", evidence: "y" }], verdict: "pass" }));
    expect(one.status).toBe("invalid");
    expect(one.errors?.some((error) => error.startsWith("items.0.severity:"))).toBe(true);

    const items = Array.from({ length: 20 }, () => ({ severity: "nope", claim: 1, evidence: 2 }));
    const many = extractAndValidateContract("findings", block({ items, verdict: "maybe" }));
    expect(many.status).toBe("invalid");
    expect(many.errors).toHaveLength(8);
  });

  it("rejects a judge score outside the allowed range and a non-integer line number", () => {
    const judge = structuredClone(VALID.judge) as { per_candidate: Record<string, { risk: number }> };
    judge.per_candidate.A.risk = 11;
    expect(extractAndValidateContract("judge", answer(judge)).status).toBe("invalid");
    const findings = structuredClone(VALID.findings) as { items: Array<{ line: number }> };
    findings.items[0].line = 1.5;
    expect(extractAndValidateContract("findings", answer(findings)).status).toBe("invalid");
  });

  it("rejects an oversized block and JSON nested too deeply", () => {
    const huge = extractAndValidateContract("plan", block(`{"risks": ["${"x".repeat(300_000)}"]}`));
    expect(huge.status).toBe("invalid");
    expect(huge.errors?.[0]).toContain("larger than");

    const deep = extractAndValidateContract("plan", block(`${"[".repeat(40)}${"]".repeat(40)}`));
    expect(deep.status).toBe("invalid");
    expect(deep.errors?.[0]).toContain("nested deeper");
  });

  it("drops unknown keys and a __proto__ key instead of polluting the result", () => {
    const body = '{"decision": "approve", "reasons": [], "must_fix": [], "extra": 1, "__proto__": {"polluted": true}}';
    const result = extractAndValidateContract("verdict", block(body));
    expect(result.status).toBe("valid");
    expect(result.structured).toEqual({ decision: "approve", reasons: [], must_fix: [] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("judge label domain", () => {
  const score = { spec_compliance: 7, correctness: 7, risk: 2, test_evidence: "tests pass" };
  const judgeOf = (overrides: Record<string, unknown>) => ({
    winner: "A", ranking: ["A", "B"], per_candidate: { A: score, B: score }, ...overrides,
  });
  const errorsOf = (result: { errors?: string[] }) => (result.errors ?? []).join(" | ");

  it("rejects a winner with an empty per_candidate map", () => {
    const result = extractAndValidateContract("judge", answer(judgeOf({ ranking: ["A"], per_candidate: {} })));
    expect(result.status).toBe("invalid");
    expect(errorsOf(result)).toContain("at least one candidate");
  });

  it("rejects a winner that is not scored or not ranked", () => {
    const unscored = extractAndValidateContract("judge", answer(judgeOf({ winner: "C", ranking: ["C", "A", "B"] })));
    expect(unscored.status).toBe("invalid");
    expect(errorsOf(unscored)).toContain('"C" is not a key of per_candidate');
    const unranked = extractAndValidateContract("judge", answer(judgeOf({ ranking: ["B"] })));
    expect(unranked.status).toBe("invalid");
    expect(errorsOf(unranked)).toContain('must include the winner "A"');
  });

  it('accepts winner "none" with no scores when no labels are expected', () => {
    const result = extractAndValidateContract("judge", answer({ winner: "none", ranking: [], per_candidate: {} }));
    expect(result.status).toBe("valid");
  });

  it("accepts labels inside the expected domain, including winner none", () => {
    const options = { expectedLabels: ["A", "B"] };
    expect(extractAndValidateContract("judge", answer(judgeOf({})), [], options).status).toBe("valid");
    expect(extractAndValidateContract("judge", answer(judgeOf({ winner: "none", ranking: ["B", "A"] })), [], options).status).toBe("valid");
  });

  it("rejects a winner, ranking label, or scored label outside the expected domain", () => {
    const options = { expectedLabels: ["A", "B"] };
    const foreignWinner = judgeOf({ winner: "Z", ranking: ["Z", "A", "B"], per_candidate: { A: score, B: score, Z: score } });
    const badWinner = extractAndValidateContract("judge", answer(foreignWinner), [], options);
    expect(badWinner.status).toBe("invalid");
    expect(errorsOf(badWinner)).toContain('winner: "Z" is not one of the candidate labels');
    expect(errorsOf(badWinner)).toContain("ranking: unknown candidate labels Z");
    expect(errorsOf(badWinner)).toContain("per_candidate: unknown candidate labels Z");

    const badRanking = extractAndValidateContract("judge", answer(judgeOf({ ranking: ["A", "B", "Q"] })), [], options);
    expect(badRanking.status).toBe("invalid");
    expect(errorsOf(badRanking)).toContain("ranking: unknown candidate labels Q");
  });

  it("rejects a judge that leaves an expected candidate unscored", () => {
    const result = extractAndValidateContract("judge", answer(judgeOf({ per_candidate: { A: score } })), [], { expectedLabels: ["A", "B"] });
    expect(result.status).toBe("invalid");
    expect(errorsOf(result)).toContain("missing scores for candidate labels B");
  });

  it("applies the domain check to a raw JSON-only answer too", () => {
    const raw = JSON.stringify(judgeOf({ winner: "C", ranking: ["C"], per_candidate: { C: score } }));
    expect(extractAndValidateContract("judge", raw).status).toBe("valid");
    expect(extractAndValidateContract("judge", raw, [], { expectedLabels: ["A", "B"] }).status).toBe("invalid");
  });
});

describe("patch_report provenance", () => {
  const base = { files_changed: ["a.ts"], checks_run: [], checks_passed: null, open_issues: [] };

  it.each([
    ["omitted", base],
    ["self_reported", { ...base, verification_source: "self_reported" }],
    ["host", { ...base, verification_source: "host" }],
    ["sandbox", { ...base, verification_source: "sandbox_verified" }],
    ["an object", { ...base, verification_source: { by: "host" } }],
    ["null", { ...base, verification_source: null }],
  ])("forces self_reported when the worker passes %s", (_label, input) => {
    const result = extractAndValidateContract("patch_report", answer(input));
    expect(result.status).toBe("valid");
    expect(result.structured).toEqual({ ...base, verification_source: "self_reported" });
  });

  it("forces self_reported for a raw JSON-only answer too", () => {
    const result = extractAndValidateContract("patch_report", JSON.stringify({ ...base, verification_source: "host" }));
    expect(result.structured).toMatchObject({ verification_source: "self_reported" });
  });

  it("requires checks_passed to be a boolean or null", () => {
    expect(extractAndValidateContract("patch_report", answer({ ...base, checks_passed: "yes" })).status).toBe("invalid");
    expect(extractAndValidateContract("patch_report", answer({ ...base, checks_passed: false })).status).toBe("valid");
  });
});

describe("secret redaction", () => {
  const TOKEN = "sk-abcdef1234567890abcdef";
  const CUSTOM = "custom-secret-value-42";

  it("redacts every nested string, array element, and key before returning structured", () => {
    const plan = {
      steps: [{ id: "S1", title: `Use ${TOKEN} here`, scope: [`path/${CUSTOM}`], acceptance: ["Authorization: Bearer abc.def.ghi"] }],
      risks: [`leak ${CUSTOM}`],
      rejected_options: [],
    };
    const result = extractAndValidateContract("plan", answer(plan), [CUSTOM]);
    expect(result.status).toBe("valid");
    const serialized = JSON.stringify(result.structured);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(CUSTOM);
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).toContain("[REDACTED]");
  });

  it("redacts secrets inside judge candidate labels and nested records", () => {
    const judge = {
      winner: "A",
      ranking: ["A"],
      // The winner must be a scored candidate, so "A" is scored alongside the secret-bearing label.
      per_candidate: {
        A: { spec_compliance: 2, correctness: 2, risk: 1, test_evidence: "ok" },
        [`A-${CUSTOM}`]: { spec_compliance: 1, correctness: 1, risk: 1, test_evidence: `ran with ${TOKEN}` },
      },
    };
    const result = extractAndValidateContract("judge", answer(judge), [CUSTOM]);
    expect(result.status).toBe("valid");
    expect(JSON.stringify(result.structured)).not.toMatch(new RegExp(`${TOKEN}|${CUSTOM}`));
  });

  it("keeps secrets out of error messages", () => {
    const syntax = extractAndValidateContract("plan", block(`{"steps": [${TOKEN} ${CUSTOM}`), [CUSTOM]);
    expect(syntax.status).toBe("invalid");
    expect(JSON.stringify(syntax.errors)).not.toMatch(new RegExp(`${TOKEN}|${CUSTOM}`));

    const schema = extractAndValidateContract("plan", block({ [CUSTOM]: 1, steps: "x" }), [CUSTOM]);
    expect(schema.status).toBe("invalid");
    expect(JSON.stringify(schema.errors)).not.toContain(CUSTOM);
  });
});

describe("prompts", () => {
  it.each(CONTRACT_KINDS)("builds a system context for %s that names the fence and the shape", (kind) => {
    const context = buildContractSystemContext(kind);
    expect(context).toContain("```orch_result");
    expect(context).toContain(kind);
    expect(context).toContain("JSON shape:");
    expect(context).toBe(buildContractSystemContext(kind));
  });

  it("describes the distinguishing fields of each contract", () => {
    expect(buildContractSystemContext("findings")).toContain('"severity"');
    expect(buildContractSystemContext("verdict")).toContain('"must_fix"');
    expect(buildContractSystemContext("patch_report")).toContain("self_reported");
    expect(buildContractSystemContext("plan")).toContain('"rejected_options"');
    expect(buildContractSystemContext("judge")).toContain('"per_candidate"');
  });

  it.each(CONTRACT_KINDS)("builds a deterministic repair prompt for %s", (kind) => {
    const prompt = buildContractRepairPrompt(kind);
    expect(prompt).toContain("```orch_result");
    expect(prompt).toContain(kind);
    expect(prompt).toMatch(/only the corrected/i);
    expect(prompt).toMatch(/do not redo/i);
    expect(prompt).toBe(buildContractRepairPrompt(kind));
    expect(prompt).not.toContain("Problems found");
  });

  it("lists at most eight errors in the repair prompt", () => {
    const errors = Array.from({ length: 12 }, (_, index) => `error-${index}`);
    const prompt = buildContractRepairPrompt("plan", errors);
    expect(prompt).toContain("Problems found:");
    expect(prompt).toContain("- error-7");
    expect(prompt).not.toContain("error-8");
    expect(buildContractRepairPrompt("plan", errors)).toBe(prompt);
  });
});

describe("contractJsonSchema", () => {
  const REQUIRED: Record<ContractKind, string[]> = {
    findings: ["items", "verdict"],
    verdict: ["decision", "reasons", "must_fix"],
    patch_report: ["files_changed", "checks_run", "checks_passed", "open_issues", "verification_source"],
    plan: ["steps", "risks", "rejected_options"],
    judge: ["winner", "ranking", "per_candidate"],
  };

  it.each(CONTRACT_KINDS)("returns a closed Draft-07 object schema for %s", (kind) => {
    const schema = contractJsonSchema(kind);
    expect(schema.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect([...(schema.required as string[])].sort()).toEqual([...REQUIRED[kind]].sort());
    expect(Object.keys(schema.properties as object).sort()).toEqual(expect.arrayContaining(REQUIRED[kind]));
  });

  it("describes enums, nested objects, and the judge candidate map", () => {
    const findings = contractJsonSchema("findings") as any;
    expect(findings.properties.verdict.enum).toEqual(["pass", "concerns", "fail"]);
    const item = findings.properties.items.items;
    expect(item.additionalProperties).toBe(false);
    expect(item.required.sort()).toEqual(["claim", "evidence", "severity"]);
    expect(item.properties.severity.enum).toEqual(["critical", "high", "medium", "low", "info"]);

    const judge = contractJsonSchema("judge") as any;
    const candidate = judge.properties.per_candidate.additionalProperties;
    expect(candidate.additionalProperties).toBe(false);
    expect(candidate.required.sort()).toEqual(["correctness", "risk", "spec_compliance", "test_evidence"]);
  });

  it("pins verification_source to self_reported", () => {
    const schema = contractJsonSchema("patch_report") as any;
    expect(schema.properties.verification_source.const).toBe("self_reported");
  });

  it("returns an independent copy on every call", () => {
    const first = contractJsonSchema("plan") as any;
    first.properties.injected = true;
    delete first.required;
    const second = contractJsonSchema("plan") as any;
    expect(second.properties.injected).toBeUndefined();
    expect(second.required).toContain("steps");
  });

  it("describes the same shape the parser accepts", () => {
    for (const kind of CONTRACT_KINDS) {
      const schema = contractJsonSchema(kind) as { properties: Record<string, unknown> };
      for (const key of Object.keys(VALID[kind] as object)) expect(schema.properties).toHaveProperty(key);
    }
  });
});

describe("Codex strict output schema", () => {
  type SchemaNode = Record<string, unknown>;
  const STRICT_KINDS = ["findings", "verdict", "patch_report", "plan"] as const;

  /** Every schema object reachable from the root, including anyOf branches and array items. */
  function schemaNodes(node: unknown, found: SchemaNode[] = []): SchemaNode[] {
    if (Array.isArray(node)) {
      node.forEach((item) => schemaNodes(item, found));
    } else if (typeof node === "object" && node !== null) {
      found.push(node as SchemaNode);
      Object.values(node).forEach((value) => schemaNodes(value, found));
    }
    return found;
  }

  const acceptsNull = (schema: SchemaNode): boolean =>
    schema.type === "null" || (Array.isArray(schema.type) && schema.type.includes("null")) ||
    (Array.isArray(schema.anyOf) && (schema.anyOf as SchemaNode[]).some(acceptsNull));

  it.each(STRICT_KINDS)("closes every object of %s and requires every property", (kind) => {
    const strict = toStrictCodexOutputSchema(contractJsonSchema(kind));
    expect(strict).toBeDefined();
    expect(strict).not.toHaveProperty("$schema");
    expect(strict!.type).toBe("object");
    const objects = schemaNodes(strict).filter((node) => typeof node.properties === "object" && node.properties !== null);
    expect(objects.length).toBeGreaterThan(0);
    for (const object of objects) {
      expect(object.additionalProperties).toBe(false);
      expect([...(object.required as string[])].sort()).toEqual(Object.keys(object.properties as object).sort());
    }
    for (const node of schemaNodes(strict)) {
      for (const keyword of ["propertyNames", "patternProperties", "minLength", "maxLength", "maxItems", "exclusiveMinimum", "const"]) {
        expect(node).not.toHaveProperty(keyword);
      }
    }
  });

  it("makes exactly the optional properties nullable and keeps checks_passed boolean-or-null", () => {
    for (const kind of STRICT_KINDS) {
      const original = schemaNodes(contractJsonSchema(kind)).filter((node) => node.properties);
      const strict = schemaNodes(toStrictCodexOutputSchema(contractJsonSchema(kind))).filter((node) => node.properties);
      expect(strict).toHaveLength(original.length);
      original.forEach((source, index) => {
        const required = new Set(source.required as string[]);
        for (const [key, property] of Object.entries(strict[index].properties as Record<string, SchemaNode>)) {
          const sourceAcceptsNull = acceptsNull((source.properties as Record<string, SchemaNode>)[key]);
          expect(acceptsNull(property), `${kind}.${key}`).toBe(!required.has(key) || sourceAcceptsNull);
        }
      });
    }
    const patchReport = toStrictCodexOutputSchema(contractJsonSchema("patch_report")) as any;
    expect(patchReport.properties.checks_passed).toEqual({ type: ["boolean", "null"] });
    expect(patchReport.properties.verification_source).toEqual({ type: "string", enum: ["self_reported"] });
  });

  it("returns undefined for judge, whose per_candidate is a dynamic map", () => {
    expect(toStrictCodexOutputSchema(contractJsonSchema("judge"))).toBeUndefined();
  });

  it("returns undefined for a free-form object, an empty schema, or a union at the root", () => {
    expect(toStrictCodexOutputSchema({ type: "object", properties: { data: { type: "object" } }, required: ["data"] })).toBeUndefined();
    expect(toStrictCodexOutputSchema({ type: "object", properties: { data: {} }, required: ["data"] })).toBeUndefined();
    expect(toStrictCodexOutputSchema({ anyOf: [{ type: "object", properties: {} }, { type: "null" }] })).toBeUndefined();
  });
});

describe("Codex-style strict JSON answers", () => {
  const STRICT_NULLS: Record<Exclude<ContractKind, "judge">, unknown> = {
    findings: {
      items: [{ id: null, severity: "low", file: null, line: null, requirement_id: null, claim: "Typo", evidence: "README line" }],
      verdict: "concerns",
      summary: null,
    },
    verdict: {
      decision: "request_changes", reasons: ["ok"],
      must_fix: [{ id: null, requirement_id: null, file: null, line: null, description: "none", severity: null, blocking: null }],
      spec_gaps: null, extra_scope: null,
    },
    patch_report: {
      files_changed: ["src/a.ts"], requirements_covered: null, checks_run: [], checks_passed: null, open_issues: [],
      verification_source: "self_reported",
    },
    plan: {
      steps: [{ id: "S1", title: "Do it", task_type: null, mode: null, depends_on: null, scope: null, acceptance: null }],
      risks: [], rejected_options: [],
    },
  };

  it.each(Object.keys(STRICT_NULLS) as Array<keyof typeof STRICT_NULLS>)("accepts null on every optional field of %s", (kind) => {
    const result = extractAndValidateContract(kind, JSON.stringify(STRICT_NULLS[kind]));
    expect(result).toMatchObject({ status: "valid" });
    // Optional nulls become absent keys, so consumers see the plain TypeScript optional shape.
    const nulls = JSON.stringify(result.structured).match(/null/g) ?? [];
    expect(nulls).toHaveLength(kind === "patch_report" ? 1 : 0);
  });

  it("keeps patch_report.checks_passed null and drops the optional nulls", () => {
    const result = extractAndValidateContract("patch_report", `Done.\n${FENCE}orch_result\n${JSON.stringify(STRICT_NULLS.patch_report)}\n${FENCE}`);
    expect(result.status).toBe("valid");
    expect(result.structured).toEqual({
      files_changed: ["src/a.ts"], checks_run: [], checks_passed: null, open_issues: [], verification_source: "self_reported",
    });
  });

  it("drops the optional nulls of findings items and verdict must_fix entries", () => {
    const findings = extractAndValidateContract("findings", JSON.stringify(STRICT_NULLS.findings));
    expect(findings.structured).toEqual({ items: [{ severity: "low", claim: "Typo", evidence: "README line" }], verdict: "concerns" });
    const verdict = extractAndValidateContract("verdict", JSON.stringify(STRICT_NULLS.verdict));
    expect(verdict.structured).toEqual({ decision: "request_changes", reasons: ["ok"], must_fix: [{ description: "none" }] });
  });

  it("accepts a null optional note inside a judge candidate", () => {
    const judge = {
      winner: "A", ranking: ["A"], graft_notes: null,
      per_candidate: { A: { spec_compliance: 8, correctness: 8, risk: 1, test_evidence: "tests", notes: null } },
    };
    const result = extractAndValidateContract("judge", JSON.stringify(judge));
    expect(result.status).toBe("valid");
    expect(result.structured).toEqual({
      winner: "A", ranking: ["A"], per_candidate: { A: { spec_compliance: 8, correctness: 8, risk: 1, test_evidence: "tests" } },
    });
  });

  it("still rejects null on a required field", () => {
    const result = extractAndValidateContract("findings", JSON.stringify({ ...(STRICT_NULLS.findings as object), verdict: null }));
    expect(result.status).toBe("invalid");
    expect(result.errors?.join(" ")).toContain("verdict");
  });
});
