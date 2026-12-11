import { readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdapterRegistry } from "../../src/adapters/registry.js";
import { ConfigManager } from "../../src/config/resolver.js";
import { createOrchestratorMcpServer } from "../../src/mcp/server.js";
import type { ToolDependencies } from "../../src/mcp/tools.js";
import type { ReviewExhaustedDetails } from "../../src/types.js";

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

/**
 * Rules that every surface must state with the same names, limits, and qualifiers. The MCP instructions are a concise summary,
 * so the groups named in DETAIL_RULES below are checked on SKILL.md and the guide only.
 */
const SHARED_RULES = {
  "CONTENT_REFUSAL classifier refusal": [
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
  "review convergence and REVIEW_EXHAUSTED": [
    /Round 1 review must be exhaustive/i,
    /consolidate (all|every) blocking must_fix[^.]*(into )?one repair/i,
    /delta re-review scoped to the repair diff and the open must_fix ledger, while every stale required review still runs against the current artifact/i,
    /base 3 review rounds per artifact lineage \(defaults\.max_review_rounds = 3; fast tier hard 2 with no bonus\)/,
    /at most \+1 earned confirmation round \(absolute ceiling 4\) by one unified cross-vendor delta reviewer/,
    /granted only when round K shrinks strictly to 1-2 grounded non-high blockers with at least 1 closed, at most 1 new, no block decision, valid verdicts and a changed repair digest/,
    /any non-approve confirmation ends in REVIEW_EXHAUSTED \(confirmation_failed\)/,
  ],
  "review early stops and REVIEW_EXHAUSTED escalation": [
    /no_op_repair \(the repair left the reviewed artifact unchanged\)/,
    /stalled \(round n >= 3 with zero blockers closed in 2 consecutive rounds\) return REVIEW_EXHAUSTED at once/,
    /REVIEW_EXHAUSTED carries (a structured|an) escalation packet[^.]*next_step: ?"ask_user"[^.]*escalate to the user with the open blockers and never auto-approve/,
  ],
  "REVIEW_EXHAUSTED packet fields and byte-budget pointers": [
    /REVIEW_EXHAUSTED carries a structured escalation packet \(details: lineage_id, reason, rounds_used, base_rounds, ceiling, earned_round, blockers_per_round, closed_per_round, open_blockers, last_fingerprint, reviewers, next_step: "ask_user"\)/,
    /Under a tight byte budget orch_run, orch_integrate and orch_status still return a typed REVIEW_EXHAUSTED \(a compact packet with details_truncated: true, ledger_path only when whole; at minimum the canonical pointer: lineage_id, reason, ledger_file, retrieval: "<plans_dir>\/lineage\/<ledger_file>", full_packet_path when the complete packet was offloaded, and next_step: "ask_user", never ledger_path on the minimal reply; every pointer path is whole or absent, never clipped\)/,
    /The review whose outcome exhausted its lineage carries the packet, or under a tight budget that pointer, in result\.review_exhausted, so the exhaustion packet is retrievable from orch_status as well as orch_run and orch_integrate/,
  ],
  "shared-write diffs and scoped fingerprints": [
    /a shared-checkout write records result\.touched_paths and a bounded, redacted before→after result\.diff_excerpt \(also its part: "diff" artifact/i,
    /approval binds to the versioned scoped fingerprint s1:<sha256> over the sorted \(path, blob OID or absent\) pairs of its touched paths and scope/,
    /an unrelated edit elsewhere in the checkout keeps the approval, an in-scope edit makes it stale/,
    /An empty or unreadable set falls back to the whole-tree fingerprint, and legacy unprefixed fingerprints compare exactly as before/,
  ],
  "durable lineage and the integrate gate": [
    /Critical\/high always block \(nits go in advisories\)/,
    /durable repo-scoped lineage tracking spans fresh plans, standalone reviews and continuations \(continue_from_job_id never resets rounds\)/,
    /orch_integrate check, stage and apply refuse candidates of exhausted lineages \(discard keeps them exhausted; a successful apply closes the applied lineage\)/,
  ],
  // Tier and review_mode are optional workflow capabilities: the surfaces state what the server enforces, not a mandatory recipe.
  "review tiers and review_mode": [
    /a tier below the server-computed floor is refused/,
    /review_mode: ?"unified"[^.]*accepted only on fast/,
    /high_stakes requires review_mode: ?"sequential"/,
    /review_mode: ?"parallel" runs spec_review and code_review[^.]*on the same immutable artifact/,
    /complexity\W{0,6}fast ?\| ?standard ?\| ?deep/,
  ],
  "tier-to-review_mode mapping": [
    /fast -> unified, standard -> parallel, high_stakes -> sequential/,
  ],
  "single-owner verification": [
    /single-owner verification/i,
    /only targeted checks for the touched files, once/i,
    /never the full multi-browser or full-repo regression matrix/i,
    /never spawn internal review subagents \(external review belongs to the orchestrator; native_subagents: ?"off" clamps it only on drivers whose ecosystem_envelopes report enforced_clamp, disabled_in_mode or always_off; unverified drivers only warn\)/,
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
  "R >= 2 delta packet injection": [
    /[Oo]n an R >= 2 review of a tracked lineage the server injects a compact <delta_review_packet>/,
    /the true inter-round diff \(?prev_round_tree -> curr_tree\)?, the full open-blocker checklist, closed IDs/,
    /R >= 2 rules (that )?supersed(e|ing) the Round-1 exhaustive guidance/,
  ],
  "attestation-based closure": [
    /a prior open blocker closes ONLY when listed in closed\[\]; an omitted prior blocker stays open and vetoes approve \(no silent closure by omission\)/,
  ],
  "right-sized R >= 2 delta review": [
    /R1 stays deep and exhaustive; R >= 2 uses ONE unified cross-vendor delta reviewer/,
    /delta_review: true/,
    /right-sized to effort:? "medium" on the same deep cross-vendor model unless an explicit effort/,
  ],
  "class-wide repair sweep with pre-review tests": [
    /class-wide repair sweep/,
    /group (the )?open blockers by bug class \/ invariant and fix EVERY sibling call-site/,
    /one shared helper over N branch patches/,
    /typecheck and (the )?targeted tests BEFORE every review wave/,
    /negative control/,
  ],
} satisfies Record<string, RegExp[]>;

type RuleName = keyof typeof SHARED_RULES;

/** Groups that carry reference detail (packet fields, fingerprints, delta packets); the concise MCP instructions only summarize them. */
const DETAIL_RULES: ReadonlySet<RuleName> = new Set<RuleName>([
  "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  "shared-write diffs and scoped fingerprints",
  "R >= 2 delta packet injection",
  "attestation-based closure",
  "right-sized R >= 2 delta review",
  "class-wide repair sweep with pre-review tests",
]);
const INSTRUCTIONS_SURFACE = "src/mcp/server.ts instructions";
const appliesTo = (rule: RuleName, surface: string): boolean => !DETAIL_RULES.has(rule) || surface !== INSTRUCTIONS_SURFACE;

/** Names of the rule groups that apply to the surface and that the text fails. */
function violatedRules(text: string, surface: string): RuleName[] {
  return (Object.keys(SHARED_RULES) as RuleName[])
    .filter((rule) => appliesTo(rule, surface) && SHARED_RULES[rule].some((pattern) => !pattern.test(text)));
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
    rule: "CONTENT_REFUSAL classifier refusal",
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
    rule: "CONTENT_REFUSAL classifier refusal",
  },
  {
    name: "lets high_stakes accept any review mode",
    target: /high_stakes requires review_mode: ?"sequential"/g,
    replacement: "high_stakes accepts any review_mode",
    rule: "review tiers and review_mode",
  },
  {
    name: "lets a tier below the computed floor through",
    target: /a tier below the server-computed floor is refused/g,
    replacement: "a tier below the server-computed floor is accepted",
    rule: "review tiers and review_mode",
  },
  {
    name: "allows the unified review on every tier",
    target: /accepted only on fast/g,
    replacement: "accepted on every tier",
    rule: "review tiers and review_mode",
  },
  {
    name: "drops the per-lineage round cap",
    target: /3 review rounds per artifact lineage/g,
    replacement: "3 review rounds",
    rule: "review convergence and REVIEW_EXHAUSTED",
  },
  {
    name: "grants the fast tier a bonus round",
    target: /fast tier hard 2 with no bonus/g,
    replacement: "fast tier 2 plus a bonus",
    rule: "review convergence and REVIEW_EXHAUSTED",
  },
  {
    name: "raises the absolute ceiling",
    target: /absolute ceiling 4/g,
    replacement: "absolute ceiling 5",
    rule: "review convergence and REVIEW_EXHAUSTED",
  },
  {
    name: "lets a failed confirmation round pass",
    target: /any non-approve confirmation ends in REVIEW_EXHAUSTED \(confirmation_failed\)/g,
    replacement: "a failed confirmation is approved",
    rule: "review convergence and REVIEW_EXHAUSTED",
  },
  {
    name: "drops the stalled early-stop condition",
    target: /stalled \(round n >= 3 with zero blockers closed in 2 consecutive rounds\)/g,
    replacement: "stalled",
    rule: "review early stops and REVIEW_EXHAUSTED escalation",
  },
  {
    name: "points the escalation packet at an automatic retry",
    target: /next_step: ?"ask_user"/g,
    replacement: 'next_step: "retry"',
    rule: "review early stops and REVIEW_EXHAUSTED escalation",
  },
  {
    name: "drops base_rounds from the escalation packet",
    target: /base_rounds, /g,
    replacement: "",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "drops earned_round from the escalation packet",
    target: /earned_round, /g,
    replacement: "",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "drops the per-round blocker history from the escalation packet",
    target: /blockers_per_round, closed_per_round, /g,
    replacement: "",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "drops last_fingerprint from the escalation packet",
    target: /last_fingerprint, /g,
    replacement: "",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "lets a tight byte budget drop the typed REVIEW_EXHAUSTED",
    target: /still return a typed REVIEW_EXHAUSTED/g,
    replacement: "may return OVERSIZED instead of REVIEW_EXHAUSTED",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "points the minimal REVIEW_EXHAUSTED reply at ledger_path instead of the canonical pointer",
    target: /ledger_file, retrieval: "<plans_dir>\/lineage\/<ledger_file>", full_packet_path when the complete packet was offloaded, and next_step: "ask_user", never ledger_path on the minimal reply/g,
    replacement: 'ledger_path and next_step: "ask_user"',
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "drops the offloaded full_packet_path from the pointer",
    target: /, full_packet_path when the complete packet was offloaded/g,
    replacement: "",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "lets a tight orch_status drop the exhaustion packet",
    target: /retrievable from orch_status as well as orch_run and orch_integrate/g,
    replacement: "retrievable from orch_run and orch_integrate only",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "allows clipped pointer paths",
    target: /every pointer path is whole or absent, never clipped/g,
    replacement: "pointer paths may be clipped",
    rule: "REVIEW_EXHAUSTED packet fields and byte-budget pointers",
  },
  {
    name: "drops the before→after shared-write diff",
    target: /before→after /g,
    replacement: "",
    rule: "shared-write diffs and scoped fingerprints",
  },
  {
    name: "unversions the scoped fingerprint",
    target: /scoped fingerprint s1:<sha256>/g,
    replacement: "scoped fingerprint <sha256>",
    rule: "shared-write diffs and scoped fingerprints",
  },
  {
    name: "breaks legacy whole-tree fingerprint compatibility",
    target: /legacy unprefixed fingerprints compare exactly as before/g,
    replacement: "legacy unprefixed fingerprints are rejected",
    rule: "shared-write diffs and scoped fingerprints",
  },
  {
    name: "makes an unrelated edit invalidate the approval",
    target: /an unrelated edit elsewhere in the checkout keeps the approval/g,
    replacement: "any edit in the checkout invalidates the approval",
    rule: "shared-write diffs and scoped fingerprints",
  },
  {
    name: "drops the successful-apply lineage closure",
    target: /; a successful apply closes the applied lineage/g,
    replacement: "",
    rule: "durable lineage and the integrate gate",
  },
  {
    name: "lets discard clear exhaustion",
    target: /discard keeps them exhausted/g,
    replacement: "discard clears exhaustion",
    rule: "durable lineage and the integrate gate",
  },
  {
    name: "lets orch_integrate accept exhausted lineages",
    target: /refuse candidates of exhausted lineages/g,
    replacement: "accept candidates of exhausted lineages",
    rule: "durable lineage and the integrate gate",
  },
  {
    name: "lets a continuation reset the rounds",
    target: /continue_from_job_id never resets rounds/g,
    replacement: "continue_from_job_id starts fresh rounds",
    rule: "durable lineage and the integrate gate",
  },
  {
    name: "drops the native_subagents enforcing-driver qualifier",
    target: / only on drivers whose ecosystem_envelopes report enforced_clamp, disabled_in_mode or always_off; unverified drivers only warn/g,
    replacement: "",
    rule: "single-owner verification",
  },
  {
    name: "swaps the fast and standard review modes",
    target: /fast -> unified, standard -> parallel/g,
    replacement: "fast -> parallel, standard -> unified",
    rule: "tier-to-review_mode mapping",
  },
  {
    name: "lets an omitted prior blocker close silently",
    target: /an omitted prior blocker stays open and vetoes approve/g,
    replacement: "an omitted prior blocker is closed",
    rule: "attestation-based closure",
  },
  {
    name: "computes the delta packet diff cumulatively from the base",
    target: /prev_round_tree -> curr_tree/g,
    replacement: "base_tree -> curr_tree",
    rule: "R >= 2 delta packet injection",
  },
  {
    name: "downgrades the R >= 2 delta reviewer to a lighter model",
    target: /on the same deep cross-vendor model/g,
    replacement: "on a lighter model",
    rule: "right-sized R >= 2 delta review",
  },
  {
    name: "runs the pre-review tests only before integration",
    target: /BEFORE every review wave/g,
    replacement: "before integration",
    rule: "class-wide repair sweep with pre-review tests",
  },
  {
    name: "assigns high_stakes to the unified review",
    target: /high_stakes -> sequential/g,
    replacement: "high_stakes -> unified",
    rule: "tier-to-review_mode mapping",
  },
];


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
    it.each(SURFACES.filter(([name]) => appliesTo(rule as RuleName, name)))(`${rule}: %s`, (name, text) => {
      for (const pattern of patterns) expect(text, `${name} must match ${pattern}`).toMatch(pattern);
    });
  }

  for (const mutation of SINGLE_RULE_MUTATIONS) {
    it.each(SURFACES.filter(([name]) => appliesTo(mutation.rule, name)))(`negative control (${mutation.name}) fails ${mutation.rule}: %s`, (name, text) => {
      const mutated = text.replace(mutation.target, mutation.replacement);
      expect(mutated, `${name}: mutation target must exist`).not.toBe(text);
      expect(violatedRules(text, name), `${name}: unmutated text must pass`).toEqual([]);
      expect(violatedRules(mutated, name), `${name}: ${mutation.name}`).toContain(mutation.rule);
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

  it("SKILL.md repair loop prescribes the class-wide sweep instead of \"fix only that\"", () => {
    const skill = SURFACES[0][1];
    expect(skill).not.toMatch(/fix only that/i);
    expect(skill).toMatch(/class-wide repair sweep/);
  });

  it.each(SURFACES)("keeps internal design labels, private helper names and stale hardcoded counts out of: %s", (name, text) => {
    expect(text, name).not.toMatch(/Option B|Ceiling-4|\bS[12] (?:no_op_repair|stalled)|buildRepairBrief|buildUnifiedDeltaReviewSubtask|Worktree Refinery/);
    expect(text, name).not.toMatch(/all 25 roles|all 18 CLIs|across 3\+ advisors|3\+ parallel same-role peers/);
  });

  it.each([SURFACES[0], SURFACES[1]])("points at the live envelopes instead of a static driver capability list: %s", (name, text) => {
    expect(text, name).toMatch(/execution_envelope/);
    expect(text, name).toMatch(/ecosystem_envelopes/);
    expect(text, name).not.toMatch(/(claude|antigravity)(?:,? and |, )(antigravity|codex)[^.]{0,40}(are|is) cwd_only|(codex|dsh)(?:,? and |, )(dsh|codex)[^.]{0,40}(are|is) (os_sandbox|host_readable)/);
    expect(text, name).not.toMatch(/enforcing drivers (?:are|\()|claude, codex, opencode,? and dsh|freehand on Linux once its bwrap/);
    expect(text, name).not.toMatch(/codex, claude, opencode, dsh, gemini,? and freehand/);
  });

  it("keeps the SKILL.md dirty-tree sequential shared rule intact", () => {
    const skill = SURFACES[0][1];
    expect(skill).toContain("(in a dirty git tree, run dependent shared writes sequentially via orch_run)");
    expect(skill).toContain("dirty git tree + worktree: never commit or stash for the user. If edits depend on uncommitted changes, run the write subtasks sequentially in shared mode.");
  });

  it.each([SURFACES[0], SURFACES[2]])("documents prospective slicing as an optional, geometry-only advisory: %s", (name, text) => {
    expect(text, name).toMatch(/suggested_slicing[^.]*up to 3 disjoint slices[^.]*<id>\.invariants/);
    expect(text, name).toMatch(/only by scope geometry, never by security keywords or refusal history/i);
    expect(text, name).toMatch(/never as a reaction to a refusal/);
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

type Runner = ToolDependencies["runner"];
const CATALOG_PATH = join(ROOT, "defaults/catalog.toml");
const CHECKED_AT = "2026-12-01T00:00:00.000Z";
const LEDGER_PATH = "/plans/lineage/repo-key.json";
/** The typed stub is reserved by the response budget; no tight reply may exceed it by more than this. */
const MAX_TYPED_FLOOR_BYTES = 512;

/** A deliberately oversized escalation packet: long identifiers and many long blockers. */
function hugeReviewExhausted() {
  const details: ReviewExhaustedDetails & { artifact: string; max_rounds: number } = {
    lineage_id: `lineage-${"x".repeat(200)}`,
    reason: "budget_exhausted",
    rounds_used: 4, base_rounds: 3, ceiling: 4,
    earned_round: { status: "ineligible", ineligible_because: ["blockers_not_shrinking", "new_blockers_exceed_limit"] },
    blockers_per_round: [9, 7, 5, 40], closed_per_round: [0, 2, 2, 0],
    open_blockers: Array.from({ length: 40 }, (_, index) => ({
      finding_id: `F-${index}`, severity: "high", file: `src/${"deep/".repeat(40)}file-${index}.ts`, line: index + 1,
      description: `Blocker ${index}: ${"the repair does not close the finding ".repeat(60)}`, grounded: true,
    })),
    last_fingerprint: `sha256:${"f".repeat(64)}`,
    reviewers: Array.from({ length: 12 }, (_, index) => ({
      round: (index % 4) + 1, job_id: `job-${index}-${"r".repeat(80)}`, harness: "codex", model: "gpt-6.2-sol", decision: "request_changes",
    })),
    next_step: "ask_user",
    ledger_path: LEDGER_PATH,
    artifact: "review",
    max_rounds: 4,
  };
  return {
    code: "REVIEW_EXHAUSTED", retryable: false, failure_scope: "job", safe_to_reroute: false, details,
    message: `Review lineage ${details.lineage_id} is exhausted after 4 of at most 4 review rounds; 40 blocker(s) remain open. ` +
      "Nothing is approved automatically: stop and ask the user how to proceed.",
  };
}

describe("M32: REVIEW_EXHAUSTED stays typed under tight MCP byte budgets", () => {
  let root: string;
  let client: Client;
  let server: ReturnType<typeof createOrchestratorMcpServer>;
  let configManager: ConfigManager;
  let runner: ReturnType<typeof mockRunner>;

  function mockRunner() {
    return {
      savePlan: vi.fn<Runner["savePlan"]>(), getPlan: vi.fn<Runner["getPlan"]>(),
      getRuntimeDegradations: vi.fn<Runner["getRuntimeDegradations"]>(() => []),
      clearRuntimeDegradations: vi.fn<Runner["clearRuntimeDegradations"]>(),
      run: vi.fn<Runner["run"]>(), getJob: vi.fn<Runner["getJob"]>(), listJobs: vi.fn<Runner["listJobs"]>(() => []),
      waitForStatus: vi.fn<Runner["waitForStatus"]>(async () => []),
      waitForStatusDetailed: vi.fn<NonNullable<Runner["waitForStatusDetailed"]>>(),
      readLogs: vi.fn<Runner["readLogs"]>(), cancelJob: vi.fn<Runner["cancelJob"]>(),
      shutdown: vi.fn<Runner["shutdown"]>(),
      getPersistedPlan: vi.fn<NonNullable<Runner["getPersistedPlan"]>>(),
      getPlanProgress: vi.fn<NonNullable<Runner["getPlanProgress"]>>(),
      getJudgeLabelMap: vi.fn<NonNullable<Runner["getJudgeLabelMap"]>>(),
      launchReady: vi.fn<NonNullable<Runner["launchReady"]>>(),
      cancelPlan: vi.fn<NonNullable<Runner["cancelPlan"]>>(),
      integrate: vi.fn<NonNullable<Runner["integrate"]>>(),
      recursionLimitError: vi.fn<NonNullable<Runner["recursionLimitError"]>>(() => null),
    } satisfies Runner;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-m32-")));
    configManager = new ConfigManager({ defaultPath: CATALOG_PATH, userPath: join(root, "config.toml") });
    const adapterRegistry = new AdapterRegistry();
    const health = (id: string, harness: { driver: string }) => ({
      harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready" as const,
      security_guarantees: { readonly: "os_sandbox" as const, write: "os_sandbox" as const }, checked_at: CHECKED_AT,
    });
    vi.spyOn(adapterRegistry, "probeHarness").mockImplementation(async (id, harness) => health(id, harness));
    vi.spyOn(adapterRegistry, "getCachedHealth").mockImplementation((id, harness) => health(id, harness));
    runner = mockRunner();
    runner.run.mockRejectedValue(hugeReviewExhausted());
    runner.integrate.mockRejectedValue(hugeReviewExhausted());
    server = createOrchestratorMcpServer({ configManager, adapterRegistry, runner, settleMs: 0 });
    client = new Client({ name: "m32", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    try {
      await client.close();
      await server.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  function limitOutput(bytes: number) {
    const config = configManager.reloadIfChanged();
    vi.spyOn(configManager, "reloadIfChanged").mockReturnValue({ ...config, defaults: { ...config.defaults, max_mcp_output_bytes: bytes } });
  }

  type ErrorReply = { error: { code: string; retryable?: boolean; details?: Record<string, unknown> } };
  async function call(name: string, args: Record<string, unknown>) {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    return { data: JSON.parse(text) as ErrorReply, text, isError: reply.isError === true };
  }

  it("W1: orch_plan_preview forwards subtasks[].delta_review (medium on the same model) and refuses a non-boolean", async () => {
    const review = { id: "r", task_type: "review", mode: "readonly", output: "verdict", cwd: root };
    // The pool gives a review its floor effort ("medium"), which leaves nothing to right-size: a plan-level route puts round 1 on "high".
    const routes = { review: { model: "claude-opus-5-5", effort: "high" } };
    const rowOf = async (subtask: Record<string, unknown>) => {
      const reply = await client.callTool({ name: "orch_plan_preview", arguments: { cwd: root, detail: "full", routes, subtasks: [subtask] } });
      const text = (reply.content as Array<{ text: string }>)[0].text;
      expect(reply.isError, text).not.toBe(true);
      return (JSON.parse(text) as { items: Array<{ id: string; model: string; effort: string }> }).items.find((row) => row.id === "r")!;
    };
    const roundOne = await rowOf(review);
    expect(roundOne).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
    expect(await rowOf({ ...review, delta_review: true })).toMatchObject({ effort: "medium", model: roundOne.model });
    expect(await rowOf({ ...review, delta_review: true, override: { effort: "high" } })).toMatchObject({ effort: "high", model: roundOne.model });
    expect(await rowOf({ ...review, delta_review: false })).toMatchObject({ effort: "high", model: roundOne.model });
    // F9: never coerced ("true" or 1 used to become true, null to "omitted"): every non-boolean is a structured INVALID_INPUT.
    for (const value of ["true", 1, null, 42, "false", 0, "yes", {}]) {
      const refused = await call("orch_plan_preview", { cwd: root, subtasks: [{ ...review, delta_review: value }] });
      expect(refused.isError, JSON.stringify(value)).toBe(true);
      expect(refused.data.error.code, JSON.stringify(value)).toBe("INVALID_INPUT");
      expect(refused.text, JSON.stringify(value)).toContain("subtasks[0].delta_review must be the JSON boolean true or false");
    }
    // tools/list still advertises a plain boolean.
    const { tools } = await client.listTools();
    const preview = tools.find((tool) => tool.name === "orch_plan_preview")!.inputSchema as {
      properties: { subtasks: { items: { properties: Record<string, { type?: string }> } } };
    };
    expect(preview.properties.subtasks.items.properties.delta_review.type).toBe("boolean");
  });

  const CALLS: Array<[tool: string, args: Record<string, unknown>]> = [
    ["orch_run", { plan_id: "plan_m32", subtask_id: "review", prompt: "go" }],
    ["orch_integrate", { action: "check", job_id: "job_1" }],
  ];
  const BUDGETS = [1, 64, 200, 300, 600, 1_000, 1_500, 3_000];

  for (const [tool, args] of CALLS) {
    it.each(BUDGETS)(`${tool} returns a typed REVIEW_EXHAUSTED at max_mcp_output_bytes=%i`, async (bytes) => {
      limitOutput(bytes);
      const reply = await call(tool, args);
      expect(reply.isError).toBe(true);
      expect(reply.data.error.code).toBe("REVIEW_EXHAUSTED");
      expect(reply.data.error.retryable).toBe(false);
      expect(reply.data.error.details).toMatchObject({ next_step: "ask_user" });
      expect(String(reply.data.error.details?.lineage_id)).toMatch(/^lineage-x/);
      expect(reply.data.error.details?.reason).toBe("budget_exhausted");
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(Math.max(bytes, MAX_TYPED_FLOOR_BYTES));
    });

    it(`${tool} keeps the compact packet with the durable ledger_path pointer under a mid budget`, async () => {
      limitOutput(1_500);
      const reply = await call(tool, args);
      expect(reply.data.error.code).toBe("REVIEW_EXHAUSTED");
      expect(reply.data.error.details).toMatchObject({
        details_truncated: true, ledger_path: LEDGER_PATH, rounds_used: 4, base_rounds: 3, ceiling: 4, open_blocker_count: 40,
        next_step: "ask_user",
      });
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(1_500);
    });

    it(`${tool} returns the full escalation packet when the budget allows`, async () => {
      limitOutput(200_000);
      const reply = await call(tool, args);
      expect(reply.data.error.code).toBe("REVIEW_EXHAUSTED");
      expect(reply.data.error.details).not.toHaveProperty("details_truncated");
      expect(reply.data.error.details).toMatchObject({ base_rounds: 3, earned_round: { status: "ineligible" }, last_fingerprint: expect.stringMatching(/^sha256:/) });
      expect(reply.data.error.details?.open_blockers).toHaveLength(40);
    });
  }

  it("negative control: a generic error under the same tight budget is not typed as REVIEW_EXHAUSTED", async () => {
    limitOutput(1);
    runner.integrate.mockRejectedValueOnce({ code: "INTEGRATION_CONFLICT", message: "x".repeat(5_000), retryable: false });
    const reply = await call("orch_integrate", { action: "check", job_id: "job_1" });
    expect(reply.data.error.code).not.toBe("REVIEW_EXHAUSTED");
  });
});
