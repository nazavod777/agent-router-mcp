import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");

/** Markdown and compact instruction syntax differ only in backticks and line wrapping. */
const normalize = (text: string): string => text.replace(/`/g, "").replace(/\s+/g, " ");

function serverInstructions(): string {
  const source = read("src/mcp/server.ts");
  const match = /const instructions = `([\s\S]*?)`;/.exec(source);
  if (!match) throw new Error("SERVER_INSTRUCTIONS template not found in src/mcp/server.ts");
  return match[1];
}

const SURFACES: Array<[name: string, text: string]> = [
  ["skills/orchestrate/SKILL.md", normalize(read("skills/orchestrate/SKILL.md"))],
  ["src/mcp/server.ts instructions", normalize(serverInstructions())],
  ["docs/AI_AGENT_GUIDE.md", normalize(read("docs/AI_AGENT_GUIDE.md"))],
];

/** Rules that every surface must state with the same names, limits, and qualifiers. */
const SHARED_RULES = {
  "CONTENT_REFUSAL Option B": [
    /CONTENT_REFUSAL \(failure_scope:? "job", retryable: ?false, zero cooldown, retry_same_model: ?false\)/,
    /never retry the identical prompt on the same model/i,
    /never rephrase to work around the classifier/i,
    /never reactively auto-shard[^.]*explicit user authorization/i,
    /follow error\.remediation: only if safe_to_reroute: ?true, at most 1 reroute to an independent vendor \(neither the refusing vendor nor any author vendor/i,
    /suggested_alternatives\[0\]/,
    /then stop and report the verbatim raw_error and the access_programs\.cyber hint/i,
  ],
  "safe_to_reroute gate on every reroute": [
    /every reroute, including CONTENT_REFUSAL, requires safe_to_reroute: ?true/i,
  ],
  "3-round review budget and REVIEW_EXHAUSTED": [
    /Round 1 review must be exhaustive/i,
    /consolidate (all|every) blocking must_fix[^.]*(into )?one repair/i,
    /delta re-review scoped to the repair diff and the open must_fix ledger, while every stale required review still runs against the current artifact/i,
    /Hard budget: 3 review rounds per artifact \(defaults\.max_review_rounds = 3\)/,
    /REVIEW_EXHAUSTED: escalate to the user[^.]*never auto-approve/,
  ],
  "review tiers and review_mode": [
    /spec_review and code_review in parallel \(review_mode: ?"parallel"\) on the same immutable artifact/,
    /review_mode: ?"sequential"\)? where the code review depends on the spec decision/,
    /review_mode: ?"unified"/,
    /complexity\W{0,6}fast ?\| ?standard ?\| ?deep/,
  ],
  "tier-to-review_mode mapping": [
    // The nearest review_mode after each tier name must be that tier's own mode.
    /\bfast\b(?:(?!review_mode)[^;]){0,200}review_mode: ?"unified"/,
    /\bstandard\b(?:(?!review_mode|\bfast\b)[^;]){0,200}review_mode: ?"parallel"/,
    // The conditional sequential mode must belong to high_stakes, in the same sentence.
    /\bhigh_stakes\b(?:(?!review_mode|\bfast\b|\bstandard\b)[^;.]){0,300}review_mode: ?"sequential"\)? where the code review depends on the spec decision/,
  ],
  "single-owner verification": [
    /single-owner verification/i,
    /only targeted checks for the touched files, once/i,
    /never the full multi-browser or full-repo regression matrix/i,
    /never spawn internal review subagents \(external review belongs to the orchestrator; native_subagents: ?"off" clamps it on enforcing drivers \(claude, codex, opencode, dsh\); unknown drivers report a warning\)/,
    /The host[^.]{0,40} owns full integrated verification at stage\.path and after apply/,
  ],
  "post-verdict host edit staleness": [
    /host edit[^.]*invalidates that approval: run a delta re-review[^.]*before finishing or landing/i,
  ],
  "non-blocking advisor quorum": [
    /until: ?"quorum"/,
    /min_completed advisors from the required independent non-host vendor families/,
    /never cancel the straggler/i,
    /read (its|the straggler) findings before integrating or finalizing/,
  ],
  "dirty-tree rule with opt-in snapshot": [
    /dirty[^.]{0,80}(dependent shared writes sequentially|sequentially in shared mode)/i,
    /(dirty_worktree_snapshot is opt-in|opt-in defaults\.dirty_worktree_snapshot) \(default false\)/,
  ],
} satisfies Record<string, RegExp[]>;

type RuleName = keyof typeof SHARED_RULES;

/** Names of the rule groups the text fails. */
function violatedRules(text: string): RuleName[] {
  return (Object.keys(SHARED_RULES) as RuleName[]).filter((rule) => SHARED_RULES[rule].some((pattern) => !pattern.test(text)));
}

/** Each mutation weakens exactly one rule; the validator must reject it on every surface. */
const SINGLE_RULE_MUTATIONS: Array<{ name: string; target: RegExp; replacement: string; rule: RuleName }> = [
  {
    name: "shifts full verification to write workers",
    target: /The host[^.]{0,40} owns full integrated verification/g,
    replacement: "Write workers own full integrated verification",
    rule: "single-owner verification",
  },
  {
    name: "drops the safe_to_reroute gate on CONTENT_REFUSAL",
    target: /only if safe_to_reroute: ?true, at most 1 reroute/g,
    replacement: "at most 1 reroute",
    rule: "CONTENT_REFUSAL Option B",
  },
  {
    name: "replaces the shared dirty-tree default with worktrees",
    target: /dependent shared writes sequentially|sequentially in shared mode/g,
    replacement: "dependent writes in parallel worktrees",
    rule: "dirty-tree rule with opt-in snapshot",
  },
  {
    name: "requires all advisors to finish before quorum",
    target: /min_completed advisors from the required independent non-host vendor families/g,
    replacement: "all advisors",
    rule: "non-blocking advisor quorum",
  },
  {
    name: "allows indefinite refusal reroutes",
    target: /at most 1 reroute to an independent vendor/g,
    replacement: "keep rerouting to independent vendors until one accepts",
    rule: "CONTENT_REFUSAL Option B",
  },
  {
    name: "makes high_stakes review unconditionally sequential",
    target: /(review_mode: ?"sequential"\)?) where the code review depends on the spec decision/g,
    replacement: "$1",
    rule: "review tiers and review_mode",
  },
  {
    name: "drops the per-artifact round cap",
    target: /3 review rounds per artifact/g,
    replacement: "3 review rounds",
    rule: "3-round review budget and REVIEW_EXHAUSTED",
  },
  {
    name: "drops the native_subagents enforcing-driver qualifier",
    target: / on enforcing drivers \(claude, codex, opencode, dsh\); unknown drivers report a warning/g,
    replacement: "",
    rule: "single-owner verification",
  },
  {
    name: "swaps the fast and standard review modes",
    target: /review_mode: ?"(unified|parallel)"/g,
    replacement: "SWAP",
    rule: "tier-to-review_mode mapping",
  },
  {
    name: "assigns high_stakes to unified and moves the sequential qualifier to a separate sentence",
    target: /(\bhigh_stakes\b[^;]*?)review_mode: ?"sequential"(\)?) where the code review depends on the spec decision/,
    replacement: '$1review_mode: "unified"$2. Otherwise review_mode: "sequential" where the code review depends on the spec decision',
    rule: "tier-to-review_mode mapping",
  },
];

/** Applies a mutation; "SWAP" exchanges unified and parallel review modes. */
function applyMutation(text: string, target: RegExp, replacement: string): string {
  if (replacement !== "SWAP") return text.replace(target, replacement);
  return text.replace(target, (match, mode: string) => match.replace(mode, mode === "unified" ? "parallel" : "unified"));
}

/** Surfaces that describe the background-wait recovery step (the MCP instructions do not). */
const WAIT_SURFACES = [SURFACES[0], SURFACES[2]];
const GATED_WAIT_RECOVERY =
  /reroute only if error\.safe_to_reroute is true and only as the [^.]{0,40}recovery rules[^.]{0,30}allow \(CONTENT_REFUSAL keeps its separate limit: at most 1 independent-vendor reroute, no identical retry, no reactive sharding\); with safe_to_reroute: false stop and report instead/;
const UNGATED_WAIT_RECOVERY = /reroute failed jobs immediately|reroute failures promptly/i;

const GUIDE_RAW = read("docs/AI_AGENT_GUIDE.md");

/** Table rows (whole lines) in the guide text that start with the given cell prefix. */
const rowsStartingWith = (guide: string, prefix: RegExp): string[] => guide.split("\n").filter((line) => prefix.test(line));
const section6 = (guide: string): string => guide.slice(guide.indexOf("\n## 6. "));

/** Guide table rows whose exact wording carries a safety default. */
const GUIDE_ROW_RULES = {
  "CONTENT_REFUSAL rows keep the safe_to_reroute: true gate": (guide: string) => {
    const rows = rowsStartingWith(guide, /^\| (Job fails with )?`CONTENT_REFUSAL` \|/);
    return rows.length === 2 && rows.every((row) => row.includes("only if `safe_to_reroute: true`, at most 1") && !/safe_to_reroute: false/.test(row));
  },
  "§6 dirty_worktree_snapshot defaults to false": (guide: string) => {
    const rows = rowsStartingWith(section6(guide), /^\| `(defaults\.)?dirty_worktree_snapshot`/);
    return rows.length === 2 && rows.every((row) => /\| `false` \|$|default `false`/.test(row) && !/\| `true` \|$|default `true`/.test(row));
  },
  "§6 worktree_seed never uses hardlinks": (guide: string) => {
    const rows = rowsStartingWith(section6(guide), /^\| `(defaults\.)?worktree_seed`/);
    return rows.length === 2 && rows.every((row) => row.includes("never hardlinks") && !/(?<!never )hardlinks/.test(row));
  },
} satisfies Record<string, (guide: string) => boolean>;

type GuideRowRule = keyof typeof GUIDE_ROW_RULES;
const violatedGuideRows = (guide: string): GuideRowRule[] =>
  (Object.keys(GUIDE_ROW_RULES) as GuideRowRule[]).filter((rule) => !GUIDE_ROW_RULES[rule](guide));

const GUIDE_ROW_MUTATIONS: Array<{ name: string; target: RegExp; replacement: string; rule: GuideRowRule }> = [
  {
    name: "flips the troubleshooting CONTENT_REFUSAL gate to false",
    target: /(\| Job fails with `CONTENT_REFUSAL` \|[^\n]*)only if `safe_to_reroute: true`/,
    replacement: "$1only if `safe_to_reroute: false`",
    rule: "CONTENT_REFUSAL rows keep the safe_to_reroute: true gate",
  },
  {
    name: "flips the §6 dirty_worktree_snapshot default to true",
    target: /(\| `dirty_worktree_snapshot` \(v0\.4\.0\) \|[^\n]*)\| `false` \|$/m,
    replacement: "$1| `true` |",
    rule: "§6 dirty_worktree_snapshot defaults to false",
  },
  {
    name: "lets the §6 worktree_seed row use hardlinks",
    target: /(\| `defaults\.worktree_seed` \|[^\n]*)never hardlinks/,
    replacement: "$1or hardlinks",
    rule: "§6 worktree_seed never uses hardlinks",
  },
];

describe("v0.4.0 protocol consistency across SKILL.md, MCP instructions, and the agent guide", () => {
  for (const [rule, patterns] of Object.entries(SHARED_RULES)) {
    it.each(SURFACES)(`${rule}: %s`, (name, text) => {
      for (const pattern of patterns) expect(text, `${name} must match ${pattern}`).toMatch(pattern);
    });
  }

  for (const mutation of SINGLE_RULE_MUTATIONS) {
    it.each(SURFACES)(`negative control (${mutation.name}) fails ${mutation.rule}: %s`, (name, text) => {
      const mutated = applyMutation(text, mutation.target, mutation.replacement);
      expect(mutated, `${name}: mutation target must exist`).not.toBe(text);
      expect(violatedRules(text), `${name}: unmutated text must pass`).toEqual([]);
      expect(violatedRules(mutated), `${name}: ${mutation.name}`).toContain(mutation.rule);
    });
  }

  it.each(WAIT_SURFACES)("background-wait recovery gates reroutes on safe_to_reroute and the CONTENT_REFUSAL limit: %s", (name, text) => {
    expect(text, name).toMatch(GATED_WAIT_RECOVERY);
    expect(text, name).not.toMatch(UNGATED_WAIT_RECOVERY);
    const ungated = text.replace(GATED_WAIT_RECOVERY, "reroute failed jobs immediately");
    expect(ungated, `${name}: negative control target must exist`).not.toBe(text);
    expect(ungated, `${name}: negative control`).not.toMatch(GATED_WAIT_RECOVERY);
  });

  it("guide table rows keep their safety defaults", () => {
    expect(violatedGuideRows(GUIDE_RAW)).toEqual([]);
  });

  it.each(GUIDE_ROW_MUTATIONS)("guide row negative control ($name) fails $rule", ({ target, replacement, rule }) => {
    const mutated = GUIDE_RAW.replace(target, replacement);
    expect(mutated, "mutation target must exist").not.toBe(GUIDE_RAW);
    expect(violatedGuideRows(mutated)).toEqual([rule]);
  });

  it("detector negative control: a surface without the rules fails every pattern", () => {
    const stale = normalize("On CONTENT_REFUSAL retry the same prompt twice, then shard the review.");
    const all = Object.values(SHARED_RULES).flat();
    expect(all.filter((pattern) => !pattern.test(stale))).toHaveLength(all.length);
  });

  it("keeps the SKILL.md dirty-tree sequential shared rule intact", () => {
    const skill = SURFACES[0][1];
    expect(skill).toContain("(in a dirty git tree, run dependent shared writes sequentially via orch_run)");
    expect(skill).toContain("dirty git tree + worktree: never commit or stash for the user. If edits depend on uncommitted changes, run the write subtasks sequentially in shared mode.");
  });

  it.each([SURFACES[0], SURFACES[2]])("documents the CONTENT_REFUSAL reroute cap override and prospective slicing: %s", (name, text) => {
    expect(text, name).toMatch(/overrid(es|ing) the general "max 2 reroutes" rule/);
    expect(text, name).toMatch(/suggested_slicing[^.]*up to 3 disjoint slices[^.]*<id>\.invariants/);
    expect(text, name).toMatch(/only by scope geometry, never by security keywords or refusal history/i);
    expect(text, name).toMatch(/fast[^.]*max 1 repair/);
    expect(text, name).toMatch(/high_stakes[^.]*consult/);
  });

  it.each([SURFACES[0], SURFACES[2]])("describes worktree_seed as seeded dependency directories, HEAD as the default base: %s", (name, text) => {
    expect(text, name).toMatch(/worktree_seed \(string\[\], default \[\]\) lists gitignored dependency directories such as node_modules to seed into worktrees via CoW reflink \(or a readonly symlink only; never hardlinks; never captured in commits\)/);
    expect(text, name).toMatch(/worktrees branch from HEAD/);
    expect(text, name).not.toMatch(/what (a job|the) worktree was created from/);
  });

  it("lists every v0.4.0 field and error code in the guide's §6 reference table", () => {
    const guide = read("docs/AI_AGENT_GUIDE.md");
    const table = /\*\*v0\.4\.0 protocol fields and error codes\*\*[^\n]*\n\n(?:\|[^\n]*\n)+/.exec(guide)?.[0] ?? "";
    for (const entry of ["`workflow.tier`", "`review_mode`", "`subtasks[].complexity`", "`until: \"quorum\"`", "`defaults.max_review_rounds`",
      "`timeout.max_extensions`", "`defaults.dirty_worktree_snapshot`", "`defaults.worktree_seed`", "| `CONTENT_REFUSAL` |", "| `REVIEW_EXHAUSTED` |"]) {
      expect(table, entry).toContain(entry);
    }
    expect(guide).toMatch(/\| `worktree_seed` \(v0\.4\.0\) \| `string\[\]`[^\n]*\| `\[\]` \|/);
    expect(normalize(guide)).toMatch(/By default worktrees branch from HEAD[^|]*opt-in defaults\.dirty_worktree_snapshot: true/);
  });

  it("narrows the SKILL.md NON_ZERO_EXIT recovery so it never covers CONTENT_REFUSAL", () => {
    expect(SURFACES[0][1]).toMatch(/NON_ZERO_EXIT \/ PARSE_ERROR \(never CONTENT_REFUSAL, above\)/);
  });
});
