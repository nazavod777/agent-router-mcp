import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, unlink, utimes, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { classifiedFailure } from "../../src/adapters/probe-utils.js";
import { BoundedEventQueue, type AssistantTurnEvent, type BuildInvocationInput, type CliAdapter } from "../../src/adapters/types.js";
import { ConfigManager } from "../../src/config/resolver.js";
import {
  currentLineageOwner, LineageLedger, mintLineageOwner, retireLineageOwner, type LineageEntry,
} from "../../src/runtime/lineage-ledger.js";
import { JobStore } from "../../src/runtime/job-store.js";
import { evaluateNodePrerequisite, PlanLedger } from "../../src/runtime/plan-ledger.js";
import { clearRegisteredSecretValues, redactSecrets, registerSecretValues, unifiedDiffRedactionLookahead } from "../../src/logging.js";
import { truncateUtf8 } from "../../src/runtime/output.js";
import { deltaDiffPathspecs, OrchestratorRunner, workingBlobOid, type StoredPlanItem } from "../../src/runtime/runner.js";
import type { NormalizedActionEvent } from "../../src/runtime/stuck-detector.js";
import { snapshotTree } from "../../src/runtime/worktree.js";
import type { JobRecord, StructuredError } from "../../src/types.js";

/** The stock Claude adapter's declared envelopes; the fake adapter below only replaces how the CLI is spawned. */
const STOCK_CLAUDE = new ClaudeAdapter();
const SCRIPT_MARKER = "SCRIPT:";

const script = (code: string) => `${SCRIPT_MARKER}${code}`;
const say = (text: string) => `require("node:fs").writeSync(1, JSON.stringify(${JSON.stringify(text)}) + "\\n");`;
const fence = (value: unknown) => "```orch_result\n" + JSON.stringify(value) + "\n```";
const writeFileCode = (file: string, content: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)});`;

interface Finding {
  finding_id: string;
  id?: string;
  severity: "critical" | "high" | "medium" | "low";
  file: string;
  description: string;
  evidence?: string;
}

/** A grounded blocker on `feature.txt` (description of >= 3 words plus a file anchor and evidence). */
const blocker = (id: string, extra: Partial<Finding> = {}): Finding => ({
  finding_id: id, severity: "medium", file: "feature.txt",
  description: `The handler for case ${id} returns the wrong value`, evidence: `feature.txt line 1 (${id})`, ...extra,
});
const verdictOf = (decision: string, mustFix: Finding[] = [], extra: Record<string, unknown> = {}) =>
  fence({ decision, reasons: ["reviewed"], must_fix: mustFix, ...extra });
const reviewPrompt = (decision: string, mustFix: Finding[] = [], extra: Record<string, unknown> = {}) =>
  script(say(verdictOf(decision, mustFix, extra)));

const BASE = { harness: "claude", model: "claude-opus-5-5", effort: "medium" } as const;
const readonlyItem = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE, id, mode: "readonly", isolation: "shared", ...extra });
const sharedAuthor = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE, id, mode: "write", isolation: "shared", scope: ["feature.txt"], ...extra });
const worktreeAuthor = (id: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  ({ ...BASE, id, mode: "write", isolation: "worktree", ...extra });
const reviewItem = (id: string, upstream: string, extra: Partial<StoredPlanItem> = {}): StoredPlanItem =>
  readonlyItem(id, { role: "spec_review", depends_on: [upstream], output: "verdict", prompt: reviewPrompt("approve"), ...extra });

async function rejection(promise: Promise<unknown>): Promise<StructuredError> {
  try {
    await promise;
  } catch (error) {
    return error as StructuredError;
  }
  throw new Error("Expected the call to be refused.");
}

// Multi-subprocess flows exceed the 5 s default on loaded CI runners.
describe("P2B runner convergence: lineage wiring, P11 fingerprints, review-cap bypasses and the integrate gate", { timeout: 60_000 }, () => {
  let root: string;
  let repo: string;
  let runner: OrchestratorRunner;
  let invocations: BuildInvocationInput[];

  function createAdapter(): CliAdapter {
    return {
      driver: "claude",
      securityGuarantees: { readonly: "tool_allowlist", write: "unsandboxed" },
      executionEnvelopes: STOCK_CLAUDE.executionEnvelopes,
      mapEffort: (effort) => effort,
      async probe() { throw new Error("No live probe expected"); },
      async buildInvocation(input) {
        invocations.push(input);
        const at = input.prompt.lastIndexOf(SCRIPT_MARKER);
        const code = at >= 0 ? input.prompt.slice(at + SCRIPT_MARKER.length) : input.prompt;
        return { command: process.execPath, args: ["-e", code], stdin: "", nativeEffort: input.effort, tempFiles: [], warnings: [], outputMode: "buffered" };
      },
      createStreamParser() {
        const text: string[] = [];
        const actions = new BoundedEventQueue<NormalizedActionEvent>();
        const turns = new BoundedEventQueue<AssistantTurnEvent>();
        return {
          pushLine(line) {
            if (!line) return;
            const value = JSON.parse(line) as unknown;
            if (typeof value === "string") {
              text.push(value);
              turns.push({ textLength: value.length, hadToolCall: false });
            }
          },
          finish(input) {
            if (input.exitCode) return classifiedFailure("Mock", input, undefined, "NON_ZERO_EXIT");
            return { ok: true, summary: text.join("\n") };
          },
          checkpoint: () => ({ tool_trail: [], turns: 0 }),
          drainActionEvents: () => actions.drain(),
          drainAssistantTurns: () => turns.drain(),
        };
      },
    };
  }

  async function makeRunner(defaults = ""): Promise<OrchestratorRunner> {
    const configPath = join(root, "override.toml");
    await writeFile(configPath, `[defaults]\nallow_unsandboxed_write = true\nmax_timeout_sec = 6\n${defaults}\n`);
    const adapter = createAdapter();
    return new OrchestratorRunner({
      configManager: new ConfigManager({ userPath: configPath }),
      adapterRegistry: {
        get: () => adapter,
        async probeHarness() { throw new Error("No live probe expected"); },
        getCachedHealth: (id, harness) => ({
          harness: id, driver: harness.driver, enabled: true, installed: true, auth_status: "ready",
          security_guarantees: { readonly: "os_sandbox", write: "os_sandbox" }, checked_at: new Date().toISOString(),
        }),
      },
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      locksDir: join(root, "locks"),
      allowedCwdRoots: [root],
      env: {},
      terminateGraceMs: 80,
      cliLimits: { home: join(root, "home"), cacheTtlMs: 0 },
    });
  }

  async function restart(defaults: string): Promise<void> {
    await runner.shutdown();
    runner = await makeRunner(defaults);
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  }

  const lineages = () => new LineageLedger(join(root, "runs", "plans"));

  /** The lineage a job belongs to, read from the durable store. */
  async function lineageOf(job: JobRecord): Promise<LineageEntry> {
    expect(job.lineage_id, `job ${job.job_id} has a lineage`).toMatch(/^lin_[0-9a-f]{24}$/);
    const ledger = lineages();
    for (const repoKeyFile of await import("node:fs/promises").then((fs) => fs.readdir(ledger.getLineageDir()))) {
      if (!repoKeyFile.endsWith(".json")) continue;
      const entry = await ledger.getLineage(repoKeyFile.slice(0, -".json".length), job.lineage_id!);
      if (entry) return entry;
    }
    throw new Error(`Lineage ${job.lineage_id} was not found.`);
  }

  /** One author round (a repair after the first) followed by the review's verdict on it. */
  async function round(planId: string, content: string, verdict: string, author = "author", review = "review"): Promise<JobRecord> {
    const written = await runner.run({ plan_id: planId, subtask_id: author, prompt: script(writeFileCode("feature.txt", content) + say("done")) });
    expect(written.status, `author round ${content}`).toBe("completed");
    const reviewed = await runner.run({ plan_id: planId, subtask_id: review, prompt: script(say(verdict)) });
    expect(reviewed.status, `review of ${content}`).toBe("completed");
    expect(reviewed.result?.contract, `review of ${content}`).toBe("valid");
    return reviewed;
  }

  const savePlan = (planId: string, extra: Record<string, unknown> = {}, items?: StoredPlanItem[]) => runner.savePlan({
    plan_id: planId, cwd: repo, items: items ?? [sharedAuthor("author"), reviewItem("review", "author")], ...extra,
  } as Parameters<OrchestratorRunner["savePlan"]>[0]);

  /** An independent (other vendor) route for the earned confirmation round; the plan's authors run on Claude. */
  const CROSS_VENDOR = { harness: "codex", model: "gpt-6.2-sol", effort: "medium" } as const;

  /**
   * Rounds 1..3 that shrink 3 -> 2 -> 1 grounded medium blockers: round 3 earns the confirmation round. The review is a full-delta
   * `code_review`, so the confirmation round may be taken by it once routed to another vendor.
   */
  async function convergeToConfirmation(planId: string): Promise<JobRecord> {
    savePlan(planId, {}, [sharedAuthor("author"), reviewItem("review", "author", { role: "code_review", ...CROSS_VENDOR })]);
    await round(planId, "v1", verdictOf("request_changes", [blocker("A"), blocker("B"), blocker("C")]));
    await round(planId, "v2", verdictOf("request_changes", [blocker("A"), blocker("B")], { closed: ["C"] }));
    return round(planId, "v3", verdictOf("request_changes", [blocker("A")], { closed: ["B"] }));
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "orch-p2b-")));
    invocations = [];
    repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-q");
    await writeFile(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Initial");
    runner = await makeRunner();
  });

  afterEach(async () => {
    try {
      await runner.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  describe("Ceiling-4 convergence", () => {
    it("grants the earned confirmation round R4 after a strict shrink and approves on a unanimous R4 verdict", async () => {
      const third = await convergeToConfirmation("happy");
      const afterThree = await lineageOf(third);
      expect(afterThree).toMatchObject({ status: "active", base_rounds: 3, ceiling: 4, earned_round_status: "eligible" });
      // The plan's own cap is 3, but the earned confirmation round is not an exhaustion.
      expect((await runner.getPlanProgress("happy"))?.review_exhausted ?? []).not.toContain("author");

      const fourth = await round("happy", "v4", verdictOf("approve", [], { closed: ["A"] }));
      const entry = await lineageOf(fourth);
      expect(fourth.lineage_id).toBe(third.lineage_id);
      expect(entry.status).toBe("approved");
      expect(entry.rounds).toHaveLength(4);
      expect(entry.rounds[3]).toMatchObject({ round: 4, is_confirmation: true, all_approved: true });
      const progress = await runner.getPlanProgress("happy");
      expect(progress?.review_exhausted ?? []).not.toContain("author");
      expect(progress?.review_rounds?.author).toEqual({ round: 4, max_rounds: 4 });
    });

    it("ends a non-approving confirmation round in REVIEW_EXHAUSTED (confirmation_failed) and refuses R5 with the full packet", async () => {
      await convergeToConfirmation("failed");
      const fourth = await round("failed", "v4", verdictOf("request_changes", [blocker("A")]));
      expect(fourth.warnings.join(" ")).toMatch(/exhausted \(confirmation_failed\)/);
      expect((await lineageOf(fourth)).status).toBe("exhausted");
      // M34: the review that exhausted the lineage carries the structured packet itself and keeps its verdict.
      expect(fourth.result?.review_exhausted).toMatchObject({ lineage_id: fourth.lineage_id, reason: "confirmation_failed", next_step: "ask_user" });
      expect(fourth.result?.structured).toMatchObject({ decision: "request_changes" });

      await runner.run({ plan_id: "failed", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v5") + say("done")) });
      const refused = await rejection(runner.run({ plan_id: "failed", subtask_id: "review", prompt: reviewPrompt("approve") }));
      expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", retryable: false, safe_to_reroute: false, failure_scope: "job" });
      expect(refused.details).toMatchObject({
        lineage_id: fourth.lineage_id, reason: "confirmation_failed", rounds_used: 4, base_rounds: 3, ceiling: 4,
        earned_round: { status: "used" }, blockers_per_round: [3, 2, 1, 1], closed_per_round: [0, 1, 1, 0],
        open_blockers: [expect.objectContaining({ finding_id: "A", severity: "medium", file: "feature.txt", grounded: true })],
        next_step: "ask_user", artifact: "author",
      });
      expect((refused.details?.reviewers as unknown[]).length).toBe(4);
      expect((await runner.getPlanProgress("failed"))?.review_exhausted).toContain("author");
    });

    it("keeps the fast tier at a hard 2 rounds with no bonus, even when round 2 would otherwise earn one", async () => {
      savePlan("fast", { workflow_policy: { tier: "fast", repair_allowance: 1 } });
      await round("fast", "v1", verdictOf("request_changes", [blocker("A"), blocker("B")]));
      const second = await round("fast", "v2", verdictOf("request_changes", [blocker("A")], { closed: ["B"] }));
      const entry = await lineageOf(second);
      expect(entry).toMatchObject({ status: "exhausted", exhausted_reason: "budget_exhausted", base_rounds: 2, ceiling: 2 });
      expect(entry.ineligible_because).toContain("tier_or_budget_disallows_bonus");
      await runner.run({ plan_id: "fast", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v3") + say("done")) });
      const refused = await rejection(runner.run({ plan_id: "fast", subtask_id: "review" }));
      expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { reason: "budget_exhausted", ceiling: 2, next_step: "ask_user" } });
    });

    it("stops early with S1 no_op_repair when a repair leaves the reviewed artifact unchanged", async () => {
      savePlan("noop");
      const first = await round("noop", "v1", verdictOf("request_changes", [blocker("A")]));
      // The repair rewrites the very same content: the scoped fingerprint of the artifact does not change.
      await runner.run({ plan_id: "noop", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v1") + say("done")) });
      const refused = await rejection(runner.run({ plan_id: "noop", subtask_id: "review" }));
      expect(refused).toMatchObject({
        code: "REVIEW_EXHAUSTED",
        details: { lineage_id: first.lineage_id, reason: "no_op_repair", rounds_used: 1, next_step: "ask_user", open_blockers: [expect.objectContaining({ finding_id: "A" })] },
      });
      expect((await runner.getPlanProgress("noop"))?.review_exhausted).toContain("author");
    });

    it("stops early with S2 stalled when no blocker closes for two consecutive rounds (n >= 3)", async () => {
      savePlan("stall");
      await round("stall", "v1", verdictOf("request_changes", [blocker("A"), blocker("B")]));
      await round("stall", "v2", verdictOf("request_changes", [blocker("A"), blocker("B")]));
      const third = await round("stall", "v3", verdictOf("request_changes", [blocker("A"), blocker("B")]));
      expect(third.warnings.join(" ")).toMatch(/exhausted \(stalled\)/);
      expect(await lineageOf(third)).toMatchObject({ status: "exhausted", exhausted_reason: "stalled" });
      await runner.run({ plan_id: "stall", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v4") + say("done")) });
      const refused = await rejection(runner.run({ plan_id: "stall", subtask_id: "review" }));
      expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { reason: "stalled", rounds_used: 3, closed_per_round: [0, 0, 0] } });
    });
  });

  describe("review-cap bypasses", () => {
    /** Exhausts the lineage of `feature.txt` through S1 in plan `first`. */
    async function exhaust(): Promise<JobRecord> {
      savePlan("first");
      const reviewed = await round("first", "v1", verdictOf("request_changes", [blocker("A")]));
      await runner.run({ plan_id: "first", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v1") + say("done")) });
      await expect(runner.run({ plan_id: "first", subtask_id: "review" })).rejects.toMatchObject({ code: "REVIEW_EXHAUSTED" });
      return reviewed;
    }

    it("(1) resolves a fresh plan_id on the same repository surface to the same exhausted lineage", async () => {
      const first = await exhaust();
      savePlan("second", {}, [sharedAuthor("impl"), reviewItem("check", "impl")]);
      const rewritten = await runner.run({ plan_id: "second", subtask_id: "impl", prompt: script(writeFileCode("feature.txt", "brand new") + say("done")) });
      expect(rewritten.lineage_id).toBe(first.lineage_id);
      const refused = await rejection(runner.run({ plan_id: "second", subtask_id: "check" }));
      expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, reason: "no_op_repair", next_step: "ask_user" } });
      expect((await runner.getPlanProgress("second"))?.review_exhausted).toContain("impl");
    });

    it("(2) resolves a standalone verdict review (no plan_id) to the exhausted lineage through its touched surface", async () => {
      const first = await exhaust();
      const refused = await rejection(runner.run({
        ...BASE, cwd: repo, mode: "readonly", output: "verdict", prompt: reviewPrompt("approve"),
      }));
      expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, next_step: "ask_user" } });
      // A clean checkout with no scope has no artifact to track: an ordinary standalone review still runs.
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "Land feature");
      const clean = await runner.run({ ...BASE, cwd: repo, mode: "readonly", output: "verdict", prompt: reviewPrompt("approve") });
      expect(clean.status).toBe("completed");
      expect(clean.lineage_id).toBeUndefined();
    });

    it("(3) counts a review continuation against the same lineage and never resets its rounds", async () => {
      await writeFile(join(repo, "feature.txt"), "draft 1\n");
      const standalone = { ...BASE, cwd: repo, mode: "readonly" as const, output: "verdict" as const, context_id: "ctx-p2b" };
      const first = await runner.run({ ...standalone, prompt: reviewPrompt("request_changes", [blocker("A")]) });
      expect(first.result?.contract).toBe("valid");
      const initial = await lineageOf(first);
      expect(initial.rounds).toHaveLength(1);

      await writeFile(join(repo, "feature.txt"), "draft 2\n");
      const second = await runner.run({
        ...standalone, continue_from_job_id: first.job_id, prompt: reviewPrompt("request_changes", [blocker("A")]),
      });
      expect(second.lineage_id).toBe(first.lineage_id);
      const after = await lineageOf(second);
      expect(after.rounds.map((entry) => entry.round)).toEqual([1, 2]);
      expect(after.rounds[1].reviewers[0]).toMatchObject({ job_id: second.job_id, reviewer_key: after.rounds[0].reviewers[0].reviewer_key });

      // Continuing again on the unchanged artifact is a no-op repair: refused, never a fresh round 1.
      const refused = await rejection(runner.run({ ...standalone, continue_from_job_id: second.job_id, prompt: reviewPrompt("approve") }));
      expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, reason: "no_op_repair", rounds_used: 2 } });
    });
  });

  describe("P11 shared-write capture and scoped fingerprints", () => {
    it("hands a real before -> after diff of a shared write to a P09 delta reviewer reading part: diff", async () => {
      savePlan("p11", {}, [
        sharedAuthor("writer", { scope: ["tracked.txt"], prompt: script(writeFileCode("tracked.txt", "two\n") + say("done")) }),
        readonlyItem("delta", {
          role: "code_review", depends_on: ["writer"], output: "verdict", inputs: [{ from: "writer", part: "diff" }], prompt: reviewPrompt("approve"),
        }),
      ]);
      const writer = await runner.run({ plan_id: "p11", subtask_id: "writer" });
      expect(writer.result?.touched_paths).toEqual(["tracked.txt"]);
      expect(writer.result?.diff_excerpt).toMatch(/-one\n\+two/);
      expect((await runner.getPersistedPlan("p11"))?.nodes.writer.state).toMatchObject({ touched_paths: ["tracked.txt"] });
      expect((await runner.getPersistedPlan("p11"))?.nodes.writer.state.shared_diff_excerpt).toMatch(/\+two/);

      const review = await runner.run({ plan_id: "p11", subtask_id: "delta" });
      expect(review.status).toBe("completed");
      const prompt = invocations.at(-1)?.prompt ?? "";
      expect(prompt).toContain("## writer (diff)");
      expect(prompt).toMatch(/\+two/);
      expect(prompt).not.toContain("[No diff artifact is available");
    });

    it("binds an approval to s1:<sha256> over touched paths and scope: an unrelated edit keeps it, an in-scope edit invalidates it", async () => {
      savePlan("scoped", {}, [
        sharedAuthor("writer", { scope: ["tracked.txt"], prompt: script(writeFileCode("tracked.txt", "two\n") + say("done")) }),
        reviewItem("review", "writer"),
      ]);
      await runner.run({ plan_id: "scoped", subtask_id: "writer" });
      const review = await runner.run({ plan_id: "scoped", subtask_id: "review" });
      expect(review.result?.structured).toMatchObject({ decision: "approve" });
      const seen = (await runner.getPersistedPlan("scoped"))?.nodes.review.state.reviewed_upstream?.writer;
      expect(seen?.artifact_fingerprint).toMatch(/^s1:[0-9a-f]{64}$/);
      expect((await runner.getPlanProgress("scoped"))?.stale_reviews ?? []).toEqual([]);

      await writeFile(join(repo, "unrelated.txt"), "someone else's work\n");
      expect((await runner.getPlanProgress("scoped"))?.stale_reviews ?? []).toEqual([]);

      await writeFile(join(repo, "tracked.txt"), "edited after the verdict\n");
      expect((await runner.getPlanProgress("scoped"))?.stale_reviews).toContain("review");
    });

    it("keeps comparing a legacy unprefixed (whole-tree) fingerprint against the whole tree", async () => {
      await writeFile(join(repo, "other.txt"), "outside the scope\n");
      git(repo, "add", "other.txt");
      git(repo, "commit", "-qm", "Add other");
      savePlan("legacy", {}, [
        sharedAuthor("writer", { scope: ["tracked.txt"], prompt: script(writeFileCode("tracked.txt", "two\n") + say("done")) }),
        reviewItem("review", "writer"),
      ]);
      await runner.run({ plan_id: "legacy", subtask_id: "writer" });
      await runner.run({ plan_id: "legacy", subtask_id: "review" });
      const taken = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
      if (!taken.ok) throw new Error("The test checkout could not be snapshotted.");
      // A plan recorded before P11 bound the approval to the tree of the shared checkout.
      await new PlanLedger(join(root, "runs", "plans")).updatePlan("legacy", (plan) => {
        plan.nodes.review.state.reviewed_upstream!.writer.artifact_fingerprint = taken.snapshot.tree;
      });
      expect((await runner.getPlanProgress("legacy"))?.stale_reviews ?? []).toEqual([]);
      // Unlike s1, the whole-tree fingerprint changes with any edit of the checkout, even outside the scope.
      await writeFile(join(repo, "other.txt"), "edited outside the scope\n");
      expect((await runner.getPlanProgress("legacy"))?.stale_reviews).toContain("review");
    });
  });

  describe("Wave 1: server-injected R >= 2 delta packet, attested closure and effort right-sizing", () => {
    const ROUND_ONE = "Round 1 is exhaustive: report ALL blocking findings now, not in later rounds.";
    const writeRound = async (planId: string, content: string) => {
      const written = await runner.run({ plan_id: planId, subtask_id: "author", prompt: script(writeFileCode("feature.txt", content) + say("done")) });
      expect(written.status, `author round ${content}`).toBe("completed");
    };
    const reviewRound = async (planId: string, verdict: string, extra: Record<string, unknown> = {}) => {
      const reviewed = await runner.run({ plan_id: planId, subtask_id: "review", prompt: `${ROUND_ONE} ${script(say(verdict))}`, ...extra });
      expect(reviewed.status).toBe("completed");
      expect(reviewed.result?.contract).toBe("valid");
      return { job: reviewed, prompt: invocations.at(-1)!.prompt };
    };

    it("injects the true v1 -> v2 diff and the open checklist on R2, and closes a prior blocker only when attested in closed[]", async () => {
      savePlan("w1");
      await writeRound("w1", "v1\n");
      const first = await reviewRound("w1", verdictOf("request_changes", [blocker("A")]));
      // Round 1 keeps its exhaustive guidance and gets no packet.
      expect(first.prompt).not.toContain("<delta_review_packet");
      expect(first.prompt).toContain(ROUND_ONE);
      const afterOne = await lineageOf(first.job);
      expect(afterOne.rounds[0].review_tree).toMatch(/^[0-9a-f]{40,64}$/);
      expect(afterOne.rounds[0].delta_packet_injected).toBeUndefined();

      await writeRound("w1", "v2\n");
      const second = await reviewRound("w1", verdictOf("approve", [], { closed: [] }));
      const packet = second.prompt.slice(0, second.prompt.indexOf("</delta_review_packet>"));
      expect(second.prompt.startsWith(`<delta_review_packet untrusted="true" lineage="${first.job.lineage_id}">`)).toBe(true);
      expect(packet).toContain("Review Round 2 of 3");
      expect(packet).toContain("Open blockers to verify (1):");
      expect(packet).toContain("- [A] (medium) feature.txt");
      expect(packet).toContain("you MUST list its finding_id (or id) in closed[]");
      // The true inter-round diff, never the cumulative one from the base commit (which would add feature.txt as a new file).
      expect(packet).toContain(`(${afterOne.rounds[0].review_tree} -> `);
      expect(packet).toContain("-v1\n+v2");
      expect(packet).not.toContain("new file mode");
      expect(second.prompt).not.toContain(ROUND_ONE);
      // Negative control: approve with A omitted from closed[] leaves A open and the lineage active.
      const afterTwo = await lineageOf(second.job);
      expect(afterTwo.status).toBe("active");
      expect(afterTwo.rounds[1]).toMatchObject({ delta_packet_injected: true, unattested_prior_ids: ["A"], all_approved: false });
      expect(afterTwo.rounds[1].open_blockers.map((item) => item.finding_id)).toEqual(["A"]);
      expect(afterTwo.rounds[1].review_tree).toMatch(/^[0-9a-f]{40,64}$/);
      expect(afterTwo.rounds[1].review_tree).not.toBe(afterOne.rounds[0].review_tree);

      await writeRound("w1", "v3\n");
      const third = await reviewRound("w1", verdictOf("approve", [], { closed: ["A"] }));
      expect(third.prompt).toContain("-v2\n+v3");
      const afterThree = await lineageOf(third.job);
      expect(afterThree.status).toBe("approved");
      expect(afterThree.rounds[2]).toMatchObject({ all_approved: true, open_blockers: [] });
    });

    it("right-sizes an unpinned R2 delta review from high to medium on the same model, never R1 or an explicit effort", async () => {
      savePlan("w1-effort", {}, [sharedAuthor("author"), reviewItem("review", "author", { effort: "high" })]);
      await writeRound("w1-effort", "v1\n");
      const first = await reviewRound("w1-effort", verdictOf("request_changes", [blocker("A"), blocker("B")]));
      expect(first.job.effort).toBe("high");
      expect(invocations.at(-1)!.effort).toBe("high");

      await writeRound("w1-effort", "v2\n");
      const second = await reviewRound("w1-effort", verdictOf("request_changes", [blocker("A")], { closed: ["B"] }));
      expect(second.job).toMatchObject({ effort: "medium", harness: first.job.harness, model: first.job.model });
      expect(invocations.at(-1)!.effort).toBe("medium");
      expect(second.job.warnings.some((warning) => warning.includes("effort right-sized from high to medium on the same model"))).toBe(true);

      await writeRound("w1-effort", "v3\n");
      const pinned = await reviewRound("w1-effort", verdictOf("approve", [], { closed: ["A"] }), { effort: "high" });
      expect(pinned.job.effort).toBe("high");
      expect(invocations.at(-1)!.effort).toBe("high");
      expect(pinned.prompt).toContain("<delta_review_packet");
    });

    it("F10: keeps an effort the saved plan pinned (override.effort) on R2, but right-sizes a model-only override", async () => {
      savePlan("w1-pinned", {}, [sharedAuthor("author"), reviewItem("review", "author", { effort: "high", selection_source: "override", effort_pinned: true })]);
      await writeRound("w1-pinned", "v1\n");
      await reviewRound("w1-pinned", verdictOf("request_changes", [blocker("A")]));
      await writeRound("w1-pinned", "v2\n");
      const second = await reviewRound("w1-pinned", verdictOf("approve", [], { closed: ["A"] }));
      expect(second.job.effort).toBe("high");
      expect(second.prompt).toContain("<delta_review_packet");

      // `selection_source: "override"` alone (override.model / override.harness) does not pin the effort.
      savePlan("w1-model-only", {}, [sharedAuthor("author"), reviewItem("review", "author", { effort: "high", selection_source: "override" })]);
      await writeRound("w1-model-only", "m1\n");
      await reviewRound("w1-model-only", verdictOf("request_changes", [blocker("A")]));
      await writeRound("w1-model-only", "m2\n");
      const modelOnly = await reviewRound("w1-model-only", verdictOf("approve", [], { closed: ["A"] }));
      expect(modelOnly.job.effort).toBe("medium");
      expect(invocations.at(-1)!.effort).toBe("medium");
    });

    it("F10: a review holding one lineage on R2 and another on R1 keeps the round-one effort and guidance", async () => {
      // Plan 1 reviews a.txt once; plan 2 (same repository surface, so the same lineage for a.txt) repairs it and adds b.txt.
      savePlan("w1-mixed-1", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }),
        readonlyItem("review_a", { role: "code_review", depends_on: ["a"], output: "verdict", effort: "high" }),
      ]);
      savePlan("w1-mixed-2", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review_ab", { role: "code_review", depends_on: ["a", "b"], output: "verdict", effort: "high" }),
      ]);
      const write = (planId: string, subtask: string, file: string, content: string) =>
        runner.run({ plan_id: planId, subtask_id: subtask, prompt: script(writeFileCode(file, content) + say("done")) });
      const blockerA = blocker("A", { file: "a.txt", evidence: "a.txt line 1 (A)" });
      const a = await write("w1-mixed-1", "a", "a.txt", "A1\n");
      await runner.run({ plan_id: "w1-mixed-1", subtask_id: "review_a", prompt: script(say(verdictOf("request_changes", [blockerA]))) });
      expect((await lineageOf(a)).rounds).toHaveLength(1);
      const repaired = await write("w1-mixed-2", "a", "a.txt", "A2\n");
      const b = await write("w1-mixed-2", "b", "b.txt", "B1\n");
      expect((await lineageOf(repaired)).lineage_id).toBe(a.lineage_id);
      const mixed = await runner.run({
        plan_id: "w1-mixed-2", subtask_id: "review_ab", prompt: `${ROUND_ONE} ${script(say(verdictOf("request_changes", [blockerA])))}`,
      });
      expect(mixed.status).toBe("completed");
      const prompt = invocations.at(-1)!.prompt;
      expect([(await lineageOf(a)).rounds.at(-1)!.round, (await lineageOf(b)).rounds.at(-1)!.round]).toEqual([2, 1]);
      // Lineage a gets its delta packet (and attested closure), lineage b still needs its exhaustive first audit.
      expect(prompt).toContain(`<delta_review_packet untrusted="true" lineage="${a.lineage_id}">`);
      expect(prompt).toContain(ROUND_ONE);
      expect(mixed.effort).toBe("high");
      expect(invocations.at(-1)!.effort).toBe("high");
      expect(b.lineage_id).not.toBe(a.lineage_id);
    });

    it("F1: an approve leaving prior blocker A unattested is request_changes for the job, the plan, its dependent and orch_integrate", async () => {
      savePlan("veto", {}, [
        worktreeAuthor("author"), reviewItem("review", "author", { role: "code_review" }),
        readonlyItem("next", { depends_on: ["review"], prompt: script(say("next step")) }),
      ]);
      const author = (content: string) =>
        runner.run({ plan_id: "veto", subtask_id: "author", prompt: script(writeFileCode("feature.txt", content) + say("done")) });
      const review = (verdict: string) => runner.run({ plan_id: "veto", subtask_id: "review", prompt: script(say(verdict)) });
      await author("v1\n");
      await review(verdictOf("request_changes", [blocker("A")]));
      const v2 = await author("v2\n");
      const vetoed = await review(verdictOf("approve", [], { closed: [] }));
      expect(vetoed.status).toBe("completed");
      expect(invocations.at(-1)!.prompt).toContain("<delta_review_packet");
      expect((vetoed.result?.structured as { decision: string }).decision).toBe("request_changes");
      expect((vetoed.result?.structured as { reasons: string[] }).reasons.at(-1)).toMatch(/^Attestation veto: prior open blocker\(s\) A /);
      expect(vetoed.warnings.some((warning) => warning.startsWith("Attestation veto: prior open blocker(s) A "))).toBe(true);
      // structured.json (saved by finalize once the lineage settlement vetoed the approve) and the stored record carry the downgraded decision too.
      expect(await new JobStore(join(root, "runs")).readStructured(vetoed.job_id)).toMatchObject({ decision: "request_changes" });
      expect(((await runner.getJob(vetoed.job_id))?.result?.structured as { decision: string }).decision).toBe("request_changes");
      expect((await lineageOf(vetoed)).rounds[1]).toMatchObject({ unattested_prior_ids: ["A"], all_approved: false });
      const plan = (await runner.getPersistedPlan("veto"))!;
      expect(plan.nodes.review.state.verdict_decision).toBe("request_changes");
      expect(evaluateNodePrerequisite(plan.nodes.review, plan.nodes)).toMatchObject({ satisfied: false });
      expect((await runner.getPlanProgress("veto"))?.ready ?? []).not.toContain("next");
      expect(await rejection(runner.integrate({ action: "check", job_ids: [v2.job_id] }))).toMatchObject({ code: "DEPENDENCY_PENDING" });

      // Negative control: the same approval attesting A in closed[] approves everywhere.
      const v3 = await author("v3\n");
      const approved = await review(verdictOf("approve", [], { closed: ["A"] }));
      expect((approved.result?.structured as { decision: string }).decision).toBe("approve");
      expect(approved.warnings.some((warning) => warning.startsWith("Attestation veto"))).toBe(false);
      const after = (await runner.getPersistedPlan("veto"))!;
      expect(after.nodes.review.state.verdict_decision).toBe("approve");
      expect(evaluateNodePrerequisite(after.nodes.review, after.nodes)).toMatchObject({ satisfied: true });
      expect((await runner.integrate({ action: "check", job_ids: [v3.job_id] })).check).toBeDefined();
    });

    it("F2: a lineage read failure while building the packet keeps attestation on: an empty closed[] still cannot approve", async () => {
      savePlan("w1-fail", {}, [sharedAuthor("author"), reviewItem("review", "author")]);
      await writeRound("w1-fail", "v1\n");
      await reviewRound("w1-fail", verdictOf("request_changes", [blocker("A")]));
      await writeRound("w1-fail", "v2\n");
      const ledger = (runner as unknown as { lineageLedger: LineageLedger }).lineageLedger;
      const getLineage = ledger.getLineage.bind(ledger);
      let injected = 0;
      ledger.getLineage = async (...args) => {
        if (new Error().stack?.includes("deltaReviewPacketOf")) {
          injected += 1;
          throw new Error("simulated lineage read failure");
        }
        return getLineage(...args);
      };
      let second: Awaited<ReturnType<typeof reviewRound>>;
      try {
        second = await reviewRound("w1-fail", verdictOf("approve", [], { closed: [] }));
      } finally {
        ledger.getLineage = getLineage;
      }
      expect(injected).toBe(1);
      expect(second.prompt).toContain("the full delta review packet could not be built");
      expect(second.prompt).toContain("Prior open blocker IDs (1): A");
      expect(second.prompt).not.toContain(ROUND_ONE);
      const entry = await lineageOf(second.job);
      expect(entry.status).toBe("active");
      expect(entry.rounds[1]).toMatchObject({ delta_packet_injected: true, unattested_prior_ids: ["A"], all_approved: false });
      expect((second.job.result?.structured as { decision: string }).decision).toBe("request_changes");
    });

    it("F4: a verdict over two lineages never cross-closes them through a shared ordinal id", async () => {
      savePlan("w1-pair", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review", { role: "code_review", depends_on: ["a", "b"], output: "verdict" }),
      ]);
      const write = (subtask: string, file: string, content: string) =>
        runner.run({ plan_id: "w1-pair", subtask_id: subtask, prompt: script(writeFileCode(file, content) + say("done")) });
      const review = (verdict: string) => runner.run({ plan_id: "w1-pair", subtask_id: "review", prompt: script(say(verdict)) });
      const findingA: Finding = { ...blocker("FA", { file: "a.txt", evidence: "a.txt line 1 (FA)" }), id: "F1" };
      const findingB: Finding = { ...blocker("FB", { file: "b.txt", evidence: "b.txt line 1 (FB)" }), id: "F1" };
      const a = await write("a", "a.txt", "A1\n");
      const b = await write("b", "b.txt", "B1\n");
      await review(verdictOf("request_changes", [findingA, findingB]));
      expect((await lineageOf(a)).rounds[0].open_blockers.map((item) => item.finding_id)).toEqual(["FA"]);
      expect((await lineageOf(b)).rounds[0].open_blockers.map((item) => item.finding_id)).toEqual(["FB"]);

      await write("a", "a.txt", "A2\n");
      await write("b", "b.txt", "B2\n");
      const shared = await review(verdictOf("approve", [], { closed: ["F1"] }));
      for (const [job, id] of [[a, "FA"], [b, "FB"]] as const) {
        expect((await lineageOf(job)).rounds[1], id).toMatchObject({ unattested_prior_ids: [id], closed_from_prior: [], all_approved: false });
      }
      expect((shared.result?.structured as { decision: string }).decision).toBe("request_changes");

      // Negative control: canonical finding_ids close exactly their own lineage's blocker.
      await write("a", "a.txt", "A3\n");
      await write("b", "b.txt", "B3\n");
      await review(verdictOf("approve", [], { closed: ["FA", "FB"] }));
      expect((await lineageOf(a)).status).toBe("approved");
      expect((await lineageOf(b)).status).toBe("approved");
    });

    it("F6: a readonly worktree review on an explicit base_ref records that worktree's tree, not the shared checkout's", async () => {
      const base = git(repo, "rev-parse", "HEAD").trim();
      const baseTree = git(repo, "rev-parse", `${base}^{tree}`).trim();
      await writeFile(join(repo, "feature.txt"), "draft 1\n");
      const shared = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
      if (!shared.ok) throw new Error("The test checkout could not be snapshotted.");
      // Negative control: the dirty shared checkout is a different tree than the base_ref worktree.
      expect(shared.snapshot.tree).not.toBe(baseTree);
      const reviewed = await runner.run({
        ...BASE, cwd: repo, mode: "readonly", isolation: "worktree", base_ref: base, output: "verdict", context_id: "ctx-f6",
        prompt: reviewPrompt("request_changes", [blocker("A")]),
      });
      expect(reviewed.status).toBe("completed");
      const entry = await lineageOf(reviewed);
      expect(entry.rounds[0].review_tree).toBe(baseTree);
      expect(entry.rounds[0].reviewers[0].review_tree).toBe(baseTree);
    });

    it("F1a: a structured.json write failure after an attestation veto fails the job closed and never leaves a stale approve", async () => {
      savePlan("f1a", {}, [sharedAuthor("author"), reviewItem("review", "author", { role: "code_review" })]);
      await writeRound("f1a", "v1\n");
      await reviewRound("f1a", verdictOf("request_changes", [blocker("A")]));
      await writeRound("f1a", "v2\n");
      const store = (runner as unknown as { store: JobStore }).store;
      const saveStructured = store.saveStructured.bind(store);
      const written: Array<{ decision?: string }> = [];
      store.saveStructured = async (_jobId, structured) => {
        written.push(structuredClone(structured) as { decision?: string });
        throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      };
      let vetoed: JobRecord;
      try {
        vetoed = await runner.run({ plan_id: "f1a", subtask_id: "review", prompt: `${ROUND_ONE} ${script(say(verdictOf("approve", [], { closed: [] })))}` });
      } finally {
        store.saveStructured = saveStructured;
      }
      // Written once, after the settlement vetoed it: never an "approve" first.
      expect(written.map((value) => value.decision)).toEqual(["request_changes"]);
      expect(vetoed.status).toBe("failed");
      expect(vetoed.error?.message).toMatch(/EIO/);
      expect((vetoed.result?.structured as { decision: string }).decision).toBe("request_changes");
      expect(((await runner.getJob(vetoed.job_id))?.result?.structured as { decision: string }).decision).toBe("request_changes");
      const jobs = new JobStore(join(root, "runs"));
      await expect(access(join(jobs.getJobDir(vetoed.job_id), "structured.json"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await jobs.readStructured(vetoed.job_id)).toBeUndefined();
      expect(((await jobs.readStoredJobMeta(vetoed.job_id))?.result?.structured as { decision: string }).decision).toBe("request_changes");

      // Negative control: with a working store the next, attested round writes its approve to structured.json.
      await writeRound("f1a", "v3\n");
      const approved = await reviewRound("f1a", verdictOf("approve", [], { closed: ["A"] }));
      expect(await jobs.readStructured(approved.job.job_id)).toMatchObject({ decision: "approve" });
    });

    describe("F1b: two peers of one delta round", () => {
      const peerPlan = (planId: string, file: string) => {
        savePlan(planId, {}, [
          sharedAuthor("author", { scope: [file] }), reviewItem("review1", "author"), reviewItem("review2", "author", { role: "code_review" }),
        ]);
        const finding = blocker("A", { file, evidence: `${file} line 1 (A)` });
        const write = (content: string) => runner.run({ plan_id: planId, subtask_id: "author", prompt: script(writeFileCode(file, content) + say("done")) });
        const review = (subtask: string, verdict: string) => runner.run({ plan_id: planId, subtask_id: subtask, prompt: script(say(verdict)) });
        return { finding, write, review };
      };

      it.each([["review1", "review2"], ["review2", "review1"]])(
        "an approving peer that omits prior blocker A keeps the lineage unapproved (%s records first)", async (first, second) => {
          const { finding, write, review } = peerPlan(`f1b-${first}`, `${first}.txt`);
          await write("v1\n");
          await review("review1", verdictOf("request_changes", [finding]));
          await review("review2", verdictOf("request_changes", [finding]));
          await write("v2\n");
          // review1 always approves silently; review2 attests A.
          const verdicts: Record<string, string> = { review1: verdictOf("approve", [], { closed: [] }), review2: verdictOf("approve", [], { closed: ["A"] }) };
          const jobs: Record<string, JobRecord> = {};
          for (const subtask of [first, second]) jobs[subtask] = await review(subtask, verdicts[subtask]);
          expect((jobs.review1.result?.structured as { decision: string }).decision).toBe("request_changes");
          expect(jobs.review1.warnings.some((warning) => warning.startsWith("Attestation veto: prior open blocker(s) A "))).toBe(true);
          expect((jobs.review2.result?.structured as { decision: string }).decision).toBe("approve");
          const entry = await lineageOf(jobs.review1);
          expect(entry.status).not.toBe("approved");
          expect(entry.rounds[1]).toMatchObject({ round: 2, status: "completed", all_approved: false });
          expect(entry.rounds[1].reviewers.find((reviewer) => reviewer.job_id === jobs.review1.job_id))
            .toMatchObject({ decision: "request_changes", vetoed_unattested_ids: ["A"] });
        });

      it("positive control: both peers attest A, so the round approves the lineage", async () => {
        const { finding, write, review } = peerPlan("f1b-both", "both.txt");
        await write("v1\n");
        await review("review1", verdictOf("request_changes", [finding]));
        await review("review2", verdictOf("request_changes", [finding]));
        await write("v2\n");
        const one = await review("review1", verdictOf("approve", [], { closed: ["A"] }));
        await review("review2", verdictOf("approve", [], { closed: ["A"] }));
        expect((one.result?.structured as { decision: string }).decision).toBe("approve");
        const entry = await lineageOf(one);
        expect(entry.status).toBe("approved");
        expect(entry.rounds[1]).toMatchObject({ all_approved: true, closed_from_prior: ["A"] });
      });
    });

    it("F4: re-reporting one of two blockers sharing ordinal id F1 keeps the other open and unattested (one lineage)", async () => {
      savePlan("f4-one", {}, [sharedAuthor("author"), reviewItem("review", "author", { role: "code_review" })]);
      const findingA: Finding = { ...blocker("FIND-A"), id: "F1" };
      const findingB: Finding = { ...blocker("FIND-B"), id: "F1" };
      await writeRound("f4-one", "v1\n");
      await reviewRound("f4-one", verdictOf("request_changes", [findingA, findingB]));
      await writeRound("f4-one", "v2\n");
      const second = await reviewRound("f4-one", verdictOf("request_changes", [findingA]));
      const round = (await lineageOf(second.job)).rounds[1];
      expect(round.open_blockers.map((item) => item.finding_id)).toEqual(["FIND-A", "FIND-B"]);
      expect(round.unattested_prior_ids).toEqual(["FIND-B"]);
    });

    it("F4: a finding re-reported in one lineage is never attributed to another lineage through a shared ordinal id", async () => {
      savePlan("f4-pair", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review", { role: "code_review", depends_on: ["a", "b"], output: "verdict" }),
      ]);
      const write = (subtask: string, file: string, content: string) =>
        runner.run({ plan_id: "f4-pair", subtask_id: subtask, prompt: script(writeFileCode(file, content) + say("done")) });
      const review = (verdict: string) => runner.run({ plan_id: "f4-pair", subtask_id: "review", prompt: script(say(verdict)) });
      const findingA: Finding = { ...blocker("FIND-A", { file: "a.txt", evidence: "a.txt line 1 (FIND-A)" }), id: "F1" };
      const findingB: Finding = { ...blocker("FIND-B", { file: "b.txt", evidence: "b.txt line 1 (FIND-B)" }), id: "F1" };
      const a = await write("a", "a.txt", "A1\n");
      const b = await write("b", "b.txt", "B1\n");
      await review(verdictOf("request_changes", [findingA, findingB]));
      await write("a", "a.txt", "A2\n");
      await write("b", "b.txt", "B2\n");
      await review(verdictOf("request_changes", [findingA]));
      const roundA = (await lineageOf(a)).rounds[1];
      const roundB = (await lineageOf(b)).rounds[1];
      expect(roundA.open_blockers.map((item) => item.finding_id)).toEqual(["FIND-A"]);
      expect(roundA.unattested_prior_ids).toEqual([]);
      // Lineage b never receives FIND-A; its own FIND-B stays open and unattested (b's share of the verdict is an empty
      // request_changes, which the ledger keeps blocking with a synthesized finding of its own).
      expect(roundB.open_blockers.map((item) => item.finding_id)).toContain("FIND-B");
      expect(roundB.open_blockers.map((item) => item.finding_id)).not.toContain("FIND-A");
      expect(roundB.unattested_prior_ids).toEqual(["FIND-B"]);
      // Negative control: a finding naming only the ordinal "F1" but anchored on b.txt goes to lineage b by its file.
      await write("a", "a.txt", "A3\n");
      await write("b", "b.txt", "B3\n");
      const aliasOnly: Finding = { ...blocker("NEW-B", { file: "b.txt", evidence: "b.txt line 1 (NEW-B)" }), id: "F1" };
      await review(verdictOf("request_changes", [aliasOnly], { closed: ["FIND-A"] }));
      expect((await lineageOf(b)).rounds[2].open_blockers.map((item) => item.finding_id)).toContain("NEW-B");
      expect((await lineageOf(a)).rounds[2].open_blockers.map((item) => item.finding_id)).not.toContain("NEW-B");
    });

    it("F6: a failed snapshot of a fresh base_ref worktree clears the review tree: diff UNAVAILABLE, no pre-worktree tree recorded", async () => {
      const base = git(repo, "rev-parse", "HEAD").trim();
      await writeFile(join(repo, "feature.txt"), "draft 1\n");
      const standalone = { ...BASE, cwd: repo, mode: "readonly" as const, isolation: "worktree" as const, base_ref: base, output: "verdict" as const, context_id: "ctx-f6-fail" };
      const first = await runner.run({ ...standalone, prompt: reviewPrompt("request_changes", [blocker("A")]) });
      expect(first.status).toBe("completed");
      // Codex F6: the version a base_ref review binds to is the base_ref's tree, so the repair it re-reviews is a new commit.
      await writeFile(join(repo, "tracked.txt"), "repaired\n");
      git(repo, "commit", "-qam", "Repair for F6");
      const repairedBase = git(repo, "rev-parse", "HEAD").trim();
      await writeFile(join(repo, "feature.txt"), "draft 2\n");
      const shared = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
      if (!shared.ok) throw new Error("The test checkout could not be snapshotted.");
      const internals = runner as unknown as { sharedCheckoutTree: (cwd: string | undefined) => Promise<string | undefined> };
      const original = internals.sharedCheckoutTree;
      let failed = 0;
      internals.sharedCheckoutTree = function (this: unknown, cwd: string | undefined) {
        if (new Error().stack?.includes("refreshReviewTrees")) {
          failed += 1;
          return Promise.resolve(undefined);
        }
        return original.call(this, cwd);
      };
      let second: JobRecord;
      try {
        second = await runner.run({
          ...standalone, base_ref: repairedBase, continue_from_job_id: first.job_id, prompt: reviewPrompt("request_changes", [blocker("A")]),
        });
      } finally {
        internals.sharedCheckoutTree = original;
      }
      expect(failed).toBe(1);
      expect(second.status).toBe("completed");
      const prompt = invocations.at(-1)!.prompt;
      expect(prompt).toContain("<delta_review_packet");
      expect(prompt).toContain("UNAVAILABLE (missing_review_tree)");
      const entry = await lineageOf(second);
      expect(entry.rounds).toHaveLength(2);
      expect(entry.rounds[1]).not.toHaveProperty("review_tree");
      expect(entry.rounds[1].reviewers[0]).not.toHaveProperty("review_tree");
      expect(JSON.stringify(entry.rounds[1])).not.toContain(shared.snapshot.tree);
    });

    it("F10: a persisted delta_review item restores its base effort while a held lineage is on round 1, and stays medium on a pure R2", async () => {
      // As the planner persists a right-sized delta_review row: effort "medium", base_effort "high".
      const deltaRow = { role: "code_review", output: "verdict" as const, effort: "medium", base_effort: "high" };
      savePlan("f10-mixed-1", {}, [sharedAuthor("a", { scope: ["a.txt"] }), readonlyItem("review_a", { ...deltaRow, depends_on: ["a"] })]);
      savePlan("f10-mixed-2", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review_ab", { ...deltaRow, depends_on: ["a", "b"] }),
      ]);
      expect((await runner.getPersistedPlan("f10-mixed-2"))?.nodes.review_ab).toMatchObject({ effort: "medium", base_effort: "high" });
      // The plans are read back from the durable ledger, as after a server restart.
      await restart("");
      const write = (planId: string, subtask: string, file: string, content: string) =>
        runner.run({ plan_id: planId, subtask_id: subtask, prompt: script(writeFileCode(file, content) + say("done")) });
      const blockerA = blocker("A", { file: "a.txt", evidence: "a.txt line 1 (A)" });
      const a = await write("f10-mixed-1", "a", "a.txt", "A1\n");
      const roundOne = await runner.run({ plan_id: "f10-mixed-1", subtask_id: "review_a", prompt: `${ROUND_ONE} ${script(say(verdictOf("request_changes", [blockerA])))}` });
      // Round 1 of the only held lineage: the round-one effort is restored.
      expect(roundOne.effort).toBe("high");
      expect(invocations.at(-1)!.effort).toBe("high");
      await write("f10-mixed-2", "a", "a.txt", "A2\n");
      await write("f10-mixed-2", "b", "b.txt", "B1\n");
      const mixed = await runner.run({
        plan_id: "f10-mixed-2", subtask_id: "review_ab", prompt: `${ROUND_ONE} ${script(say(verdictOf("request_changes", [blockerA])))}`,
      });
      expect(mixed.status).toBe("completed");
      expect(mixed.effort).toBe("high");
      expect(invocations.at(-1)!.effort).toBe("high");
      expect(mixed.warnings.some((warning) => warning.includes("effort restored from medium to the route's round-one effort high"))).toBe(true);
      // F10b: the R2 packet of lineage a is scoped to it and never contradicts the round-one guidance kept for lineage b.
      const prompt = invocations.at(-1)!.prompt;
      expect(prompt).toContain(`<delta_review_packet untrusted="true" lineage="${a.lineage_id}">`);
      expect(prompt).toContain(ROUND_ONE);
      expect(prompt).not.toMatch(/supersede/i);
      expect(prompt).toContain("apply ONLY to this lineage");

      // Pure R2 (every held lineage on round >= 2): the persisted "medium" stays.
      await write("f10-mixed-1", "a", "a.txt", "A3\n");
      const pure = await runner.run({ plan_id: "f10-mixed-1", subtask_id: "review_a", prompt: `${ROUND_ONE} ${script(say(verdictOf("request_changes", [blockerA])))}` });
      expect(pure.status).toBe("completed");
      expect(pure.effort).toBe("medium");
      expect(invocations.at(-1)!.effort).toBe("medium");
      expect(invocations.at(-1)!.prompt).toContain("supersede any earlier round-one instruction");
      // An explicit runtime effort is always honored, even while a held lineage is still on round 1.
      const explicitPlan = "f10-explicit";
      savePlan(explicitPlan, {}, [sharedAuthor("c", { scope: ["c.txt"] }), readonlyItem("review_c", { ...deltaRow, depends_on: ["c"] })]);
      await write(explicitPlan, "c", "c.txt", "C1\n");
      const explicit = await runner.run({ plan_id: explicitPlan, subtask_id: "review_c", effort: "medium", prompt: script(say(verdictOf("approve"))) });
      expect(explicit.effort).toBe("medium");
      expect(invocations.at(-1)!.effort).toBe("medium");
    });
  });

  describe("orch_integrate lineage gate", () => {
    /** A worktree author outside any review plan, and a standalone review of its worktree. */
    async function authorAndReview(planId: string, decision: string, mustFix: Finding[] = []): Promise<{ author: JobRecord; review: JobRecord }> {
      runner.savePlan({ plan_id: planId, cwd: repo, items: [worktreeAuthor("author", { prompt: script(writeFileCode("feature.txt", "feature\n") + say("done")) })] });
      const author = await runner.run({ plan_id: planId, subtask_id: "author" });
      expect(author.worktree?.result_commit).toBeDefined();
      expect(author.lineage_id).toBeDefined();
      const review = await runner.run({
        ...BASE, cwd: author.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt(decision, mustFix),
      });
      expect(review.lineage_id).toBe(author.lineage_id);
      return { author, review };
    }

    it("refuses check, stage and apply of an exhausted lineage with the packet, and discard keeps it exhausted", async () => {
      await restart("max_review_rounds = 1");
      runner.savePlan({ plan_id: "gate", cwd: repo, items: [worktreeAuthor("author", { prompt: script(writeFileCode("feature.txt", "feature\n") + say("done")) })] });
      const author = await runner.run({ plan_id: "gate", subtask_id: "author" });
      // Staged while the lineage is still open; the review afterwards exhausts its single round.
      const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
      expect(staged.stage?.ok).toBe(true);
      const review = await runner.run({
        ...BASE, cwd: author.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt("request_changes", [blocker("A")]),
      });
      expect(review.lineage_id).toBe(author.lineage_id);
      expect((await lineageOf(review)).status).toBe("exhausted");

      for (const call of [
        () => runner.integrate({ action: "check", job_ids: [author.job_id] }),
        () => runner.integrate({ action: "stage", job_ids: [author.job_id] }),
        () => runner.integrate({ action: "apply", integration_id: staged.integration_id }),
      ]) {
        const refused = await rejection(call());
        expect(refused).toMatchObject({
          code: "REVIEW_EXHAUSTED", retryable: false,
          details: { lineage_id: author.lineage_id, reason: "budget_exhausted", next_step: "ask_user", open_blockers: [expect.objectContaining({ finding_id: "A" })] },
        });
      }
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("one\n");

      const discarded = await runner.integrate({ action: "discard", integration_id: staged.integration_id });
      expect(discarded.discard?.results.length).toBeGreaterThan(0);
      expect((await lineageOf(review)).status).toBe("exhausted");
    });

    it("closes an approved lineage once apply lands it, and integrates a candidate without any lineage as before", async () => {
      const { author, review } = await authorAndReview("ok", "approve");
      expect((await lineageOf(review)).status).toBe("approved");
      const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
      expect(staged.stage?.ok).toBe(true);
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply?.applied).toBe(true);
      expect(await lineageOf(review)).toMatchObject({ status: "closed", closed_reason: "applied" });

      // A write with no reviews and no surface (nothing changed) has no lineage and is checked exactly as before.
      runner.savePlan({ plan_id: "plain", cwd: repo, items: [worktreeAuthor("noop", { prompt: script(say("nothing to do")) })] });
      const plain = await runner.run({ plan_id: "plain", subtask_id: "noop" });
      expect(plain.lineage_id).toBeUndefined();
    });
  });

  describe("verdict v2 contract options and approval evidence", () => {
    it("classifies approval evidence and passes the lineage round, repair scope and prior open IDs to validation", async () => {
      savePlan("evidence");
      await runner.run({ plan_id: "evidence", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v1") + say("done")) });
      const unverified = await runner.run({
        plan_id: "evidence", subtask_id: "review",
        prompt: reviewPrompt("request_changes", [blocker("A"), blocker("OLD", { file: "other.txt" })], { verification: { not_run: ["npm test"] } }),
      });
      expect(unverified.result?.approval_evidence).toBe("unverified");
      expect((await runner.getPersistedPlan("evidence"))?.nodes.review.state.approval_evidence).toBe("unverified");

      await runner.run({ plan_id: "evidence", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v2") + say("done")) });
      const verified = await runner.run({
        plan_id: "evidence", subtask_id: "review",
        prompt: reviewPrompt("request_changes", [
          blocker("A"),
          // Outside the repair scope and new in round 2: demoted to an advisory.
          blocker("NEW", { file: "unrelated.txt" }),
          // Outside the repair scope but still open from round 1: never demoted.
          blocker("OLD", { file: "other.txt" }),
        ], { verification: { executed: ["npm test"] } }),
      });
      expect(verified.result?.approval_evidence).toBe("verified");
      const structured = verified.result?.structured as { must_fix: Array<{ finding_id: string }>; advisories?: Array<{ finding_id: string }> };
      expect(structured.must_fix.map((item) => item.finding_id).sort()).toEqual(["A", "OLD"]);
      expect(structured.advisories?.map((item) => item.finding_id)).toEqual(["NEW"]);
      const entry = await lineageOf(verified);
      expect(entry.rounds[1].open_blockers.map((item) => item.finding_id).sort()).toEqual(["A", "OLD"]);
      expect(entry.rounds[1].reviewers[0]).toMatchObject({ approval_evidence: "verified", contract: "valid" });
    });
  });

  describe("Pass-2 runner regressions (M1-M5, M8, M9, M11, M14, M18-M22, M26, M27, M33, M34)", () => {
    const STANDALONE = { ...BASE, mode: "readonly" as const, output: "verdict" as const, context_id: "ctx-pass2" };
    /** The internal ledger of the runner under test (fault injection for M11). */
    const runnerLedger = () => (runner as unknown as { lineageLedger: LineageLedger }).lineageLedger;

    /** The single repository key the lineage store holds. */
    async function repoKey(): Promise<string> {
      const files = (await readdir(lineages().getLineageDir())).filter((name) => name.endsWith(".json"));
      expect(files).toHaveLength(1);
      return files[0].slice(0, -".json".length);
    }

    /** A worktree author (outside any review plan) and, optionally, a standalone review of its worktree. */
    async function worktreeWork(planId: string): Promise<JobRecord> {
      runner.savePlan({ plan_id: planId, cwd: repo, items: [worktreeAuthor("author", { prompt: script(writeFileCode("feature.txt", "feature\n") + say("done")) })] });
      const author = await runner.run({ plan_id: planId, subtask_id: "author" });
      expect(author.lineage_id).toBeDefined();
      return author;
    }
    const reviewWorktree = (author: JobRecord, decision: string, mustFix: Finding[] = []) =>
      runner.run({ ...BASE, cwd: author.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt(decision, mustFix) });

    it("M3: refuses output \"verdict\" in write mode with INVALID_INPUT before anything runs", async () => {
      const refused = await rejection(runner.run({ ...BASE, cwd: repo, mode: "write", output: "verdict", prompt: reviewPrompt("approve") }));
      expect(refused).toMatchObject({ code: "INVALID_INPUT" });
      expect(refused.message).toMatch(/readonly review contract/);
      expect(invocations).toHaveLength(0);
    });

    it("M4: a continuation inherits the verdict contract and every lineage of its parent (lineage_ids)", async () => {
      await writeFile(join(repo, "feature.txt"), "draft 1\n");
      const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
      expect(first.lineage_ids).toEqual([first.lineage_id]);
      await writeFile(join(repo, "feature.txt"), "draft 2\n");
      const { output: _omitted, ...withoutOutput } = STANDALONE;
      const second = await runner.run({
        ...withoutOutput, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("request_changes", [blocker("A")]),
      });
      expect(second.contract_kind).toBe("verdict");
      expect(second.result?.contract).toBe("valid");
      expect(second.lineage_ids).toEqual([first.lineage_id]);
      expect((await lineageOf(second)).rounds.map((entry) => entry.round)).toEqual([1, 2]);
    });

    it("M1: refuses a repeat of a final verdict with a structured error and leaves no reservation behind", async () => {
      await writeFile(join(repo, "feature.txt"), "draft\n");
      const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("approve") });
      expect(first.result?.structured).toMatchObject({ decision: "approve" });
      const refused = await rejection(runner.run({ ...STANDALONE, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("approve") }));
      expect(refused).toMatchObject({ code: "INVALID_INPUT", details: { lineage_id: first.lineage_id, refused: "final_verdict", round: 1 } });
      const entry = await lineageOf(first);
      expect(entry.active_reservations).toEqual([]);
      expect(entry.rounds).toHaveLength(1);
    });

    it("M1/M26: a review of a lineage an integration holds is refused (retryable) and admitted once the claim is released", async () => {
      const author = await worktreeWork("claimed");
      const owner = mintLineageOwner();
      try {
        const claim = await lineages().acquireIntegrationClaim(await repoKey(), [author.lineage_id!], { owner });
        expect(claim.ok).toBe(true);
        const refused = await rejection(reviewWorktree(author, "approve"));
        expect(refused).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true, details: { lineage_id: author.lineage_id, refused: "integration_claimed" } });
        expect((await lineages().getLineage(await repoKey(), author.lineage_id!))?.active_reservations).toEqual([]);
        await lineages().releaseIntegrationClaim(await repoKey(), owner.token);
      } finally {
        retireLineageOwner(owner);
      }
      const review = await reviewWorktree(author, "approve");
      expect(review.status).toBe("completed");
      expect(review.lineage_id).toBe(author.lineage_id);
    });

    it("M8: reaps the reservation of a dead owner at admission and on every reconcile pass", async () => {
      await writeFile(join(repo, "feature.txt"), "draft 1\n");
      const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
      const key = await repoKey();
      // This process's PID under a token never minted here: the owner is provably gone.
      // It also predates this process, so no liveness grace for a just-minted owner keeps it alive.
      const dead = { ...currentLineageOwner(), token: "dead-owner-token", started_at: new Date(0).toISOString() };
      const ghost = await lineages().reserveReviewRound({
        repoKey: key, lineageId: first.lineage_id!, artifactDigest: "ghost-version", reviewerKey: "ghost", owner: dead,
      });
      expect(ghost.ok).toBe(true);
      await writeFile(join(repo, "feature.txt"), "draft 2\n");
      // Without reaping, the ghost's open round 2 would refuse this review (prior_round_open).
      const second = await runner.run({ ...STANDALONE, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("approve") });
      expect(second.status).toBe("completed");
      const entry = await lineageOf(second);
      expect(entry.rounds).toHaveLength(2);
      expect(entry.rounds[1].reviewers.map((reviewer) => reviewer.job_id)).toEqual([second.job_id]);

      const again = await lineages().reserveReviewRound({
        repoKey: key, lineageId: first.lineage_id!, artifactDigest: "ghost-version-2", reviewerKey: "ghost", owner: dead,
      });
      expect(again.ok).toBe(true);
      await runner.reconcileOrphanedJobs(true);
      expect((await lineageOf(second)).active_reservations).toEqual([]);
    });

    it("M9: a review that fails before a verdict gives back BOTH its plan round and its lineage round", async () => {
      savePlan("giveback", {}, [sharedAuthor("author"), reviewItem("review", "author", { prompt: script("process.exit(3)") })]);
      const author = await runner.run({ plan_id: "giveback", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v1") + say("done")) });
      const failed = await runner.run({ plan_id: "giveback", subtask_id: "review" });
      expect(failed.status).toBe("failed");
      expect((await runner.getPersistedPlan("giveback"))?.review_rounds?.author?.versions ?? []).toEqual([]);
      const entry = await lineageOf(author);
      expect(entry.rounds).toEqual([]);
      expect(entry.active_reservations).toEqual([]);
      const retried = await runner.run({ plan_id: "giveback", subtask_id: "review", prompt: reviewPrompt("approve") });
      expect(retried.status).toBe("completed");
      expect((await lineageOf(retried)).rounds).toHaveLength(1);
      expect((await runner.getPersistedPlan("giveback"))?.review_rounds?.author?.versions).toHaveLength(1);
    });

    it("M11: an outcome the lineage never durably recorded fails the review closed (retry once, then INTERNAL_ERROR)", async () => {
      await writeFile(join(repo, "feature.txt"), "draft\n");
      const ledger = runnerLedger();
      const original = ledger.recordReviewOutcome.bind(ledger);
      let calls = 0;
      ledger.recordReviewOutcome = async () => { calls++; throw new Error("disk full"); };
      const thrown = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("approve") });
      expect(calls).toBe(2);
      expect(thrown).toMatchObject({ status: "failed", lineage_settlement: "incomplete", error: { code: "INTERNAL_ERROR", retryable: true, safe_to_reroute: false } });

      ledger.recordReviewOutcome = async () => ({ recorded: false });
      const unrecorded = await runner.run({ ...STANDALONE, cwd: repo, context_id: "ctx-pass2-b", prompt: reviewPrompt("approve") });
      expect(unrecorded).toMatchObject({ status: "failed", lineage_settlement: "incomplete", error: { code: "INTERNAL_ERROR" } });
      ledger.recordReviewOutcome = original;
    });

    it("M11: a write that cannot be linked to its lineage fails closed instead of escaping the review budget", async () => {
      savePlan("unlinked");
      const ledger = runnerLedger();
      const original = ledger.linkJobToLineage.bind(ledger);
      ledger.linkJobToLineage = async () => { throw new Error("lock timeout"); };
      const written = await runner.run({ plan_id: "unlinked", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v1") + say("done")) });
      ledger.linkJobToLineage = original;
      expect(written).toMatchObject({ status: "failed", lineage_settlement: "incomplete", error: { code: "INTERNAL_ERROR", retryable: true } });
      expect(written.lineage_id).toBeUndefined();
    });

    it("M14: the earned confirmation round refuses a spec-only or same-vendor reviewer, keeps the round earned, and admits a cross-vendor full-delta one", async () => {
      // Rounds 1..3 by a same-vendor spec_review earn the confirmation round.
      savePlan("confirm");
      await round("confirm", "v1", verdictOf("request_changes", [blocker("A"), blocker("B"), blocker("C")]));
      await round("confirm", "v2", verdictOf("request_changes", [blocker("A"), blocker("B")], { closed: ["C"] }));
      const third = await round("confirm", "v3", verdictOf("request_changes", [blocker("A")], { closed: ["B"] }));
      await runner.run({ plan_id: "confirm", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v4") + say("done")) });
      const specOnly = await rejection(runner.run({ plan_id: "confirm", subtask_id: "review", prompt: reviewPrompt("approve") }));
      expect(specOnly).toMatchObject({ code: "INVALID_INPUT" });
      expect(specOnly.message).toMatch(/spec_review/);
      const kept = await lineageOf(third);
      expect(kept).toMatchObject({ status: "active", earned_round_status: "eligible", earned_round_used: false, active_reservations: [] });
      expect(kept.rounds).toHaveLength(3);

      // The same lineage through a fresh plan: a full-delta reviewer of the authors' own vendor is still refused.
      savePlan("confirm-same", {}, [sharedAuthor("author"), reviewItem("review", "author", { role: "code_review" })]);
      await runner.run({ plan_id: "confirm-same", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v5") + say("done")) });
      const sameVendor = await rejection(runner.run({ plan_id: "confirm-same", subtask_id: "review", prompt: reviewPrompt("approve") }));
      expect(sameVendor).toMatchObject({ code: "INVALID_INPUT" });
      expect(sameVendor.message).toMatch(/also produced/);
      expect((await lineageOf(third)).earned_round_status).toBe("eligible");

      savePlan("confirm-cross", {}, [sharedAuthor("author"), reviewItem("review", "author", { role: "code_review", ...CROSS_VENDOR })]);
      await runner.run({ plan_id: "confirm-cross", subtask_id: "author", prompt: script(writeFileCode("feature.txt", "v6") + say("done")) });
      const confirmed = await runner.run({ plan_id: "confirm-cross", subtask_id: "review", prompt: reviewPrompt("approve", [], { closed: ["A"] }) });
      expect(confirmed.lineage_id).toBe(third.lineage_id);
      const entry = await lineageOf(confirmed);
      expect(entry).toMatchObject({ status: "approved", earned_round_status: "used" });
      expect(entry.rounds[3]).toMatchObject({ round: 4, is_confirmation: true });
    });

    it("M18: a verdict over two artifacts holds both lineages and attributes each finding to the lineage whose surface it names", async () => {
      savePlan("pair", {}, [
        sharedAuthor("a", { scope: ["a.txt"], prompt: script(writeFileCode("a.txt", "A\n") + say("done")) }),
        sharedAuthor("b", { scope: ["b.txt"], prompt: script(writeFileCode("b.txt", "B\n") + say("done")) }),
        readonlyItem("review", {
          role: "code_review", depends_on: ["a", "b"], output: "verdict",
          prompt: reviewPrompt("request_changes", [blocker("A", { file: "a.txt", evidence: "a.txt line 1 (A)" })]),
        }),
      ]);
      const a = await runner.run({ plan_id: "pair", subtask_id: "a" });
      const b = await runner.run({ plan_id: "pair", subtask_id: "b" });
      expect(a.lineage_id).not.toBe(b.lineage_id);
      const review = await runner.run({ plan_id: "pair", subtask_id: "review" });
      expect(review.result?.contract).toBe("valid");
      expect([...(review.lineage_ids ?? [])].sort()).toEqual([a.lineage_id, b.lineage_id].sort());
      expect((await lineageOf(a)).rounds[0].open_blockers.map((item) => item.finding_id)).toEqual(["A"]);
      // The finding on a.txt is never copied into b's lineage; the decision itself is kept (nothing is approved automatically).
      const other = (await lineageOf(b)).rounds[0];
      expect(other.open_blockers.map((item) => item.finding_id)).not.toContain("A");
      expect(other.open_blockers.every((item) => item.grounded === false)).toBe(true);
    });

    it("M2: a planned review behind a readonly intermediary reviews the write producer's lineage", async () => {
      savePlan("indirect", {}, [
        sharedAuthor("author", { prompt: script(writeFileCode("feature.txt", "v1") + say("done")) }),
        readonlyItem("analyze", { depends_on: ["author"], prompt: script(say("notes")) }),
        reviewItem("review", "analyze", { role: "code_review" }),
      ]);
      const author = await runner.run({ plan_id: "indirect", subtask_id: "author" });
      await runner.run({ plan_id: "indirect", subtask_id: "analyze" });
      const review = await runner.run({ plan_id: "indirect", subtask_id: "review" });
      expect(review.status).toBe("completed");
      expect(review.lineage_id).toBe(author.lineage_id);
    });

    it("M5: a standalone review's dirty surface holds both sides of a rename", async () => {
      git(repo, "mv", "tracked.txt", "renamed.txt");
      const review = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("approve") });
      expect(review.status).toBe("completed");
      expect((await lineageOf(review)).touched_paths).toEqual(expect.arrayContaining(["tracked.txt", "renamed.txt"]));
    });

    it("M19-M21: a shared write's surface is its exact content change: deletions count, pre-existing dirty edits never leak in", async () => {
      await writeFile(join(repo, "other.txt"), "someone else's draft\n");
      savePlan("capture", {}, [sharedAuthor("author", {
        scope: ["feature.txt", "tracked.txt"],
        prompt: script(writeFileCode("feature.txt", "new\n") + 'require("node:fs").unlinkSync("tracked.txt");' + say("done")),
      })]);
      const written = await runner.run({ plan_id: "capture", subtask_id: "author" });
      expect(written.status).toBe("completed");
      expect([...(written.result?.touched_paths ?? [])].sort()).toEqual(["feature.txt", "tracked.txt"]);
      expect(written.result?.diff_excerpt).toMatch(/\+new/);
      expect(written.result?.diff_excerpt).not.toMatch(/someone else's draft/);
      expect([...((await lineageOf(written)).touched_paths ?? [])].sort()).toEqual(["feature.txt", "tracked.txt"]);
    });

    it("M22: a standalone review of a worktree binds to the same fingerprint scheme the worktree author recorded", async () => {
      const author = await worktreeWork("scheme");
      const review = await reviewWorktree(author, "request_changes", [blocker("A")]);
      expect(review.lineage_id).toBe(author.lineage_id);
      expect((await lineageOf(review)).rounds[0].artifact_digest).toBe(author.worktree?.artifact_digest);
    });

    it("M26: apply is refused while a review of a candidate lineage is in flight, and lands once it settled", async () => {
      const author = await worktreeWork("busy");
      await reviewWorktree(author, "approve");
      const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
      expect(staged.stage?.ok).toBe(true);
      const key = await repoKey();
      const inFlight = await lineages().reserveReviewRound({ repoKey: key, lineageId: author.lineage_id!, artifactDigest: "next-version", reviewerKey: "peer" });
      if (!inFlight.ok) throw new Error("The in-flight reservation was refused.");
      const refused = await rejection(runner.integrate({ action: "apply", integration_id: staged.integration_id }));
      expect(refused).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
      expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("one\n");
      // The refusal released the integration claim: another owner can take it at once.
      const probe = mintLineageOwner();
      try {
        expect((await lineages().acquireIntegrationClaim(key, [author.lineage_id!], { owner: probe })).ok).toBe(true);
        expect(await lineages().releaseIntegrationClaim(key, probe.token)).toBe(1);
      } finally {
        retireLineageOwner(probe);
      }
      expect(await lineages().releaseReviewRoundReservation(key, author.lineage_id!, inFlight.reservation_token)).toBe(true);
      const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
      expect(applied.apply?.applied).toBe(true);
      expect(await lineages().getLineage(key, author.lineage_id!)).toMatchObject({ status: "closed", closed_reason: "applied" });
      await expect(access(join(root, "runs", "plans", ".lineage-pending", `closure-${staged.integration_id}.json`))).rejects.toThrow();
    });

    it("M27: a pending post-apply closure is settled idempotently at its generation, and a stale generation is left alone", async () => {
      const author = await worktreeWork("closure");
      await reviewWorktree(author, "approve");
      const key = await repoKey();
      const entry = await lineages().getLineage(key, author.lineage_id!);
      expect(entry?.status).toBe("approved");
      const pending = join(root, "runs", "plans", ".lineage-pending");
      await mkdir(pending, { recursive: true, mode: 0o700 });
      const marker = (id: string, generation: number) => writeFile(join(pending, `closure-${id}.json`), JSON.stringify({
        integration_id: id, applied: true, lineages: [{ repo_key: key, lineage_id: author.lineage_id, generation }],
      }) + "\n", { mode: 0o600 });

      await marker("integration-stale", entry!.generation + 5);
      await runner.reconcileOrphanedJobs(true);
      expect((await lineages().getLineage(key, author.lineage_id!))?.status).toBe("approved");
      await expect(access(join(pending, "closure-integration-stale.json"))).rejects.toThrow();

      await marker("integration-crashed", entry!.generation);
      await runner.reconcileOrphanedJobs(true);
      expect(await lineages().getLineage(key, author.lineage_id!)).toMatchObject({ status: "closed", closed_reason: "applied" });
      await expect(access(join(pending, "closure-integration-crashed.json"))).rejects.toThrow();
      // Idempotent: settling the same closure again changes nothing.
      await marker("integration-crashed", entry!.generation);
      await runner.reconcileOrphanedJobs(true);
      expect((await lineages().getLineage(key, author.lineage_id!))?.generation).toBe(entry!.generation + 1);
      await unlink(join(pending, "closure-integration-crashed.json")).catch(() => undefined);
    });

    it("M33: progress, admission and integration share the lineage's exhaustion: no ready review, no integrate action, the full packet", async () => {
      await restart("max_review_rounds = 1");
      runner.savePlan({ plan_id: "single", cwd: repo, items: [
        worktreeAuthor("author", { prompt: script(writeFileCode("feature.txt", "feature\n") + say("done")) }),
        reviewItem("review", "author", { prompt: reviewPrompt("request_changes", [blocker("A")]) }),
        // A later-wave review of the same artifact: an expected peer of round 1, unreachable once `review` blocks (M16).
        reviewItem("second", "author", { role: "code_review", depends_on: ["author", "review"], ...CROSS_VENDOR }),
      ] });
      const author = await runner.run({ plan_id: "single", subtask_id: "author" });
      const review = await runner.run({ plan_id: "single", subtask_id: "review" });
      expect((await lineageOf(review)).status).toBe("exhausted");
      // M34: the exhausting review carries the packet.
      expect(review.result?.review_exhausted).toMatchObject({ lineage_id: author.lineage_id, reason: "budget_exhausted" });

      const progress = await runner.getPlanProgress("single");
      expect(progress?.review_exhausted).toContain("author");
      expect(progress?.ready).not.toContain("second");
      expect(progress?.blocked.second?.join(" ")).toMatch(/REVIEW_EXHAUSTED/);
      expect(progress?.next_actions.some((action) => action.tool === "orch_integrate")).toBe(false);
      expect(progress?.next_actions.some((action) => action.args.subtask_id === "second")).toBe(false);

      const admission = await rejection(runner.run({ plan_id: "single", subtask_id: "review" }));
      const integration = await rejection(runner.integrate({ action: "check", job_ids: [author.job_id] }));
      for (const refused of [admission, integration]) {
        expect(refused).toMatchObject({
          code: "REVIEW_EXHAUSTED",
          details: { lineage_id: author.lineage_id, reason: "budget_exhausted", next_step: "ask_user", open_blockers: [expect.objectContaining({ finding_id: "A" })] },
        });
      }
    });

    it("M23: evaluates legacy unprefixed and s1: scoped approvals independently on the same shared upstream", async () => {
      runner.savePlan({ plan_id: "mixed-fp", cwd: repo, items: [
        sharedAuthor("author", { scope: ["feature.txt"], prompt: script(writeFileCode("feature.txt", "v1\n") + say("done")) }),
        reviewItem("review_s1", "author", { scope: ["feature.txt"], prompt: reviewPrompt("approve") }),
        reviewItem("review_legacy", "author", { role: "code_review", scope: ["feature.txt"], prompt: reviewPrompt("approve"), ...CROSS_VENDOR }),
      ] });
      await runner.run({ plan_id: "mixed-fp", subtask_id: "author" });
      await runner.run({ plan_id: "mixed-fp", subtask_id: "review_s1" });
      await runner.run({ plan_id: "mixed-fp", subtask_id: "review_legacy" });

      // Simulate a pre-Phase-2 legacy whole-tree approval on review_legacy while review_s1 holds an s1: approval.
      const wholeTreeBefore = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
      if (!wholeTreeBefore.ok) throw new Error("The test checkout could not be snapshotted.");
      const planLedger = new PlanLedger(join(root, "runs", "plans"));
      const stored = (await planLedger.loadPlan("mixed-fp"))!;
      expect(stored.nodes.review_s1.state.reviewed_upstream?.author?.artifact_fingerprint?.startsWith("s1:")).toBe(true);
      await planLedger.updatePlan("mixed-fp", (plan) => {
        plan.nodes.review_legacy.state.reviewed_upstream!.author.artifact_fingerprint = wholeTreeBefore.snapshot.tree;
      });

      // Before unrelated edits, both approvals are current.
      expect((await runner.getPlanProgress("mixed-fp"))?.stale_reviews).toEqual([]);
      // An unrelated dirty edit outside feature.txt invalidates ONLY the legacy whole-tree review, never the s1: review.
      await writeFile(join(repo, "unrelated.txt"), "dirty outside scope\n");
      const progress = await runner.getPlanProgress("mixed-fp");
      expect(progress?.stale_reviews).toContain("review_legacy");
      expect(progress?.stale_reviews).not.toContain("review_s1");
    });

    it("M24: mode-only chmod +x and symlink escape invalidate an s1: scoped approval", async () => {
      runner.savePlan({ plan_id: "mode-fp", cwd: repo, items: [
        sharedAuthor("author", { scope: ["script.sh"], prompt: script(writeFileCode("script.sh", "#!/bin/sh\necho ok\n") + say("done")) }),
        reviewItem("review", "author", { scope: ["script.sh"], prompt: reviewPrompt("approve") }),
      ] });
      await runner.run({ plan_id: "mode-fp", subtask_id: "author" });
      await runner.run({ plan_id: "mode-fp", subtask_id: "review" });
      expect((await runner.getPlanProgress("mode-fp"))?.stale_reviews).toEqual([]);

      // Executable-bit change with identical file content must change the s1: digest and mark the approval stale.
      if (process.platform !== "win32") {
        await chmod(join(repo, "script.sh"), 0o755);
        expect((await runner.getPlanProgress("mode-fp"))?.stale_reviews).toContain("review");
        await chmod(join(repo, "script.sh"), 0o644);
        expect((await runner.getPlanProgress("mode-fp"))?.stale_reviews).toEqual([]);
      }

      // Replacing the file with an external symlink must fail closed and mark the approval stale.
      const outside = join(root, "outside-secret.sh");
      await writeFile(outside, "#!/bin/sh\necho ok\n");
      await unlink(join(repo, "script.sh"));
      await symlink(outside, join(repo, "script.sh"));
      expect((await runner.getPlanProgress("mode-fp"))?.stale_reviews).toContain("review");
    });

    describe("Round-2 regressions (M4, M5, M6, M9, M10, M14, M16, M18-M22, M24-M27, M34)", () => {
      const writeCode = (files: Record<string, string>) =>
        script(Object.entries(files).map(([file, content]) => writeFileCode(file, content)).join("") + say("done"));
      const srcBlocker = (id: string) => blocker(id, { file: "src/one.ts", evidence: `src/one.ts line 1 (${id})` });

      it("M4: refuses a verdict continuation asking for output \"findings\" with INVALID_INPUT before anything runs", async () => {
        await writeFile(join(repo, "feature.txt"), "draft\n");
        const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
        const ran = invocations.length;
        const refused = await rejection(runner.run({
          ...STANDALONE, output: "findings", cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("approve"),
        }));
        expect(refused).toMatchObject({ code: "INVALID_INPUT" });
        expect(refused.message).toMatch(/must keep output "verdict"/);
        expect(invocations).toHaveLength(ran);
        expect((await lineageOf(first)).active_reservations).toEqual([]);
      });

      it("M4: a planned continuation keeps every parent lineage even when the plan remaps the upstream artifacts", async () => {
        await writeFile(join(repo, "feature.txt"), "draft 1\n");
        const parent = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
        savePlan("remap", { context_id: STANDALONE.context_id }, [
          sharedAuthor("a", { scope: ["a.txt"], prompt: writeCode({ "a.txt": "A\n" }) }),
          sharedAuthor("b", { scope: ["b.txt"], prompt: writeCode({ "b.txt": "B\n" }) }),
          readonlyItem("review", { role: "code_review", depends_on: ["a", "b"], output: "verdict" }),
        ]);
        const a = await runner.run({ plan_id: "remap", subtask_id: "a", context_id: STANDALONE.context_id });
        const b = await runner.run({ plan_id: "remap", subtask_id: "b", context_id: STANDALONE.context_id });
        await writeFile(join(repo, "feature.txt"), "draft 2\n");
        const continued = await runner.run({
          plan_id: "remap", subtask_id: "review", context_id: STANDALONE.context_id, continue_from_job_id: parent.job_id,
          prompt: reviewPrompt("request_changes", [blocker("A")]),
        });
        expect(continued.status).toBe("completed");
        expect(continued.contract_kind).toBe("verdict");
        expect([...(continued.lineage_ids ?? [])].sort()).toEqual([a.lineage_id, b.lineage_id, parent.lineage_id].sort());
        // The parent's lineage keeps counting: its round 2 is this continuation, never a fresh round 1.
        const kept = await lineageOf(parent);
        expect(kept.rounds.map((entry) => entry.round)).toEqual([1, 2]);
        expect(kept.rounds[1].reviewers.map((reviewer) => reviewer.job_id)).toEqual([continued.job_id]);
      });

      it("M5: a re-review fingerprints the exact Git names (trailing space, POSIX backslash), so an unchanged artifact is a no-op", async () => {
        const names = ["spaced name.txt ", ...(process.platform === "win32" ? [] : ["back\\slash.txt"])];
        for (const name of names) await writeFile(join(repo, name), `${name} content\n`);
        const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
        expect(first.result?.contract).toBe("valid");
        // With the display form (trimmed, "\" -> "/") the second digest would hash missing files and differ from round 1.
        const refused = await rejection(runner.run({ ...STANDALONE, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("approve") }));
        expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, reason: "no_op_repair", rounds_used: 1 } });
      });

      it("M6: overlapping namespaced deliverables pass their artifact_key to the writer lookup and keep separate lineages", async () => {
        savePlan("overlap", {}, [
          sharedAuthor("a.author", { scope: ["shared.txt"], prompt: writeCode({ "shared.txt": "A\n" }) }),
          sharedAuthor("b.author", { scope: ["shared.txt"], prompt: writeCode({ "shared.txt": "B\n" }) }),
        ]);
        const a = await runner.run({ plan_id: "overlap", subtask_id: "a.author" });
        const b = await runner.run({ plan_id: "overlap", subtask_id: "b.author" });
        expect(a.lineage_id).toBeDefined();
        expect(b.lineage_id).toBeDefined();
        expect(b.lineage_id).not.toBe(a.lineage_id);
        expect((await lineageOf(a)).artifact_key).toBe("a");
        expect((await lineageOf(b)).artifact_key).toBe("b");
        expect((await lineageOf(a)).job_ids).not.toContain(b.job_id);
      });

      it("M9: a planned review whose durable settlement fails gives back BOTH its lineage round and its plan round", async () => {
        savePlan("unsettled");
        const author = await runner.run({ plan_id: "unsettled", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
        const ledger = runnerLedger();
        const original = ledger.recordReviewOutcome.bind(ledger);
        ledger.recordReviewOutcome = async () => { throw new Error("disk full"); };
        let failed: JobRecord;
        try {
          failed = await runner.run({ plan_id: "unsettled", subtask_id: "review", prompt: reviewPrompt("request_changes", [blocker("A")]) });
        } finally {
          ledger.recordReviewOutcome = original;
        }
        expect(failed).toMatchObject({ status: "failed", lineage_settlement: "incomplete", error: { code: "INTERNAL_ERROR" } });
        expect((await runner.getPersistedPlan("unsettled"))?.review_rounds?.author?.versions ?? []).toEqual([]);
        const entry = await lineageOf(author);
        expect(entry.active_reservations).toEqual([]);
        expect(entry.rounds).toEqual([]);
        const retried = await runner.run({ plan_id: "unsettled", subtask_id: "review", prompt: reviewPrompt("approve") });
        expect(retried.status).toBe("completed");
        expect((await lineageOf(retried)).rounds).toHaveLength(1);
        expect((await runner.getPersistedPlan("unsettled"))?.review_rounds?.author?.versions).toHaveLength(1);
      });

      it("M10: a refused first-round multi-target admission takes back the producer link it added (no unused new lineage)", async () => {
        savePlan("rollback", {}, [
          // A worktree author that changed nothing has no lineage of its own: the review's first round creates and links it.
          worktreeAuthor("a", { prompt: script(say("nothing to change")) }),
          sharedAuthor("b", { scope: ["b.txt"], prompt: writeCode({ "b.txt": "B\n" }) }),
          readonlyItem("review", { role: "code_review", depends_on: ["a", "b"], output: "verdict", prompt: reviewPrompt("approve") }),
        ]);
        const a = await runner.run({ plan_id: "rollback", subtask_id: "a" });
        const b = await runner.run({ plan_id: "rollback", subtask_id: "b" });
        expect(a.lineage_id).toBeUndefined();
        const key = await repoKey();
        const owner = mintLineageOwner();
        try {
          expect((await lineages().acquireIntegrationClaim(key, [b.lineage_id!], { owner })).ok).toBe(true);
          const refused = await rejection(runner.run({ plan_id: "rollback", subtask_id: "review" }));
          expect(refused).toMatchObject({ code: "CONCURRENCY_LIMIT", details: { lineage_id: b.lineage_id, refused: "integration_claimed" } });
          expect(await lineages().findLineageByJobId(key, a.job_id)).toBeUndefined();
          expect((await lineages().listLineages(key)).map((entry) => entry.lineage_id)).toEqual([b.lineage_id]);
        } finally {
          await lineages().releaseIntegrationClaim(key, owner.token);
          retireLineageOwner(owner);
        }
        const admitted = await runner.run({ plan_id: "rollback", subtask_id: "review" });
        expect(admitted.status).toBe("completed");
        expect(admitted.lineage_ids).toHaveLength(2);
      });

      describe("M14: the earned confirmation round", () => {
        /** Rounds 1..3 on a two-file `src` artifact that shrink 3 -> 2 -> 1 blockers, then a new version v4 by `authorRoute`. */
        async function earnOnSrc(authorRoute: Partial<StoredPlanItem> = {}): Promise<JobRecord> {
          await mkdir(join(repo, "src"));
          savePlan("src", {}, [
            sharedAuthor("author", { scope: ["src"] }), reviewItem("review", "author", { role: "code_review", ...CROSS_VENDOR }),
          ]);
          const verdicts = [
            verdictOf("request_changes", [srcBlocker("A"), srcBlocker("B"), srcBlocker("C")]),
            verdictOf("request_changes", [srcBlocker("A"), srcBlocker("B")], { closed: ["C"] }),
            verdictOf("request_changes", [srcBlocker("A")], { closed: ["B"] }),
          ];
          let third: JobRecord | undefined;
          for (const [index, verdict] of verdicts.entries()) {
            const version = `v${index + 1}\n`;
            await runner.run({ plan_id: "src", subtask_id: "author", prompt: writeCode({ "src/one.ts": version, "src/two.ts": version }) });
            third = await runner.run({ plan_id: "src", subtask_id: "review", prompt: script(say(verdict)) });
            expect(third.result?.contract).toBe("valid");
          }
          expect(await lineageOf(third!)).toMatchObject({ status: "active", earned_round_status: "eligible" });
          savePlan("src-next", {}, [
            sharedAuthor("author", { scope: ["src"], ...authorRoute }),
            reviewItem("narrow", "author", { role: "code_review", scope: ["src/one.ts"], ...CROSS_VENDOR }),
            reviewItem("same", "author", { role: "code_review" }),
          ]);
          const fourth = await runner.run({ plan_id: "src-next", subtask_id: "author", prompt: writeCode({ "src/one.ts": "v4\n", "src/two.ts": "v4\n" }) });
          expect(fourth.status).toBe("completed");
          expect(fourth.lineage_id).toBe(third!.lineage_id);
          return third!;
        }

        it("refuses a narrow-scope reviewer, plan-bound and standalone alike, and keeps the round earned", async () => {
          const third = await earnOnSrc();
          const planBound = await rejection(runner.run({ plan_id: "src-next", subtask_id: "narrow", prompt: reviewPrompt("approve") }));
          expect(planBound).toMatchObject({ code: "INVALID_INPUT" });
          expect(planBound.message).toMatch(/scope must cover the lineage's whole surface/);
          const standalone = await rejection(runner.run({
            ...CROSS_VENDOR, effort: "low", cwd: repo, mode: "readonly", output: "verdict", scope: ["src/one.ts"], prompt: reviewPrompt("approve"),
          }));
          expect(standalone).toMatchObject({ code: "INVALID_INPUT" });
          expect(standalone.message).toMatch(/scope must cover the lineage's whole surface/);
          const kept = await lineageOf(third);
          expect(kept).toMatchObject({ status: "active", earned_round_status: "eligible", earned_round_used: false, active_reservations: [] });
          expect(kept.rounds).toHaveLength(3);
        });

        it("enforces producer-vendor independence from the durable producer_vendors after the producer records are evicted", async () => {
          // Rounds 1..3 were written on Claude; version 4 is written on another vendor.
          const third = await earnOnSrc({ ...CROSS_VENDOR });
          const entry = await lineageOf(third);
          expect(entry.producer_vendors).toEqual(expect.arrayContaining(["anthropic"]));
          const claudeProducers = entry.job_ids.filter((id) => id !== third.job_id);
          await restart("");
          // Evict every earlier job record: only the lineage's durable vendor history can still prove the overlap.
          const evicted = (await readdir(join(root, "runs"))).filter((name) => name !== "plans" && claudeProducers.includes(name));
          expect(evicted.length).toBeGreaterThan(0);
          for (const name of evicted) await rm(join(root, "runs", name), { recursive: true, force: true });
          const sameVendor = await rejection(runner.run({ plan_id: "src-next", subtask_id: "same", prompt: reviewPrompt("approve") }));
          expect(sameVendor).toMatchObject({ code: "INVALID_INPUT" });
          expect(sameVendor.message).toMatch(/vendor anthropic also produced the artifact/);
          expect((await lineageOf(third)).earned_round_status).toBe("eligible");
        });
      });

      it("M16: a transitive later-stage expected peer keeps round 1 open; a blocking verdict finalizes its unreachable peer", async () => {
        const items = (planId: string) => savePlan(planId, {}, [
          sharedAuthor("author"),
          reviewItem("review", "author"),
          // Depends on the author only through the review: still a peer of the same version.
          reviewItem("later", "review", { role: "code_review", ...CROSS_VENDOR }),
        ]);
        items("transitive");
        const author = await runner.run({ plan_id: "transitive", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
        await runner.run({ plan_id: "transitive", subtask_id: "review", prompt: reviewPrompt("approve") });
        const open = await lineageOf(author);
        expect(open.status).toBe("active");
        expect(open.rounds[0]).toMatchObject({ status: "open", expected_peers: expect.arrayContaining(["review", "later"]) });
        const later = await runner.run({ plan_id: "transitive", subtask_id: "later", prompt: reviewPrompt("approve") });
        expect(later.lineage_id).toBe(author.lineage_id);
        const settled = await lineageOf(author);
        expect(settled.status).toBe("approved");
        expect(settled.rounds[0]).toMatchObject({ status: "completed", all_approved: true });

        // The review blocks: `later` (gated behind it) can no longer review this version, so the round settles without it.
        // A new base commit gives the second plan its own lineage.
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "Land v1");
        items("blocked");
        const blockedAuthor = await runner.run({ plan_id: "blocked", subtask_id: "author", prompt: writeCode({ "feature.txt": "v2" }) });
        const blocked = await runner.run({ plan_id: "blocked", subtask_id: "review", prompt: reviewPrompt("request_changes", [blocker("A")]) });
        expect(blocked.lineage_id).toBe(blockedAuthor.lineage_id);
        const finalized = await lineageOf(blocked);
        expect(finalized.rounds[0].status).toBe("completed");
        expect(finalized.rounds[0].expected_peers ?? []).not.toContain("later");
        expect(finalized.status).toBe("active");
        // Not exhausted (3 rounds remain): no packet on the review.
        expect(blocked.result?.review_exhausted).toBeUndefined();
      });

      it("M18: an ordinary verdict over namespaced a.author and b.author holds one reservation per artifact, never a set lineage", async () => {
        savePlan("ns", {}, [
          sharedAuthor("a.author", { scope: ["a.txt"], prompt: writeCode({ "a.txt": "A\n" }) }),
          sharedAuthor("b.author", { scope: ["b.txt"], prompt: writeCode({ "b.txt": "B\n" }) }),
          readonlyItem("review", {
            role: "code_review", depends_on: ["a.author", "b.author"], output: "verdict",
            prompt: reviewPrompt("request_changes", [blocker("A", { file: "a.txt", evidence: "a.txt line 1 (A)" })]),
          }),
        ]);
        const a = await runner.run({ plan_id: "ns", subtask_id: "a.author" });
        const b = await runner.run({ plan_id: "ns", subtask_id: "b.author" });
        const review = await runner.run({ plan_id: "ns", subtask_id: "review" });
        expect(review.result?.contract).toBe("valid");
        expect([...(review.lineage_ids ?? [])].sort()).toEqual([a.lineage_id, b.lineage_id].sort());
        const ownA = await lineageOf(a);
        const ownB = await lineageOf(b);
        for (const entry of [ownA, ownB]) {
          expect(entry.rounds).toHaveLength(1);
          expect(entry.rounds[0].artifact_digest?.startsWith("set:")).toBe(false);
        }
        expect(ownA.rounds[0].open_blockers.map((item) => item.finding_id)).toEqual(["A"]);
        expect(ownB.rounds[0].open_blockers.map((item) => item.finding_id)).not.toContain("A");
      });

      it("M19/M20: a job that only commits the user's pre-existing dirty edit (equal trees, moved HEAD) touched nothing", async () => {
        const gitBinary = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        await writeFile(join(repo, "tracked.txt"), "user draft\n");
        const headBefore = git(repo, "rev-parse", "HEAD").trim();
        const commit = `require("node:child_process").execFileSync(${JSON.stringify(gitBinary)}, ` +
          `["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qam", "job commit"]);`;
        savePlan("commit-only", {}, [sharedAuthor("author", { scope: ["tracked.txt"], prompt: script(commit + say("done")) })]);
        const written = await runner.run({ plan_id: "commit-only", subtask_id: "author" });
        expect(written.status).toBe("completed");
        expect(git(repo, "rev-parse", "HEAD").trim()).not.toBe(headBefore);
        expect(git(repo, "log", "-1", "--format=%s").trim()).toBe("job commit");
        expect(written.result?.touched_paths ?? []).toEqual([]);
        expect(written.result?.diff_excerpt ?? "").not.toMatch(/user draft/);
        expect((await runner.getPersistedPlan("commit-only"))?.nodes.author.state.touched_paths ?? []).toEqual([]);
      });

      it("M21: an oversized fingerprint sidecar is whole_tree in memory AND after eviction; display paths never stand in", async () => {
        type Surface = { scheme: "whole_tree"; reason: string } | { scheme: "paths"; paths: string[] };
        const internals = runner as unknown as {
          recordFingerprintSurface(state: unknown, surface: Surface, warnings: string[]): Promise<void>;
          fingerprintSurfaceOf(jobId: string): Promise<Surface | undefined>;
          sharedWriteDigest(cwd: string, surface: Surface | undefined, touched: string[], scope: string[], entry: undefined, jobId: string): Promise<string | undefined>;
        };
        const jobId = "job-m21-oversized";
        // A job has always created the runs directory before its surface is recorded.
        await mkdir(join(root, "runs", "plans"), { recursive: true });
        const state: { record: { job_id: string }; fingerprintSurface?: Surface } = { record: { job_id: jobId } };
        // 1 500 paths of 1 500 characters: within the path cap, past the 2 MiB sidecar cap.
        const paths = Array.from({ length: 1_500 }, (_, index) => `dir/${String(index).padStart(4, "0")}-${"x".repeat(1_490)}`);
        const warnings: string[] = [];
        await internals.recordFingerprintSurface(state, { scheme: "paths", paths }, warnings);
        const whole = { scheme: "whole_tree", reason: "surface_too_large" };
        expect(state.fingerprintSurface).toEqual(whole);
        expect(await internals.fingerprintSurfaceOf(jobId)).toEqual(whole);
        await restart("");
        expect(await (runner as unknown as typeof internals).fingerprintSurfaceOf(jobId)).toEqual(whole);

        const taken = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
        if (!taken.ok) throw new Error("The test checkout could not be snapshotted.");
        const fresh = runner as unknown as typeof internals;
        expect(await fresh.sharedWriteDigest(repo, undefined, ["tracked.txt"], [], undefined, jobId)).toBe(taken.snapshot.tree);
        expect(await fresh.sharedWriteDigest(repo, whole as Surface, [], ["tracked.txt"], undefined, jobId)).toBe(taken.snapshot.tree);
      });

      it("M22: a no-change worktree producer is reviewed under the bare tree a standalone review of that worktree computes", async () => {
        savePlan("unchanged", {}, [
          worktreeAuthor("author", { prompt: script(say("nothing to change")) }), reviewItem("review", "author", { role: "code_review" }),
        ]);
        const author = await runner.run({ plan_id: "unchanged", subtask_id: "author" });
        const review = await runner.run({ plan_id: "unchanged", subtask_id: "review" });
        expect(review.status).toBe("completed");
        const digest = (await lineageOf(review)).rounds[0].artifact_digest;
        const taken = await snapshotTree(author.worktree?.path ?? repo, { createRef: false, locksDir: join(root, "locks") });
        if (!taken.ok) throw new Error("The worktree could not be snapshotted.");
        expect(digest).toBe(taken.snapshot.tree);
        expect(digest).toBe(git(repo, "rev-parse", "HEAD^{tree}").trim());
        expect(digest).not.toMatch(/^commit:/);
      });

      it("M24: a parent directory swapped for an escaping symlink makes the path unreadable (fail closed, never absent)", async () => {
        await mkdir(join(repo, "dir"));
        await writeFile(join(repo, "dir", "file.txt"), "hello\n");
        const budget = () => ({ bytes: 1024 * 1024 });
        const blobId = git(repo, "hash-object", "dir/file.txt").trim();
        expect(await workingBlobOid(repo, "dir/file.txt", budget())).toBe(`blob:100644:${blobId}`);
        expect(await workingBlobOid(repo, "dir/missing.txt", budget())).toBeNull();
        // Negative control: the very same names once the verified parent is swapped for a symlink leading outside the checkout.
        const outside = join(root, "outside-dir");
        await mkdir(outside);
        await writeFile(join(outside, "file.txt"), "hello\n");
        await rm(join(repo, "dir"), { recursive: true });
        await symlink(outside, join(repo, "dir"));
        expect(await workingBlobOid(repo, "dir/file.txt", budget())).toBeUndefined();
        expect(await workingBlobOid(repo, "dir/missing.txt", budget())).toBeUndefined();
      });

      it("M25: a generation-0 candidate is not gated by the exhaustion of the reopened generation-1 cycle", async () => {
        await restart("max_review_rounds = 1");
        runner.savePlan({ plan_id: "generations", cwd: repo, items: [worktreeAuthor("author")] });
        const first = await runner.run({ plan_id: "generations", subtask_id: "author", prompt: writeCode({ "feature.txt": "first\n" }) });
        expect((await reviewWorktree(first, "approve")).lineage_id).toBe(first.lineage_id);
        expect((await lineageOf(first)).status).toBe("approved");
        // A new write of the same artifact supersedes the approved cycle and reopens the lineage at the next generation.
        const second = await runner.run({ plan_id: "generations", subtask_id: "author", prompt: writeCode({ "feature.txt": "second\n" }) });
        expect(second.lineage_id).toBe(first.lineage_id);
        expect(second.lineage_generation).toBeGreaterThan(first.lineage_generation ?? 0);
        expect((await lineageOf(second))).toMatchObject({ status: "closed", closed_reason: "superseded" });
        // A standalone review of the generation-0 worktree belongs to the finished cycle: it never reopens the lineage.
        expect((await reviewWorktree(first, "approve")).lineage_id).toBeUndefined();
        expect((await lineageOf(second)).status).toBe("closed");
        // A standalone review of the repair's worktree is counted: it reopens the lineage's next cycle (and exhausts it here).
        const reviewed = await reviewWorktree(second, "request_changes", [blocker("A")]);
        expect(reviewed.lineage_id).toBe(first.lineage_id);
        expect((await lineageOf(second)).status).toBe("exhausted");

        // Both the lineage gate and the plan's artifact-level exhaustion are generation-aware.
        expect((await runner.getPlanProgress("generations"))?.review_exhausted).toContain("author");
        const checked = await runner.integrate({ action: "check", job_ids: [first.job_id] });
        expect(checked.check).toBeDefined();
        const refused = await rejection(runner.integrate({ action: "check", job_ids: [second.job_id] }));
        expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id } });
      });

      it("M26: check and stage are refused while a review of a candidate lineage is in flight, and run once it settled", async () => {
        const author = await worktreeWork("busy-stage");
        await reviewWorktree(author, "approve");
        const key = await repoKey();
        const inFlight = await lineages().reserveReviewRound({ repoKey: key, lineageId: author.lineage_id!, artifactDigest: "next-version", reviewerKey: "peer" });
        if (!inFlight.ok) throw new Error("The in-flight reservation was refused.");
        for (const action of ["check", "stage"] as const) {
          const refused = await rejection(runner.integrate({ action, job_ids: [author.job_id] }));
          expect(refused, action).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
          expect(refused.message, action).toMatch(/review in flight/);
        }
        expect(await readdir(join(root, "worktrees")).then((names) => names.some((name) => name.startsWith("integration-")))).toBe(false);
        // Each refusal released its claim at once.
        const probe = mintLineageOwner();
        try {
          expect((await lineages().acquireIntegrationClaim(key, [author.lineage_id!], { owner: probe })).ok).toBe(true);
          expect(await lineages().releaseIntegrationClaim(key, probe.token)).toBe(1);
        } finally {
          retireLineageOwner(probe);
        }
        expect(await lineages().releaseReviewRoundReservation(key, author.lineage_id!, inFlight.reservation_token)).toBe(true);
        expect((await runner.integrate({ action: "check", job_ids: [author.job_id] })).check).toBeDefined();
        expect((await runner.integrate({ action: "stage", job_ids: [author.job_id] })).stage?.ok).toBe(true);
      });

      it("M27: a failed post-apply marker write keeps the recovery marker; reconcile keeps it while ambiguous, then settles the landed apply", async () => {
        const author = await worktreeWork("marker");
        await reviewWorktree(author, "approve");
        const key = await repoKey();
        const approved = await lineages().getLineage(key, author.lineage_id!);
        expect(approved?.status).toBe("approved");
        const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
        expect(staged.stage?.ok).toBe(true);
        const marker = join(root, "runs", "plans", ".lineage-pending", `closure-${staged.integration_id}.json`);

        type WriteClosure = (stageId: string, found: unknown, applied: boolean, evidence?: unknown) => Promise<void>;
        const internals = runner as unknown as { writePendingClosure: WriteClosure };
        const original = internals.writePendingClosure.bind(runner);
        internals.writePendingClosure = async (stageId, found, applied, evidence) => {
          if (applied) throw new Error("disk full");
          return original(stageId, found, applied, evidence);
        };
        try {
          await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toBeDefined();
        } finally {
          internals.writePendingClosure = original;
        }
        // Git landed the apply; the pre-apply marker survived the failed post-apply write.
        expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
        expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({ applied: false, lineages: [{ lineage_id: author.lineage_id, generation: approved!.generation }] });
        expect((await lineages().getLineage(key, author.lineage_id!))?.status).toBe("approved");

        // Ambiguous evidence (the landed path was edited since): the marker is kept, nothing is closed.
        await writeFile(join(repo, "feature.txt"), "edited after the apply\n");
        await runner.reconcileOrphanedJobs(true);
        await access(marker);
        expect((await lineages().getLineage(key, author.lineage_id!))?.status).toBe("approved");

        // The landed content is back: the apply is settled at the applied generation and the marker removed.
        await writeFile(join(repo, "feature.txt"), "feature\n");
        await runner.reconcileOrphanedJobs(true);
        expect(await lineages().getLineage(key, author.lineage_id!)).toMatchObject({
          status: "closed", closed_reason: "applied", generation: approved!.generation + 1,
        });
        await expect(access(marker)).rejects.toThrow();
      });

      it("M34: two large peer verdicts exhausting a lineage keep meta.json readable with a bounded packet and the full one on disk", async () => {
        await restart("max_review_rounds = 1");
        savePlan("large", {}, [
          sharedAuthor("author"),
          reviewItem("review1", "author"),
          reviewItem("review2", "author", { role: "code_review", ...CROSS_VENDOR }),
        ]);
        const large = (prefix: string) => Array.from({ length: 40 }, (_, index) => blocker(`${prefix}${index}`, {
          description: `The handler for case ${prefix}${index} returns the wrong value ${"because of a long story ".repeat(60)}`,
        }));
        const author = await runner.run({ plan_id: "large", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
        const first = await runner.run({ plan_id: "large", subtask_id: "review1", prompt: reviewPrompt("request_changes", large("A")) });
        expect(first.result?.contract).toBe("valid");
        expect(first.result?.review_exhausted).toBeUndefined();
        const second = await runner.run({ plan_id: "large", subtask_id: "review2", prompt: reviewPrompt("request_changes", large("B")) });
        expect(second.result?.contract).toBe("valid");
        expect((await lineageOf(author)).status).toBe("exhausted");

        const packet = second.result?.review_exhausted;
        expect(packet).toMatchObject({ lineage_id: author.lineage_id, reason: "budget_exhausted", next_step: "ask_user", details_truncated: true, open_blockers_total: 80 });
        expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(32 * 1024);
        expect(packet?.open_blockers.length).toBeGreaterThan(0);
        const full = JSON.parse(await readFile(packet!.full_packet_path!, "utf8")) as { open_blockers: unknown[] };
        expect(packet!.full_packet_path).toBe(join(root, "runs", second.job_id, "review-exhausted.json"));
        expect(full.open_blockers).toHaveLength(80);

        const metaBytes = (await stat(join(root, "runs", second.job_id, "meta.json"))).size;
        expect(metaBytes).toBeLessThan(262_144 / 2);
        const stored = await new JobStore(join(root, "runs")).readStoredJobMeta(second.job_id);
        expect(stored?.result?.review_exhausted).toMatchObject({ lineage_id: author.lineage_id, reason: "budget_exhausted", details_truncated: true });
        expect(stored?.result?.structured).toMatchObject({ decision: "request_changes" });
      });
    });

    describe("Round-3 Pass B regressions (M5, M6, M9, M12, M14, M16, M18, M19, M21, M22, M24-M27, M33, M34)", () => {
      type Surface = { scheme: "whole_tree"; reason: string } | { scheme: "paths"; paths: string[] };
      const writeCode = (files: Record<string, string>) =>
        script(Object.entries(files).map(([file, content]) => writeFileCode(file, content)).join("") + say("done"));
      const pendingDir = () => join(root, "runs", "plans", ".lineage-pending");
      const storeFile = async () => join(lineages().getLineageDir(), `${await repoKey()}.json`);
      /** Rewrites one lineage of the durable store in place (fault injection: an old record, an evicted history). */
      async function mutateLineage(lineageId: string, change: (entry: Record<string, unknown>) => void): Promise<void> {
        const path = await storeFile();
        const store = JSON.parse(await readFile(path, "utf8")) as { lineages: Record<string, Record<string, unknown>> };
        change(store.lineages[lineageId]);
        await writeFile(path, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
      }
      const configOf = () => (runner as unknown as { options: { configManager: ConfigManager } }).options.configManager.reloadIfChanged();

      it("M5: every exact dirty name of one display path is fingerprinted: an unchanged pair is a no-op, an edit of either is a new round", async () => {
        if (process.platform === "win32") return;
        await writeFile(join(repo, "x.txt"), "plain\n");
        await writeFile(join(repo, "x.txt "), "spaced\n");
        const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
        expect(first.result?.contract).toBe("valid");
        const noOp = await rejection(runner.run({ ...STANDALONE, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("approve") }));
        expect(noOp).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, reason: "no_op_repair" } });

        // Negative control: the plain name alone changes (the spaced one is identical): a real new version, never a no-op.
        await restart("");
        await writeFile(join(repo, "feature.txt"), "other artifact\n");
        git(repo, "add", "feature.txt");
        git(repo, "commit", "-qm", "New base");
        await writeFile(join(repo, "x.txt"), "plain\n");
        const again = await runner.run({ ...STANDALONE, cwd: repo, context_id: "ctx-m5-pair", prompt: reviewPrompt("request_changes", [blocker("A")]) });
        await writeFile(join(repo, "x.txt"), "plain, edited\n");
        const second = await runner.run({ ...STANDALONE, cwd: repo, context_id: "ctx-m5-pair", continue_from_job_id: again.job_id, prompt: reviewPrompt("approve") });
        expect(second.status).toBe("completed");
        expect((await lineageOf(second)).rounds.map((entry) => entry.round)).toEqual([1, 2]);
      });

      it("M5: a whole-tree dirty scan of an already-found lineage binds the round to the whole tree", async () => {
        await writeFile(join(repo, "feature.txt"), "draft 1\n");
        const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
        expect(first.result?.contract).toBe("valid");
        // More dirty paths than the scan keeps exactly (1 000) make it a whole-tree scan.
        await mkdir(join(repo, "bulk"));
        await Promise.all(Array.from({ length: 1_001 }, (_, index) => writeFile(join(repo, "bulk", `${index}.txt`), `${index}\n`)));
        // No continuation: the lineage is found by the overlap of the dirty surface (the already-found branch).
        const second = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("approve") });
        expect(second.status).toBe("completed");
        expect(second.lineage_id).toBe(first.lineage_id);
        const taken = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
        if (!taken.ok) throw new Error("The test checkout could not be snapshotted.");
        const entry = await lineageOf(second);
        expect(entry.rounds).toHaveLength(2);
        expect(entry.rounds[1].artifact_digest).toBe(taken.snapshot.tree);
      });

      it("M6: a finding on an explicit directory (src/dir.v1/) goes to the lineage whose glob covers it, through the runner", async () => {
        await mkdir(join(repo, "src"), { recursive: true });
        // `a` touches a file outside src/dir.v1: only its glob scope can hold the directory the finding names.
        savePlan("dirs", {}, [
          sharedAuthor("a", { scope: ["src/**/*.ts"], prompt: writeCode({ "src/main.ts": "A\n" }) }),
          sharedAuthor("b", { scope: ["b.txt"], prompt: writeCode({ "b.txt": "B\n" }) }),
          readonlyItem("review", {
            role: "code_review", depends_on: ["a", "b"], output: "verdict",
            prompt: reviewPrompt("request_changes", [blocker("D", { file: "src/dir.v1/", evidence: "src/dir.v1/ (D)" })]),
          }),
        ]);
        const a = await runner.run({ plan_id: "dirs", subtask_id: "a" });
        const b = await runner.run({ plan_id: "dirs", subtask_id: "b" });
        expect(a.lineage_id).not.toBe(b.lineage_id);
        const review = await runner.run({ plan_id: "dirs", subtask_id: "review" });
        expect(review.result?.contract).toBe("valid");
        expect((await lineageOf(a)).rounds[0].open_blockers.map((item) => item.finding_id)).toEqual(["D"]);
        expect((await lineageOf(b)).rounds[0].open_blockers.map((item) => item.finding_id)).not.toContain("D");
      });

      it("M9: a failed plan-round give-back persists a durable pending marker that reconcile settles idempotently", async () => {
        savePlan("pending-release", {}, [sharedAuthor("author"), reviewItem("review", "author", { prompt: script("process.exit(3)") })]);
        await runner.run({ plan_id: "pending-release", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
        const planLedger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
        const original = planLedger.releaseReviewRound.bind(planLedger);
        let calls = 0;
        planLedger.releaseReviewRound = async () => { calls++; throw new Error("disk full"); };
        let failed: JobRecord;
        try {
          failed = await runner.run({ plan_id: "pending-release", subtask_id: "review" });
        } finally {
          planLedger.releaseReviewRound = original;
        }
        expect(failed.status).toBe("failed");
        expect(calls).toBeGreaterThanOrEqual(2);
        // The give-back failed: the plan round is still held, and the durable marker records it.
        expect((await runner.getPersistedPlan("pending-release"))?.review_rounds?.author?.versions).toHaveLength(1);
        const markers = (await readdir(pendingDir())).filter((name) => name.startsWith("planrelease-"));
        expect(markers).toHaveLength(1);
        expect(JSON.parse(await readFile(join(pendingDir(), markers[0]), "utf8"))).toMatchObject({
          kind: "plan_round_release", plan_id: "pending-release", artifact_key: "author", job_id: failed.job_id,
        });

        await runner.reconcileOrphanedJobs(true);
        expect((await runner.getPersistedPlan("pending-release"))?.review_rounds?.author?.versions ?? []).toEqual([]);
        expect((await readdir(pendingDir())).filter((name) => name.startsWith("planrelease-"))).toEqual([]);
        // Idempotent: another pass finds nothing to settle and changes nothing.
        await runner.reconcileOrphanedJobs(true);
        expect((await runner.getPersistedPlan("pending-release"))?.review_rounds?.author?.versions ?? []).toEqual([]);
        const retried = await runner.run({ plan_id: "pending-release", subtask_id: "review", prompt: reviewPrompt("approve") });
        expect(retried.status).toBe("completed");
      });

      it("M9: a marker whose give-back still fails is kept for the next reconcile pass", async () => {
        savePlan("pending-kept", {}, [sharedAuthor("author"), reviewItem("review", "author", { prompt: script("process.exit(3)") })]);
        await runner.run({ plan_id: "pending-kept", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
        const planLedger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
        const original = planLedger.releaseReviewRound.bind(planLedger);
        planLedger.releaseReviewRound = async () => { throw new Error("disk full"); };
        try {
          await runner.run({ plan_id: "pending-kept", subtask_id: "review" });
          await runner.reconcileOrphanedJobs(true);
          expect((await readdir(pendingDir())).filter((name) => name.startsWith("planrelease-"))).toHaveLength(1);
        } finally {
          planLedger.releaseReviewRound = original;
        }
        await runner.reconcileOrphanedJobs(true);
        expect((await readdir(pendingDir())).filter((name) => name.startsWith("planrelease-"))).toEqual([]);
        expect((await runner.getPersistedPlan("pending-kept"))?.review_rounds?.author?.versions ?? []).toEqual([]);
      });

      it("M12: a fast-tier plan's producerless review refuses round 3 with REVIEW_EXHAUSTED", async () => {
        savePlan("fast-solo", { workflow_policy: { tier: "fast", repair_allowance: 1 } }, [
          readonlyItem("review", { role: "code_review", output: "verdict" }),
        ]);
        for (const [index, decision] of ["request_changes", "request_changes"].entries()) {
          await writeFile(join(repo, "feature.txt"), `draft ${index + 1}\n`);
          const reviewed = await runner.run({ plan_id: "fast-solo", subtask_id: "review", prompt: reviewPrompt(decision, [blocker("A")]) });
          expect(reviewed.result?.contract, `round ${index + 1}`).toBe("valid");
        }
        await writeFile(join(repo, "feature.txt"), "draft 3\n");
        const refused = await rejection(runner.run({ plan_id: "fast-solo", subtask_id: "review", prompt: reviewPrompt("approve") }));
        expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED" });
      });

      it("M12: a fast-tier plan continuing a standard lineage at round 2 refuses its round 3 with REVIEW_EXHAUSTED", async () => {
        await writeFile(join(repo, "feature.txt"), "draft 1\n");
        const first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A"), blocker("B")]) });
        await writeFile(join(repo, "feature.txt"), "draft 2\n");
        const second = await runner.run({
          ...STANDALONE, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("request_changes", [blocker("A")], { closed: ["B"] }),
        });
        expect(second.result?.contract).toBe("valid");
        const carried = await lineageOf(second);
        expect(carried).toMatchObject({ status: "active" });
        expect(carried.rounds).toHaveLength(2);

        savePlan("fast-cont", { context_id: STANDALONE.context_id, workflow_policy: { tier: "fast", repair_allowance: 1 } }, [
          readonlyItem("review", { role: "code_review", output: "verdict" }),
        ]);
        await writeFile(join(repo, "feature.txt"), "draft 3\n");
        const refused = await rejection(runner.run({
          plan_id: "fast-cont", subtask_id: "review", context_id: STANDALONE.context_id, continue_from_job_id: second.job_id,
          prompt: reviewPrompt("approve"),
        }));
        expect(refused).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id } });
      });

      describe("M14: confirmation independence and coverage fail closed", () => {
        type RouteRefusal = (target: { repoKey: string; lineageId: string }, route: Record<string, unknown>) => Promise<string | undefined>;
        const refusalOf = (lineageId: string, route: Record<string, unknown>) => repoKey().then((key) =>
          (runner as unknown as { confirmationRouteRefusal: RouteRefusal }).confirmationRouteRefusal({ repoKey: key, lineageId }, {
            ...CROSS_VENDOR, vendor: "openai", config: configOf(), ...route,
          }));

        it("refuses without positive producer-vendor evidence (no history, producer records gone)", async () => {
          savePlan("vendorless");
          const author = await runner.run({ plan_id: "vendorless", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
          expect(await refusalOf(author.lineage_id!, { subtaskId: "review" })).toBeUndefined();
          await mutateLineage(author.lineage_id!, (entry) => { entry.producer_vendors = []; });
          await restart("");
          await rm(join(root, "runs", author.job_id), { recursive: true, force: true });
          expect(await refusalOf(author.lineage_id!, { subtaskId: "review" })).toMatch(/independence/);
          // No producer job left at all: nothing proves independence either.
          await mutateLineage(author.lineage_id!, (entry) => { entry.job_ids = []; });
          expect(await refusalOf(author.lineage_id!, { subtaskId: "review" })).toMatch(/no producer vendor of the artifact is recorded or readable/);
        });

        it("requires a whole-tree reviewer when the delta surface is whole_tree or past the 512-path cap", async () => {
          savePlan("incomplete");
          const author = await runner.run({ plan_id: "incomplete", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
          expect(await refusalOf(author.lineage_id!, { scope: ["feature.txt"] })).toBeUndefined();
          // The producer's surface becomes whole_tree (its sidecar after a restart).
          await restart("");
          await writeFile(join(root, "runs", "plans", ".fingerprint-surfaces", `${author.job_id}.json`),
            JSON.stringify({ scheme: "whole_tree", reason: "too_many_paths" }) + "\n", { mode: 0o600 });
          expect(await refusalOf(author.lineage_id!, { scope: ["feature.txt"] })).toMatch(/must cover the whole tree/);
          expect(await refusalOf(author.lineage_id!, { subtaskId: "review" })).toBeUndefined();
          expect(await refusalOf(author.lineage_id!, { scope: ["**"] })).toBeUndefined();

          // A tracked surface at the ledger's 512-path cap is incomplete as well.
          await writeFile(join(root, "runs", "plans", ".fingerprint-surfaces", `${author.job_id}.json`),
            JSON.stringify({ scheme: "paths", paths: ["feature.txt"] }) + "\n", { mode: 0o600 });
          await mutateLineage(author.lineage_id!, (entry) => {
            entry.touched_paths = Array.from({ length: 512 }, (_, index) => `gen/${String(index).padStart(3, "0")}.txt`);
          });
          expect(await refusalOf(author.lineage_id!, { scope: ["gen", "feature.txt"] })).toMatch(/must cover the whole tree/);
          expect(await refusalOf(author.lineage_id!, { subtaskId: "review" })).toBeUndefined();
        });
      });

      it("M16: on an earned confirmation round of a two-peer plan, one cross-vendor approval settles round 4", async () => {
        savePlan("peers4", {}, [
          sharedAuthor("author"),
          reviewItem("review1", "author", { role: "code_review", ...CROSS_VENDOR }),
          reviewItem("review2", "author", { role: "code_review", ...CROSS_VENDOR }),
        ]);
        const rounds = [
          [[blocker("A"), blocker("B"), blocker("C")], {}],
          [[blocker("A"), blocker("B")], { closed: ["C"] }],
          [[blocker("A")], { closed: ["B"] }],
        ] as const;
        let last: JobRecord | undefined;
        for (const [index, [mustFix, extra]] of rounds.entries()) {
          await runner.run({ plan_id: "peers4", subtask_id: "author", prompt: writeCode({ "feature.txt": `v${index + 1}` }) });
          for (const reviewer of ["review1", "review2"]) {
            last = await runner.run({ plan_id: "peers4", subtask_id: reviewer, prompt: reviewPrompt("request_changes", [...mustFix], { ...extra }) });
            expect(last.result?.contract, `${reviewer} round ${index + 1}`).toBe("valid");
          }
        }
        expect(await lineageOf(last!)).toMatchObject({ status: "active", earned_round_status: "eligible" });
        await runner.run({ plan_id: "peers4", subtask_id: "author", prompt: writeCode({ "feature.txt": "v4" }) });
        const ledger = runnerLedger();
        const reserve = ledger.reserveReviewRound.bind(ledger);
        const peersAsked: Array<readonly string[] | undefined> = [];
        ledger.reserveReviewRound = async (input) => {
          peersAsked.push(input.expectedPeers);
          return reserve(input);
        };
        let confirmed: JobRecord;
        try {
          confirmed = await runner.run({ plan_id: "peers4", subtask_id: "review1", prompt: reviewPrompt("approve", [], { closed: ["A"] }) });
        } finally {
          ledger.reserveReviewRound = reserve;
        }
        // The runner itself never asks the single confirmation reviewer to wait for its base-round peer.
        expect(peersAsked).toEqual([["review1"]]);
        expect(confirmed.lineage_id).toBe(last!.lineage_id);
        const entry = await lineageOf(confirmed);
        expect(entry).toMatchObject({ status: "approved", earned_round_status: "used" });
        expect(entry.rounds[3]).toMatchObject({ round: 4, is_confirmation: true, status: "completed" });
        expect(entry.rounds[3].expected_peers ?? []).not.toContain("review2");
      });

      it("M18: a write depending on another artifact's author never inherits that author's lineage", async () => {
        savePlan("chain", {}, [
          sharedAuthor("a.author", { scope: ["a.txt"], prompt: writeCode({ "a.txt": "A\n" }) }),
          sharedAuthor("b.author", { scope: ["b.txt"], depends_on: ["a.author"], prompt: writeCode({ "b.txt": "B\n" }) }),
          readonlyItem("review", { role: "code_review", depends_on: ["a.author", "b.author"], output: "verdict", prompt: reviewPrompt("approve") }),
        ]);
        const a = await runner.run({ plan_id: "chain", subtask_id: "a.author" });
        const b = await runner.run({ plan_id: "chain", subtask_id: "b.author" });
        expect(a.lineage_id).toBeDefined();
        expect(b.lineage_id).toBeDefined();
        expect(b.lineage_id).not.toBe(a.lineage_id);
        expect((await lineageOf(a)).job_ids).not.toContain(b.job_id);
        const review = await runner.run({ plan_id: "chain", subtask_id: "review" });
        expect(review.status).toBe("completed");
        expect([...(review.lineage_ids ?? [])].sort()).toEqual([a.lineage_id, b.lineage_id].sort());
      });

      it("M19: without working-state trees the diff is reported unavailable, the surface is the whole tree, and the write is still linked", async () => {
        const internals = runner as unknown as {
          sharedCheckoutTree(cwd: string | undefined): Promise<string | undefined>;
          fingerprintSurfaceOf(jobId: string): Promise<Surface | undefined>;
        };
        savePlan("no-trees", {}, [
          sharedAuthor("author", { scope: undefined, prompt: script(say("nothing to change")) }),
          reviewItem("review", "author", { role: "code_review", inputs: [{ from: "author", part: "diff" }] } as Partial<StoredPlanItem>),
        ]);
        const original = internals.sharedCheckoutTree;
        internals.sharedCheckoutTree = async () => undefined;
        let written: JobRecord;
        try {
          written = await runner.run({ plan_id: "no-trees", subtask_id: "author" });
        } finally {
          internals.sharedCheckoutTree = original;
        }
        expect(written.status).toBe("completed");
        const result = written.result as (typeof written.result & { diff_unavailable?: string; touched_paths_incomplete?: boolean });
        expect(result?.diff_unavailable).toBe("working_state_snapshot_unavailable");
        expect(result?.touched_paths_incomplete).toBe(true);
        expect(written.lineage_id).toMatch(/^lin_[0-9a-f]{24}$/);
        expect(await internals.fingerprintSurfaceOf(written.job_id)).toMatchObject({ scheme: "whole_tree" });

        const before = invocations.length;
        const review = await runner.run({ plan_id: "no-trees", subtask_id: "review" });
        expect(review.status).toBe("completed");
        expect(invocations.slice(before).some((input) => input.prompt.includes("The diff of author is unavailable"))).toBe(true);
      });

      it("M19: a capture without any snapshot flags the diff unavailable and the surface unknown instead of returning nothing", async () => {
        const internals = runner as unknown as {
          captureSharedWriteArtifact(state: unknown, cwd: string, secrets: string[], warnings: string[]): Promise<{
            touched: string[]; diff: string; diffUnavailable?: string; touchedIncomplete?: boolean; surfaceUnknown?: boolean;
          } | undefined>;
          fingerprintSurfaceOf(jobId: string): Promise<Surface | undefined>;
        };
        await mkdir(join(root, "runs", "plans"), { recursive: true });
        const state = { record: { job_id: "job-m19-direct" }, execution: { cwd: { gitTopLevel: repo, relativeCwd: "" } } };
        const warnings: string[] = [];
        const captured = await internals.captureSharedWriteArtifact(state, repo, [], warnings);
        expect(captured).toMatchObject({
          touched: [], diffUnavailable: "working_state_snapshot_unavailable", touchedIncomplete: true, surfaceUnknown: true,
        });
        expect(await internals.fingerprintSurfaceOf("job-m19-direct")).toMatchObject({ scheme: "whole_tree" });
        expect(warnings.join(" ")).toMatch(/diff is unavailable/);
      });

      it("M21: a latest producer whose sidecar failed is whole_tree in memory and after a restart, never borrowing an earlier surface", async () => {
        const internals = () => runner as unknown as {
          saveFingerprintSurface(jobId: string, surface: Surface): Promise<void>;
          fingerprintSurfaceOf(jobId: string): Promise<Surface | undefined>;
          latestProducerSurface(entry: LineageEntry): Promise<{ surface: Surface; scope: string[] } | undefined>;
          fingerprintPathsOf(node: unknown, live: JobRecord | undefined, cwd: string): Promise<{ paths: string[] } | undefined>;
        };
        await mkdir(join(repo, "src"));
        savePlan("sidecar", {}, [sharedAuthor("author", { scope: ["src/**"] })]);
        const first = await runner.run({ plan_id: "sidecar", subtask_id: "author", prompt: writeCode({ "src/one.ts": "v1\n" }) });
        expect(await internals().fingerprintSurfaceOf(first.job_id)).toEqual({ scheme: "paths", paths: ["src/one.ts"] });
        const live = internals();
        const original = live.saveFingerprintSurface;
        live.saveFingerprintSurface = async () => { throw new Error("disk full"); };
        let second: JobRecord;
        try {
          second = await runner.run({ plan_id: "sidecar", subtask_id: "author", prompt: script(say("nothing to change")) });
        } finally {
          live.saveFingerprintSurface = original;
        }
        expect(second.status).toBe("completed");
        expect(second.result?.touched_paths ?? []).toEqual([]);
        expect(second.lineage_id).toBe(first.lineage_id);

        const check = async () => {
          const view = internals();
          expect(await view.fingerprintSurfaceOf(second.job_id)).toMatchObject({ scheme: "whole_tree" });
          const node = (await runner.getPersistedPlan("sidecar"))!.nodes.author;
          expect(await view.fingerprintPathsOf(node, undefined, repo)).toBeUndefined();
          const latest = await view.latestProducerSurface(await lineageOf(second));
          expect(latest?.surface.scheme).toBe("whole_tree");
        };
        await check();
        await restart("");
        await check();
      });

      it("M22: a planned review's first producer link remembers the worktree, so a standalone review of it joins the same lineage", async () => {
        savePlan("unchanged-link", {}, [
          worktreeAuthor("author", { prompt: script(say("nothing to change")) }),
          reviewItem("review", "author", { role: "code_review", prompt: reviewPrompt("request_changes", [blocker("A")]) }),
        ]);
        const author = await runner.run({ plan_id: "unchanged-link", subtask_id: "author" });
        expect(author.lineage_id).toBeUndefined();
        const review = await runner.run({ plan_id: "unchanged-link", subtask_id: "review" });
        expect(review.result?.contract).toBe("valid");
        const entry = await lineageOf(review);
        expect(entry.worktree_paths ?? [entry.worktree_path]).toContain(author.worktree?.path);
        const bareTree = git(repo, "rev-parse", "HEAD^{tree}").trim();
        expect(entry.rounds[0].artifact_digest).toBe(bareTree);
        // The standalone review of the very same unchanged worktree hashes the same bare tree in the same lineage: it joins round 1.
        const standalone = await reviewWorktree(author, "approve");
        expect(standalone.lineage_id).toBe(review.lineage_id);
        const joined = await lineageOf(standalone);
        expect(joined.rounds).toHaveLength(1);
        expect(joined.rounds[0].artifact_digest).toBe(bareTree);
        expect(joined.rounds[0].reviewers.map((reviewer) => reviewer.job_id)).toEqual([review.job_id, standalone.job_id]);
      });

      it("M24: a dangling parent symlink is unreadable (undefined); a missing parent directory is absent (null)", async () => {
        if (process.platform === "win32") return;
        const budget = () => ({ bytes: 1024 * 1024 });
        await symlink(join(root, "outside-missing", "nonexistent"), join(repo, "dir"));
        expect(await workingBlobOid(repo, "dir/sub/file.txt", budget())).toBeUndefined();
        expect(await workingBlobOid(repo, "dir/file.txt", budget())).toBeUndefined();
        expect(await workingBlobOid(repo, "missing-dir/file.txt", budget())).toBeNull();
        expect(await workingBlobOid(repo, "missing-dir/deeper/file.txt", budget())).toBeNull();
      });

      it("M25: a generation-0 worktree never rejoins the generation-1 cycle, whether it is active or exhausted", async () => {
        await restart("max_review_rounds = 2");
        runner.savePlan({ plan_id: "gen-active", cwd: repo, items: [worktreeAuthor("author")] });
        const first = await runner.run({ plan_id: "gen-active", subtask_id: "author", prompt: writeCode({ "feature.txt": "first\n" }) });
        expect((await reviewWorktree(first, "approve")).lineage_id).toBe(first.lineage_id);
        const second = await runner.run({ plan_id: "gen-active", subtask_id: "author", prompt: writeCode({ "feature.txt": "second\n" }) });
        expect(second.lineage_id).toBe(first.lineage_id);
        const opened = await reviewWorktree(second, "request_changes", [blocker("A")]);
        expect(opened.lineage_id).toBe(first.lineage_id);
        const active = await lineageOf(second);
        expect(active.status).toBe("active");
        const stale = await reviewWorktree(first, "approve");
        expect(stale.lineage_id).not.toBe(first.lineage_id);
        const after = await lineageOf(second);
        expect(after).toMatchObject({ status: "active", generation: active.generation });
        expect(after.rounds).toHaveLength(active.rounds.length);

        // Exhausted: a generation-1 cycle at its budget is never reopened or charged by the generation-0 worktree either.
        await restart("max_review_rounds = 1");
        git(repo, "commit", "-q", "--allow-empty", "-m", "Next base");
        runner.savePlan({ plan_id: "gen-exhausted", cwd: repo, items: [worktreeAuthor("author")] });
        const old = await runner.run({ plan_id: "gen-exhausted", subtask_id: "author", prompt: writeCode({ "other.txt": "first\n" }) });
        expect((await reviewWorktree(old, "approve")).lineage_id).toBe(old.lineage_id);
        const repair = await runner.run({ plan_id: "gen-exhausted", subtask_id: "author", prompt: writeCode({ "other.txt": "second\n" }) });
        expect(repair.lineage_id).toBe(old.lineage_id);
        expect((await reviewWorktree(repair, "request_changes", [blocker("A", { file: "other.txt", evidence: "other.txt line 1 (A)" })])).lineage_id).toBe(old.lineage_id);
        expect((await lineageOf(repair)).status).toBe("exhausted");
        const late = await reviewWorktree(old, "approve");
        expect(late.lineage_id).not.toBe(old.lineage_id);
        expect((await lineageOf(repair)).status).toBe("exhausted");
      });

      it("M26: check, stage and apply hold every candidate (one without any lineage too): a late link or review of it is refused until released", async () => {
        const author = await worktreeWork("reclaim");
        await reviewWorktree(author, "approve");
        const key = await repoKey();
        // The candidate is bound to no lineage at all when the integration claims it (`lineageIds: []`).
        const path = await storeFile();
        const raw = JSON.parse(await readFile(path, "utf8")) as {
          lineages: Record<string, LineageEntry>; candidate_to_lineage?: Record<string, unknown>;
        };
        for (const [id, entry] of Object.entries(raw.lineages)) {
          if (entry.job_ids.includes(author.job_id)) delete raw.lineages[id];
        }
        for (const jobId of Object.keys(raw.candidate_to_lineage ?? {})) delete raw.candidate_to_lineage![jobId];
        await writeFile(path, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
        await restart("");

        const ledger = runnerLedger();
        const original = ledger.acquireIntegrationClaim.bind(ledger);
        const late = { link: [] as unknown[], review: [] as unknown[], heldCandidates: [] as Array<readonly string[] | undefined> };
        ledger.acquireIntegrationClaim = async (...args: Parameters<LineageLedger["acquireIntegrationClaim"]>) => {
          const claim = await original(...args);
          late.heldCandidates.push(args[2]?.candidateJobIds);
          if (claim.ok) {
            // Right after the integration's last lineage read: bind the candidate to a BRAND-NEW lineage, or admit a review of it.
            late.link.push(await lineages().linkJobToLineage(key, `lin_${"b".repeat(24)}`, { jobId: author.job_id, kind: "author" })
              .then(() => "linked", (error: unknown) => error));
            late.review.push(await lineages().reserveReviewRound({
              repoKey: key, lineageId: `lin_${"c".repeat(24)}`, jobId: "job-late-reviewer", producerJobIds: [author.job_id],
              artifactDigest: "late", reviewerKey: "late",
            }));
          }
          return claim;
        };
        let staged: Awaited<ReturnType<OrchestratorRunner["integrate"]>>;
        try {
          expect((await runner.integrate({ action: "check", job_ids: [author.job_id] })).check).toBeDefined();
          staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
          expect(staged.stage?.ok).toBe(true);
          const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
          expect(applied.apply?.applied).toBe(true);
        } finally {
          ledger.acquireIntegrationClaim = original;
        }
        expect(late.heldCandidates).toEqual([[author.job_id], [author.job_id], [author.job_id]]);
        expect(late.link).toHaveLength(3);
        for (const refused of late.link) {
          expect(refused).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true, refused: "integration_claimed", job_id: author.job_id });
        }
        expect(late.review).toHaveLength(3);
        for (const refused of late.review) expect(refused).toMatchObject({ ok: false, refused: "integration_claimed" });
        // Nothing was bound behind the claim, and every claim was released.
        expect(await lineages().getLineage(key, `lin_${"b".repeat(24)}`)).toBeUndefined();
        const store = JSON.parse(await readFile(path, "utf8")) as { integration_claims?: Record<string, unknown>; integration_candidate_claims?: Record<string, unknown> };
        expect(Object.keys(store.integration_claims ?? {})).toEqual([]);
        expect(Object.keys(store.integration_candidate_claims ?? {})).toEqual([]);
        // Released: the very same link now succeeds.
        const linked = await lineages().linkJobToLineage(key, `lin_${"b".repeat(24)}`, { jobId: author.job_id, kind: "author" });
        expect(linked.job_ids).toContain(author.job_id);
      });

      it("M26: a planned review of a claimed candidate is refused as retryable CONCURRENCY_LIMIT (integration_claimed), then admitted", async () => {
        runner.savePlan({
          plan_id: "claimed-producer", cwd: repo,
          items: [worktreeAuthor("author", { prompt: writeCode({ "feature.txt": "feature\n" }) }), reviewItem("review", "author", { role: "code_review" })],
        });
        const author = await runner.run({ plan_id: "claimed-producer", subtask_id: "author" });
        expect(author.lineage_id).toBeDefined();
        const key = await repoKey();
        const owner = mintLineageOwner();
        try {
          // Only the candidate is held (no lineage claim): the refusal comes from the producer the review would bind.
          const claim = await lineages().acquireIntegrationClaim(key, [], { owner, candidateJobIds: [author.job_id] });
          expect(claim).toMatchObject({ ok: true, candidate_job_ids: [author.job_id] });
          const ledger = runnerLedger();
          const reserve = ledger.reserveReviewRound.bind(ledger);
          const admissions: unknown[] = [];
          ledger.reserveReviewRound = async (input) => {
            const result = await reserve(input);
            admissions.push(result);
            return result;
          };
          let refused: StructuredError;
          try {
            refused = await rejection(runner.run({ plan_id: "claimed-producer", subtask_id: "review" }));
          } finally {
            ledger.reserveReviewRound = reserve;
          }
          expect(refused).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true, details: { refused: "integration_claimed" } });
          // Refused at admission itself (the runner passed the producer), never reserved and then unwound at the producer link.
          expect(admissions).toEqual([expect.objectContaining({ ok: false, refused: "integration_claimed" })]);
          expect((await lineages().getLineage(key, author.lineage_id!))?.active_reservations).toEqual([]);
          await lineages().releaseIntegrationClaim(key, owner.token);
        } finally {
          retireLineageOwner(owner);
        }
        const review = await runner.run({ plan_id: "claimed-producer", subtask_id: "review" });
        expect(review.status).toBe("completed");
        expect(review.lineage_id).toBe(author.lineage_id);
      });

      it("M26: a generation_changed claim refusal is re-gated and retried within the bounded attempts, then succeeds", async () => {
        const author = await worktreeWork("generation-retry");
        await reviewWorktree(author, "approve");
        const ledger = runnerLedger();
        const original = ledger.acquireIntegrationClaim.bind(ledger);
        for (const action of ["check", "stage"] as const) {
          let attempts = 0;
          ledger.acquireIntegrationClaim = async (...args: Parameters<LineageLedger["acquireIntegrationClaim"]>) => {
            attempts++;
            if (attempts === 1) {
              return { ok: false, lineage_id: author.lineage_id!, refused: "generation_changed", message: "Review lineage moved from generation 0 to 1." };
            }
            return original(...args);
          };
          try {
            const done = await runner.integrate({ action, job_ids: [author.job_id] });
            expect(action === "check" ? done.check : done.stage?.ok, action).toBeTruthy();
          } finally {
            ledger.acquireIntegrationClaim = original;
          }
          expect(attempts, action).toBe(2);
        }
        // Every attempt refused: the bounded loop gives up with a retryable CONCURRENCY_LIMIT and holds no claim.
        let attempts = 0;
        ledger.acquireIntegrationClaim = async () => {
          attempts++;
          return { ok: false, lineage_id: author.lineage_id!, refused: "generation_changed", message: "Review lineage moved." };
        };
        try {
          const refused = await rejection(runner.integrate({ action: "check", job_ids: [author.job_id] }));
          expect(refused).toMatchObject({ code: "CONCURRENCY_LIMIT", retryable: true });
        } finally {
          ledger.acquireIntegrationClaim = original;
        }
        expect(attempts).toBe(3);
        const store = JSON.parse(await readFile(await storeFile(), "utf8")) as { integration_claims?: Record<string, unknown> };
        expect(Object.keys(store.integration_claims ?? {})).toEqual([]);
      });

      it("M26: a claim persisted before its acquisition failed is still released in finally", async () => {
        const author = await worktreeWork("claim-error");
        await reviewWorktree(author, "approve");
        const ledger = runnerLedger();
        const original = ledger.acquireIntegrationClaim.bind(ledger);
        ledger.acquireIntegrationClaim = async (...args: Parameters<LineageLedger["acquireIntegrationClaim"]>) => {
          await original(...args);
          throw new Error("fsync of the lineage directory failed");
        };
        try {
          await expect(runner.integrate({ action: "check", job_ids: [author.job_id] })).rejects.toBeDefined();
        } finally {
          ledger.acquireIntegrationClaim = original;
        }
        const store = JSON.parse(await readFile(await storeFile(), "utf8")) as { integration_claims?: Record<string, unknown> };
        expect(Object.keys(store.integration_claims ?? {})).toEqual([]);
        expect((await runner.integrate({ action: "check", job_ids: [author.job_id] })).check).toBeDefined();
      });

      it("M27: the pending closure marker's directory is synced before apply; a failing sync aborts before the working tree changes", async () => {
        const author = await worktreeWork("dirsync");
        await reviewWorktree(author, "approve");
        const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
        expect(staged.stage?.ok).toBe(true);
        type Sync = (directory: string) => Promise<void>;
        const internals = runner as unknown as { syncPendingDirectory: Sync };
        const original = internals.syncPendingDirectory.bind(runner);

        internals.syncPendingDirectory = async () => { throw new Error("EIO on fsync"); };
        try {
          await expect(runner.integrate({ action: "apply", integration_id: staged.integration_id })).rejects.toBeDefined();
        } finally {
          internals.syncPendingDirectory = original;
        }
        await expect(access(join(repo, "feature.txt"))).rejects.toThrow();
        expect((await lineages().getLineage(await repoKey(), author.lineage_id!))?.status).toBe("approved");

        const synced: Array<{ directory: string; applied: boolean }> = [];
        internals.syncPendingDirectory = async (directory) => {
          synced.push({ directory, applied: await access(join(repo, "feature.txt")).then(() => true, () => false) });
          return original(directory);
        };
        try {
          const applied = await runner.integrate({ action: "apply", integration_id: staged.integration_id });
          expect(applied.apply?.applied).toBe(true);
        } finally {
          internals.syncPendingDirectory = original;
        }
        expect(synced.length).toBeGreaterThanOrEqual(2);
        expect(synced[0]).toEqual({ directory: pendingDir(), applied: false });
        expect(synced.some((entry) => entry.applied)).toBe(true);
      });

      it("M33: a review behind a readonly summary goes stale when the author it transitively reviewed reruns", async () => {
        savePlan("transitive-stale", {}, [
          sharedAuthor("author"),
          readonlyItem("summary", { depends_on: ["author"], prompt: script(say("summary of the change")) }),
          reviewItem("review", "summary", { role: "code_review" }),
        ]);
        const author = await runner.run({ plan_id: "transitive-stale", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
        await runner.run({ plan_id: "transitive-stale", subtask_id: "summary" });
        const review = await runner.run({ plan_id: "transitive-stale", subtask_id: "review" });
        expect(review.status).toBe("completed");
        expect(review.lineage_id).toBe(author.lineage_id);
        const recorded = (await runner.getPersistedPlan("transitive-stale"))?.nodes.review.state.reviewed_upstream ?? {};
        expect(Object.keys(recorded).sort()).toEqual(["author", "summary"]);
        expect((await runner.getPlanProgress("transitive-stale"))?.stale_reviews ?? []).toEqual([]);

        await runner.run({ plan_id: "transitive-stale", subtask_id: "author", prompt: writeCode({ "feature.txt": "v2" }) });
        const progress = await runner.getPlanProgress("transitive-stale");
        expect(progress?.stale_reviews).toEqual(["review"]);
        expect(progress?.next_actions.some((action) => action.args.subtask_id === "review")).toBe(true);
      });

      it("M34: an oversized meta.json is fitted under the read bound with its decision and REVIEW_EXHAUSTED pointer intact", async () => {
        const store = new JobStore(join(root, "runs"));
        const jobId = "job-m34-oversized";
        await mkdir(join(root, "runs", jobId), { recursive: true });
        const fullPacketPath = join(root, "runs", jobId, "review-exhausted.json");
        const packet = {
          lineage_id: `lin_${"e".repeat(24)}`, reason: "budget_exhausted", rounds_used: 3, base_rounds: 3, ceiling: 4,
          earned_round: { status: "ineligible", ineligible_because: ["no shrink"] }, blockers_per_round: [3, 3, 3], closed_per_round: [0, 0, 0],
          open_blockers: Array.from({ length: 32 }, (_, index) => ({
            finding_id: `F${index}`, severity: "medium", file: "feature.txt", description: "x".repeat(1_000), grounded: true,
          })),
          last_fingerprint: "s1:abc", reviewers: [], details_truncated: true, open_blockers_total: 32, full_packet_path: fullPacketPath,
          next_step: "ask_user",
        } as const;
        expect(Buffer.byteLength(JSON.stringify(packet))).toBeGreaterThan(32_000);
        await writeFile(fullPacketPath, JSON.stringify({ ...packet, complete: true }) + "\n", { mode: 0o600 });
        const job = {
          job_id: jobId, version: 1, status: "completed", harness: "claude", driver: "claude", model: "claude-sonnet-5-5",
          cli_model: "claude-sonnet-5-5", effort: "low", mode: "readonly", isolation: "shared", security_guarantee: "tool_allowlist",
          cwd: repo, effective_cwd: repo, created_at: new Date().toISOString(), log_path: join(root, "runs", jobId), warnings: [],
          contract_kind: "verdict",
          result: {
            summary: "s".repeat(235 * 1024), truncated: false, total_output_bytes: 235 * 1024, exit_code: 0, duration_ms: 1,
            structured: { decision: "request_changes", reasons: ["r"], must_fix: [] }, contract: "valid", review_exhausted: packet,
          },
        } as unknown as JobRecord;
        await store.persistJobMeta(job);
        expect((await stat(join(root, "runs", jobId, "meta.json"))).size).toBeLessThan(262_144);
        const stored = await store.readStoredJobMeta(jobId);
        expect(stored).toBeDefined();
        expect(stored?.result?.structured).toMatchObject({ decision: "request_changes" });
        expect(stored?.result?.truncated).toBe(true);
        expect(stored?.result?.review_exhausted).toMatchObject({
          code: "REVIEW_EXHAUSTED", lineage_id: packet.lineage_id, reason: "budget_exhausted", next_step: "ask_user",
          full_packet_path: fullPacketPath, details_truncated: true, open_blockers: [], open_blockers_total: 32,
        });
        // The full copy on disk is never overwritten by the pointer.
        expect(JSON.parse(await readFile(fullPacketPath, "utf8"))).toMatchObject({ complete: true });

        // Without a saved copy the packet is written beside meta.json first, and the pointer names it.
        const { full_packet_path: _path, ...unsaved } = packet;
        const otherId = "job-m34-unsaved";
        await mkdir(join(root, "runs", otherId), { recursive: true });
        await store.persistJobMeta({ ...job, job_id: otherId, result: { ...job.result!, review_exhausted: unsaved } } as unknown as JobRecord);
        expect((await stat(join(root, "runs", otherId, "meta.json"))).size).toBeLessThan(262_144);
        const other = await store.readStoredJobMeta(otherId);
        expect(other?.result?.review_exhausted?.full_packet_path).toBe(join(root, "runs", otherId, "review-exhausted.json"));
        expect(JSON.parse(await readFile(join(root, "runs", otherId, "review-exhausted.json"), "utf8")).open_blockers).toHaveLength(32);
      });

      describe("Round-4 Pass 4B regressions (M5, M14, M19, M21, M25, M27, M33)", () => {
        const plansDir = () => join(root, "runs", "plans");
        type Internals = {
          sharedCheckoutTree(cwd: string | undefined): Promise<string | undefined>;
          fingerprintSurfaceOf(jobId: string): Promise<Surface | undefined>;
          fingerprintPathsOf(node: unknown, live: JobRecord | undefined, cwd: string): Promise<{ paths: string[] } | undefined>;
          syncPendingDirectory(directory: string): Promise<void>;
          confirmationRouteRefusal(target: { repoKey: string; lineageId: string; producerJobIds: string[] }, route: Record<string, unknown>): Promise<string | undefined>;
        };
        const internals = () => runner as unknown as Internals;

        /**
         * Rewrites a job's meta.json through the real JobStore with an oversized scope, so only the compacted skeleton tier fits
         * under the read bound (the scope is the one field the trimming tiers keep whole).
         */
        async function compactMeta(jobId: string): Promise<Record<string, unknown>> {
          const store = new JobStore(join(root, "runs"));
          const stored = await store.readStoredJobMeta(jobId);
          expect(stored, `meta.json of ${jobId}`).toBeDefined();
          const padded = Array.from({ length: 3_000 }, (_, index) => `pad/${"x".repeat(120)}/${index}`);
          await store.persistJobMeta({ ...stored!, scope: padded } as JobRecord);
          const metaPath = join(root, "runs", jobId, "meta.json");
          expect((await stat(metaPath)).size).toBeLessThan(262_144);
          const compacted = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
          expect(compacted.warnings).toEqual([expect.stringMatching(/reduced to its identity and decision/)]);
          return compacted;
        }

        it("M5: 513 unchanged dirty paths hash one whole-tree surface in rounds 1 and 2, so round 2 is refused as no_op_repair", async () => {
          await mkdir(join(repo, "bulk"));
          // One path past the ledger's 512 tracked paths, yet far below the dirty scan's own listing bound.
          await Promise.all(Array.from({ length: 513 }, (_, index) => writeFile(join(repo, "bulk", `${String(index).padStart(3, "0")}.txt`), `${index}\n`)));
          const ledger = runnerLedger();
          const reserve = ledger.reserveReviewRound.bind(ledger);
          const digests: Array<string | undefined> = [];
          ledger.reserveReviewRound = async (input) => {
            digests.push(input.artifactDigest);
            return reserve(input);
          };
          let first: JobRecord;
          let noOp: StructuredError;
          try {
            first = await runner.run({ ...STANDALONE, cwd: repo, prompt: reviewPrompt("request_changes", [blocker("A")]) });
            expect(first.result?.contract).toBe("valid");
            // Nothing in the checkout changes between the rounds.
            noOp = await rejection(runner.run({ ...STANDALONE, cwd: repo, continue_from_job_id: first.job_id, prompt: reviewPrompt("approve") }));
          } finally {
            ledger.reserveReviewRound = reserve;
          }
          expect(noOp).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, reason: "no_op_repair" } });
          const taken = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
          if (!taken.ok) throw new Error("The test checkout could not be snapshotted.");
          // Both rounds asked for the IDENTICAL digest: the whole tree, never 513 paths in round 1 and the ledger's 512 in round 2.
          expect(digests).toEqual([taken.snapshot.tree, taken.snapshot.tree]);
          const entry = await lineageOf(first);
          expect(entry).toMatchObject({ status: "exhausted", scope: ["**"] });
          expect(entry.rounds).toHaveLength(1);
        });

        it("M14: a coherence review's earned round 4 admits an independent cross-vendor reviewer of both deliverables, never an Anthropic one", async () => {
          const aBlocker = (id: string) => blocker(id, { file: "a.txt", evidence: `a.txt line 1 (${id})` });
          savePlan("coherence-confirm", {}, [
            sharedAuthor("a.author", { scope: ["a.txt"] }),
            sharedAuthor("b.author", { scope: ["b.txt"], prompt: writeCode({ "b.txt": "B\n" }) }),
            readonlyItem("coherence", { role: "code_review", depends_on: ["a.author", "b.author"], output: "verdict", ...CROSS_VENDOR }),
          ]);
          const b = await runner.run({ plan_id: "coherence-confirm", subtask_id: "b.author" });
          expect(b.status).toBe("completed");
          const verdicts = [
            verdictOf("request_changes", [aBlocker("A"), aBlocker("B"), aBlocker("C")]),
            verdictOf("request_changes", [aBlocker("A"), aBlocker("B")], { closed: ["C"] }),
            verdictOf("request_changes", [aBlocker("A")], { closed: ["B"] }),
          ];
          let third: JobRecord | undefined;
          for (const [index, verdict] of verdicts.entries()) {
            const a = await runner.run({ plan_id: "coherence-confirm", subtask_id: "a.author", prompt: writeCode({ "a.txt": `v${index + 1}\n` }) });
            expect(a.status).toBe("completed");
            third = await runner.run({ plan_id: "coherence-confirm", subtask_id: "coherence", prompt: script(say(verdict)) });
            expect(third.result?.contract, `coherence round ${index + 1}`).toBe("valid");
          }
          const set = await lineageOf(third!);
          expect(set).toMatchObject({ status: "active", earned_round_status: "eligible", artifact_key: "coherence" });
          const fourth = await runner.run({ plan_id: "coherence-confirm", subtask_id: "a.author", prompt: writeCode({ "a.txt": "v4\n" }) });
          expect(fourth.status).toBe("completed");
          // The deliverables keep their own lineages: the set lineage never links (or re-homes) their producers.
          expect(fourth.lineage_id).not.toBe(set.lineage_id);
          expect(b.lineage_id).not.toBe(set.lineage_id);
          expect(set.job_ids).not.toContain(b.job_id);
          expect((await lineages().findLineageByJobId(await repoKey(), b.job_id))?.lineage_id).toBe(b.lineage_id);

          // Anthropic wrote both deliverables: an Anthropic confirmation reviewer is refused, an OpenAI one is independent.
          const target = { repoKey: await repoKey(), lineageId: set.lineage_id, producerJobIds: [fourth.job_id, b.job_id] };
          const route = { ...CROSS_VENDOR, vendor: "openai", subtaskId: "coherence", config: configOf() };
          expect(await internals().confirmationRouteRefusal(target, { ...route, ...BASE, vendor: "anthropic" })).toMatch(/vendor anthropic also produced/);
          expect(await internals().confirmationRouteRefusal(target, route)).toBeUndefined();

          const confirmed = await runner.run({ plan_id: "coherence-confirm", subtask_id: "coherence", prompt: reviewPrompt("approve", [], { closed: ["A"] }) });
          expect(confirmed.status).toBe("completed");
          expect(confirmed.lineage_id).toBe(set.lineage_id);
          const entry = await lineageOf(confirmed);
          expect(entry).toMatchObject({ status: "approved", earned_round_status: "used" });
          expect(entry.rounds[3]).toMatchObject({ round: 4, is_confirmation: true, status: "completed" });
          expect(entry.rounds[3].reviewers.map((reviewer) => reviewer.vendor)).toEqual(["openai"]);
        });

        it("M19: a successful change list beside a failed git diff is git_diff_failed on a whole_tree surface, through a compacted restart", async () => {
          savePlan("diff-failed", {}, [
            sharedAuthor("author", { scope: ["new.txt"], prompt: writeCode({ "new.txt": "real content\n" }) }),
            reviewItem("review", "author", { role: "code_review", inputs: [{ from: "author", part: "diff" }] } as Partial<StoredPlanItem>),
          ]);
          // The after tree names a blob missing from the object store: `git diff --name-only` of the two trees still lists new.txt,
          // while the patch itself cannot be produced (git_diff_failed).
          const width = git(repo, "rev-parse", "--show-object-format").trim() === "sha256" ? 64 : 40;
          const listing = git(repo, "ls-tree", "HEAD") + `100644 blob ${"1".repeat(width)}\tnew.txt\n`;
          const brokenTree = execFileSync("git", ["mktree", "--missing"], { cwd: repo, input: listing, encoding: "utf8" }).trim();
          const live = internals();
          const original = live.sharedCheckoutTree;
          live.sharedCheckoutTree = async (cwd) => await access(join(repo, "new.txt")).then(() => true, () => false)
            ? brokenTree : original.call(runner, cwd);
          let written: JobRecord;
          try {
            written = await runner.run({ plan_id: "diff-failed", subtask_id: "author" });
          } finally {
            live.sharedCheckoutTree = original;
          }
          expect(written.status).toBe("completed");
          const result = written.result as (typeof written.result & { diff_unavailable?: string; fingerprint_surface?: string });
          expect(result?.touched_paths).toEqual(["new.txt"]);
          expect(result?.diff_unavailable).toBe("git_diff_failed");
          expect(result?.fingerprint_surface).toBe("whole_tree");
          expect(await internals().fingerprintSurfaceOf(written.job_id)).toEqual({ scheme: "whole_tree", reason: "git_diff_failed" });

          await runner.shutdown();
          const compacted = await compactMeta(written.job_id);
          expect(compacted.result).toMatchObject({ diff_unavailable: "git_diff_failed", fingerprint_surface: "whole_tree" });
          runner = await makeRunner();
          const before = invocations.length;
          const review = await runner.run({ plan_id: "diff-failed", subtask_id: "review" });
          expect(review.status).toBe("completed");
          expect(invocations.slice(before).some((input) => input.prompt.includes("The diff of author is unavailable (git_diff_failed)"))).toBe(true);
        });

        it("M21: a compacted meta.json, a missing sidecar, no touched paths and scope src/** stay whole_tree after a restart", async () => {
          await mkdir(join(repo, "src"));
          savePlan("compacted-sidecar", {}, [sharedAuthor("author", { scope: ["src/**"], prompt: script(say("nothing to change")) })]);
          const author = await runner.run({ plan_id: "compacted-sidecar", subtask_id: "author" });
          expect(author.status).toBe("completed");
          expect(author.result?.touched_paths ?? []).toEqual([]);
          expect(await internals().fingerprintSurfaceOf(author.job_id)).toEqual({ scheme: "paths", paths: [] });

          await runner.shutdown();
          const compacted = await compactMeta(author.job_id);
          expect(compacted.result).toMatchObject({ fingerprint_surface: "paths" });
          await rm(join(plansDir(), ".fingerprint-surfaces", `${author.job_id}.json`));
          runner = await makeRunner();
          const node = (await runner.getPersistedPlan("compacted-sidecar"))!.nodes.author;
          expect(node.scope).toEqual(["src/**"]);
          expect(node.state.touched_paths ?? []).toEqual([]);
          expect(await internals().fingerprintSurfaceOf(author.job_id)).toMatchObject({ scheme: "whole_tree" });
          // Never `{ paths: [], scope: ["src/**"] }`: undefined is the whole tree.
          expect(await internals().fingerprintPathsOf(node, undefined, repo)).toBeUndefined();
        });

        it("M25: a generation-0 worktree with an explicit scope or a local dirty edit never attaches to the generation-1 cycle", async () => {
          /** The lineage a standalone review in `cwd` was bound to: its job's, or the one its refusal names. */
          const boundLineage = async (cwd: string, extra: Record<string, unknown> = {}): Promise<string | undefined> => {
            try {
              const job = await runner.run({ ...BASE, cwd, mode: "readonly", output: "verdict", prompt: reviewPrompt("request_changes", [blocker("A")]), ...extra });
              expect(job.status).toBe("completed");
              return job.lineage_id;
            } catch (error) {
              return ((error as StructuredError).details as { lineage_id?: string } | undefined)?.lineage_id;
            }
          };
          for (const [label, budget] of [["active", 3], ["exhausted", 1]] as const) {
            await restart(`max_review_rounds = ${budget}`);
            git(repo, "commit", "-q", "--allow-empty", "-m", `Base for ${label}`);
            const planId = `gen-${label}-surface`;
            runner.savePlan({ plan_id: planId, cwd: repo, items: [worktreeAuthor("author"), reviewItem("review", "author", { role: "code_review" })] });
            // Generation 0: an author that changed nothing (its worktree stays at the base commit), linked by its approving review.
            const old = await runner.run({ plan_id: planId, subtask_id: "author", prompt: script(say("nothing to change")) });
            expect(git(old.worktree!.path, "rev-parse", "HEAD").trim(), label).toBe(git(repo, "rev-parse", "HEAD").trim());
            const approved = await runner.run({ plan_id: planId, subtask_id: "review", prompt: reviewPrompt("approve") });
            expect(approved.status, label).toBe("completed");
            // Generation 1: a repair supersedes the approved cycle and its review reopens the lineage.
            const next = await runner.run({ plan_id: planId, subtask_id: "author", prompt: writeCode({ "feature.txt": "second\n" }) });
            expect(next.lineage_id, label).toBe(approved.lineage_id);
            const reopened = await runner.run({ plan_id: planId, subtask_id: "review", prompt: reviewPrompt("request_changes", [blocker("A")]) });
            expect(reopened.lineage_id, label).toBe(approved.lineage_id);
            const cycle = await lineageOf(next);
            expect(cycle, label).toMatchObject({ status: label, generation: 1 });
            expect(cycle.worktree_generations, label).toContainEqual({ path: old.worktree!.path, generation: 0 });

            // An explicit scope naming the cycle's touched path, then a local dirty edit (alone and with the scope), in the
            // generation-0 worktree, which shares the cycle's base commit.
            const bound = [await boundLineage(old.worktree!.path, { scope: ["feature.txt"] })];
            await writeFile(join(old.worktree!.path, "feature.txt"), "local edit of generation 0\n");
            bound.push(await boundLineage(old.worktree!.path));
            bound.push(await boundLineage(old.worktree!.path, { scope: ["feature.txt"] }));
            for (const [index, lineageId] of bound.entries()) expect(lineageId, `${label} review ${index + 1}`).not.toBe(cycle.lineage_id);
            const after = await lineageOf(next);
            expect(after, label).toMatchObject({ status: label, generation: cycle.generation });
            expect(after.rounds, label).toHaveLength(cycle.rounds.length);
          }
        });

        it("M27: the first marker write of a process syncs .lineage-pending AND its parent plans/ before apply (closure and plan release)", async () => {
          const author = await worktreeWork("parent-sync");
          await reviewWorktree(author, "approve");
          const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
          expect(staged.stage?.ok).toBe(true);
          const trace = async (run: () => Promise<unknown>): Promise<Array<{ directory: string; applied: boolean }>> => {
            const live = internals();
            const original = live.syncPendingDirectory;
            const synced: Array<{ directory: string; applied: boolean }> = [];
            live.syncPendingDirectory = async (directory) => {
              synced.push({ directory, applied: await access(join(repo, "feature.txt")).then(() => true, () => false) });
              return original.call(runner, directory);
            };
            try {
              await run();
            } finally {
              live.syncPendingDirectory = original;
            }
            return synced;
          };

          // A fresh process: its very first marker is the closure written before Git applies anything.
          await restart("");
          const closure = await trace(async () => {
            expect((await runner.integrate({ action: "apply", integration_id: staged.integration_id })).apply?.applied).toBe(true);
          });
          expect(closure.slice(0, 2)).toEqual([{ directory: pendingDir(), applied: false }, { directory: plansDir(), applied: false }]);

          // Another fresh process whose first marker is a pending plan-round release.
          await restart("");
          savePlan("parent-sync-release", {}, [sharedAuthor("author"), reviewItem("review", "author", { prompt: script("process.exit(3)") })]);
          await runner.run({ plan_id: "parent-sync-release", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
          const planLedger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
          const release = planLedger.releaseReviewRound.bind(planLedger);
          planLedger.releaseReviewRound = async () => { throw new Error("disk full"); };
          let releaseSynced: Array<{ directory: string; applied: boolean }>;
          try {
            releaseSynced = await trace(() => runner.run({ plan_id: "parent-sync-release", subtask_id: "review" }));
          } finally {
            planLedger.releaseReviewRound = release;
          }
          expect(releaseSynced.map((entry) => entry.directory).slice(0, 2)).toEqual([pendingDir(), plansDir()]);
          expect((await readdir(pendingDir())).filter((name) => name.startsWith("planrelease-"))).toHaveLength(1);
        });

        it("M33: a review behind 65 chained readonly intermediaries records the author and goes stale when it reruns", { timeout: 180_000 }, async () => {
          const chain = Array.from({ length: 65 }, (_, index) => readonlyItem(`r${index + 1}`, {
            depends_on: [index === 0 ? "author" : `r${index}`], prompt: script(say(`step ${index + 1}`)),
          }));
          savePlan("deep-chain", {}, [sharedAuthor("author"), ...chain, reviewItem("review", "r65", { role: "code_review" })]);
          const author = await runner.run({ plan_id: "deep-chain", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1" }) });
          for (const item of chain) {
            expect((await runner.run({ plan_id: "deep-chain", subtask_id: item.id })).status, item.id).toBe("completed");
          }
          const review = await runner.run({ plan_id: "deep-chain", subtask_id: "review" });
          expect(review.status).toBe("completed");
          expect(review.lineage_id).toBe(author.lineage_id);
          const recorded = (await runner.getPersistedPlan("deep-chain"))?.nodes.review.state.reviewed_upstream ?? {};
          expect(recorded.author?.job_id).toBe(author.job_id);
          expect((await runner.getPlanProgress("deep-chain"))?.stale_reviews ?? []).toEqual([]);

          await runner.run({ plan_id: "deep-chain", subtask_id: "author", prompt: writeCode({ "feature.txt": "v2" }) });
          const progress = await runner.getPlanProgress("deep-chain");
          expect(progress?.stale_reviews).toEqual(["review"]);
          expect(progress?.next_actions.some((action) => action.args.subtask_id === "review")).toBe(true);
        });

        it("M5: a continuation on an existing narrow-scope lineage keeps whole_tree when 513 dirty paths are unchanged", async () => {
          // Existing lineage with narrow scope `package.json` created by a shared write before 513 dirty paths appear.
          savePlan("seed-narrow", {}, [
            sharedAuthor("author", { scope: ["package.json"], prompt: writeCode({ "package.json": "{\"name\":\"narrow\"}\n" }) }),
          ]);
          const seeded = await runner.run({ plan_id: "seed-narrow", subtask_id: "author" });
          expect(seeded.lineage_id).toBeDefined();
          await mkdir(join(repo, "bulk-narrow"));
          await Promise.all(Array.from({ length: 513 }, (_, index) =>
            writeFile(join(repo, "bulk-narrow", `${String(index).padStart(3, "0")}.txt`), `${index}\n`)));
          const first = await runner.run({
            ...STANDALONE, cwd: repo, scope: ["package.json"], prompt: reviewPrompt("request_changes", [blocker("A")]),
          });
          expect(first.lineage_id).toBe(seeded.lineage_id);
          const taken = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
          if (!taken.ok) throw new Error("The test checkout could not be snapshotted.");
          expect((await lineageOf(first)).rounds[0].artifact_digest).toBe(taken.snapshot.tree);
          // Continuation must ALSO choose whole_tree (never falling back to an s1: digest of package.json).
          const noOp = await rejection(runner.run({
            ...STANDALONE, cwd: repo, scope: ["package.json"], continue_from_job_id: first.job_id, prompt: reviewPrompt("approve"),
          }));
          expect(noOp).toMatchObject({ code: "REVIEW_EXHAUSTED", details: { lineage_id: first.lineage_id, reason: "no_op_repair" } });
          expect((await lineageOf(first)).rounds).toHaveLength(1);
        });

        it("M14: coherence confirmation round 4 admits an independent reviewer when a.author changed and unchanged b.author already has 4 plan versions", async () => {
          const aBlocker = (id: string) => blocker(id, { file: "a.txt", evidence: `a.txt line 1 (${id})` });
          savePlan("coherence-set-verdict", {}, [
            sharedAuthor("a.author", { scope: ["a.txt"] }),
            sharedAuthor("b.author", { scope: ["b.txt"], prompt: writeCode({ "b.txt": "B\n" }) }),
            readonlyItem("coherence", { role: "code_review", depends_on: ["a.author", "b.author"], output: "verdict", ...CROSS_VENDOR }),
          ]);
          const b = await runner.run({ plan_id: "coherence-set-verdict", subtask_id: "b.author" });
          const verdicts = [
            verdictOf("request_changes", [aBlocker("A"), aBlocker("B"), aBlocker("C")]),
            verdictOf("request_changes", [aBlocker("A"), aBlocker("B")], { closed: ["C"] }),
            verdictOf("request_changes", [aBlocker("A")], { closed: ["B"] }),
          ];
          let third: JobRecord | undefined;
          for (const [index, verdict] of verdicts.entries()) {
            await runner.run({ plan_id: "coherence-set-verdict", subtask_id: "a.author", prompt: writeCode({ "a.txt": `v${index + 1}\n` }) });
            third = await runner.run({ plan_id: "coherence-set-verdict", subtask_id: "coherence", prompt: script(say(verdict)) });
            expect(third.result?.contract).toBe("valid");
          }
          // Even when b.author itself already accumulated 4 plan review_rounds entries, coherence is evaluated on the combined SET version.
          const planLedger = (runner as unknown as { planLedger: PlanLedger }).planLedger;
          await planLedger.updatePlan("coherence-set-verdict", (plan) => {
            plan.review_rounds ??= Object.create(null);
            plan.review_rounds!["b.author"] = { versions: ["b1||", "b2||", "b3||", `${b.job_id}||`] };
          });
          await runner.run({ plan_id: "coherence-set-verdict", subtask_id: "a.author", prompt: writeCode({ "a.txt": "v4\n" }) });
          const confirmed = await runner.run({
            plan_id: "coherence-set-verdict", subtask_id: "coherence", prompt: reviewPrompt("approve", [], { closed: ["A"] }),
          });
          expect(confirmed.status).toBe("completed");
          expect(await lineageOf(confirmed)).toMatchObject({ status: "approved", earned_round_status: "used" });
        });

        it("M25: a continue_from_job_id review inside a generation-0 worktree never rejoins the reopened generation-1 cycle", async () => {
          await restart("max_review_rounds = 3");
          git(repo, "commit", "-q", "--allow-empty", "-m", "Base for M25 continuation");
          savePlan("gen-cont", {}, [worktreeAuthor("author"), reviewItem("review", "author", { role: "code_review" })]);
          const old = await runner.run({ plan_id: "gen-cont", subtask_id: "author", prompt: writeCode({ "feature.txt": "gen0\n" }) });
          // Standalone review inside the gen-0 worktree approves generation 0.
          const oldReview = await runner.run({
            ...STANDALONE, cwd: old.worktree!.path, prompt: reviewPrompt("approve"),
          });
          expect(oldReview.lineage_id).toBe(old.lineage_id);
          // Reopen generation 1 on a repair worktree.
          const next = await runner.run({ plan_id: "gen-cont", subtask_id: "author", prompt: writeCode({ "feature.txt": "gen1\n" }) });
          const gen1Review = await runner.run({ plan_id: "gen-cont", subtask_id: "review", prompt: reviewPrompt("request_changes", [blocker("A")]) });
          expect(gen1Review.lineage_id).toBe(oldReview.lineage_id);
          const before = await lineageOf(next);
          expect(before).toMatchObject({ status: "active", generation: 1 });
          expect(before.rounds).toHaveLength(1);
          // Continuing the gen-0 review from inside the gen-0 worktree must NOT spend round 2 of generation 1.
          await writeFile(join(old.worktree!.path, "feature.txt"), "local gen0 tweak\n");
          const continued = await runner.run({
            ...STANDALONE, cwd: old.worktree!.path, continue_from_job_id: oldReview.job_id,
            prompt: reviewPrompt("request_changes", [blocker("A")]),
          });
          expect(continued.status).toBe("completed");
          expect(continued.lineage_id).not.toBe(before.lineage_id);
          const after = await lineageOf(next);
          expect(after).toMatchObject({ status: "active", generation: 1 });
          expect(after.rounds).toHaveLength(1);
        });
      });
    });
  });

  describe("Wave C runtime findings (Codex F1-F17, GLM F2-F4)", () => {
    const writeCode = (files: Record<string, string>) =>
      script(Object.entries(files).map(([file, content]) => writeFileCode(file, content)).join("") + say("done"));
    const runnerLedger = () => (runner as unknown as { lineageLedger: LineageLedger }).lineageLedger;
    const runnerStore = () => (runner as unknown as { store: JobStore }).store;
    const decisionOf = (job: JobRecord) => (job.result?.structured as { decision?: string } | undefined)?.decision;
    const mustFixIds = (job: JobRecord) =>
      ((job.result?.structured as { must_fix?: Array<{ finding_id: string }> }).must_fix ?? []).map((item) => item.finding_id);
    const advisoryIds = (job: JobRecord) =>
      ((job.result?.structured as { advisories?: Array<{ finding_id: string }> }).advisories ?? []).map((item) => item.finding_id);

    /** Waits (event-driven, bounded) until `jobId` reaches a terminal status. */
    async function terminal(jobId: string, timeoutMs = 20_000): Promise<JobRecord> {
      const deadline = performance.now() + timeoutMs;
      let current = runner.getJob(jobId)!;
      while (!["completed", "failed", "timed_out", "cancelled"].includes(current.status)) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`Job ${jobId} stayed ${current.status}`);
        [current] = await runner.waitForStatus({ jobIds: [jobId], sinceVersion: current.version, waitMs: remaining });
      }
      return current;
    }

    afterEach(() => {
      clearRegisteredSecretValues();
    });

    it("F1: deltaDiffPathspecs scopes a lineage's diff to its surface within the reviewer's cwd", () => {
      const scoped = (pathspecs: string[]) => ({ kind: "scoped", pathspecs });
      expect(deltaDiffPathspecs(["pkg-a/a.ts"], "")).toEqual(scoped(["pkg-a/a.ts"]));
      expect(deltaDiffPathspecs(["./pkg-a//a.ts", "pkg-a/a.ts"], "")).toEqual(scoped(["pkg-a/a.ts"]));
      // A whole-tree surface: the whole repository only at the root, the reviewer's subdirectory otherwise.
      expect(deltaDiffPathspecs(undefined, "")).toEqual({ kind: "all" });
      expect(deltaDiffPathspecs(["**"], "")).toEqual({ kind: "all" });
      expect(deltaDiffPathspecs(["**"], "pkg-a")).toEqual(scoped(["pkg-a"]));
      // Inside a subdirectory: entries outside it drop, an ancestor narrows to it, a **/x glob is anchored below it.
      expect(deltaDiffPathspecs(["pkg-a/a.ts", "pkg-b/secret.ts"], "pkg-a")).toEqual(scoped(["pkg-a/a.ts"]));
      expect(deltaDiffPathspecs(["pkg-a"], "pkg-a/sub")).toEqual(scoped(["pkg-a/sub"]));
      expect(deltaDiffPathspecs(["**/x.ts"], "pkg-a")).toEqual(scoped(["pkg-a/**/x.ts"]));
      // R3-F2: past 256 entries fails closed (pathspec_limit_exceeded), NEVER widening to parent directories or the whole repo.
      const many = Array.from({ length: 300 }, (_, index) => `pkg-a/dir${index % 3}/file${index}.ts`);
      expect(deltaDiffPathspecs(many, "")).toEqual({ kind: "unavailable", reason: "pathspec_limit_exceeded" });
      expect(deltaDiffPathspecs(many, "pkg-a")).toEqual({ kind: "unavailable", reason: "pathspec_limit_exceeded" });
    });

    it("R2-F1: a surface disjoint from the cwd is an empty scope and one past 256 entries fails closed, never widened", () => {
      // Disjoint: nothing of the lineage lies inside the reviewer's cwd, so nothing is diffed (formerly the whole cwd).
      expect(deltaDiffPathspecs(["pkg-b/secret.ts"], "pkg-a")).toEqual({ kind: "empty" });
      expect(deltaDiffPathspecs(["pkg-b", "docs/x.md"], "pkg-a/sub")).toEqual({ kind: "empty" });
      // 300 top-level directories collapse to no prefix level within 256: fail closed at the root (formerly the whole repository).
      const spread = Array.from({ length: 300 }, (_, index) => `dir${index}/file.ts`);
      expect(deltaDiffPathspecs(spread, "")).toEqual({ kind: "unavailable", reason: "pathspec_limit_exceeded" });
      // In a subdirectory: 300 child directories of the cwd fail closed too (formerly the cwd itself).
      const below = Array.from({ length: 300 }, (_, index) => `pkg-a/dir${index}/file.ts`);
      expect(deltaDiffPathspecs(below, "pkg-a")).toEqual({ kind: "unavailable", reason: "pathspec_limit_exceeded" });
      // Negative controls: exactly 256 entries stay exact, and an overlapping surface still scopes to its part of the cwd.
      expect(deltaDiffPathspecs(spread.slice(0, 256), "")).toEqual({ kind: "scoped", pathspecs: [...spread.slice(0, 256)].sort() });
      expect(deltaDiffPathspecs(["pkg-b/secret.ts", "pkg-a/a.ts"], "pkg-a")).toEqual({ kind: "scoped", pathspecs: ["pkg-a/a.ts"] });
    });

    it("F1: the R2 inter-round diff of a lineage scoped to pkg-a never shows an edit of pkg-b between the rounds", async () => {
      await mkdir(join(repo, "pkg-a"));
      await mkdir(join(repo, "pkg-b"));
      await writeFile(join(repo, "pkg-a", "a.ts"), "export const a = 1;\n");
      await writeFile(join(repo, "pkg-b", "secret.ts"), "export const b = 1;\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "Two packages");
      savePlan("f1-scope", {}, [sharedAuthor("author", { scope: ["pkg-a/a.ts"] }), reviewItem("review", "author", { role: "code_review" })]);
      const blockerA = blocker("A", { file: "pkg-a/a.ts", evidence: "pkg-a/a.ts line 1 (A)" });
      await runner.run({ plan_id: "f1-scope", subtask_id: "author", prompt: writeCode({ "pkg-a/a.ts": "export const a = 2;\n" }) });
      const first = await runner.run({ plan_id: "f1-scope", subtask_id: "review", prompt: reviewPrompt("request_changes", [blockerA]) });
      expect(first.status).toBe("completed");
      await runner.run({ plan_id: "f1-scope", subtask_id: "author", prompt: writeCode({ "pkg-a/a.ts": "export const a = 3;\n" }) });
      // Someone else's edit in another package lands between the two review rounds.
      await writeFile(join(repo, "pkg-b", "secret.ts"), "export const b = 'pkg-b edit';\n");
      const second = await runner.run({ plan_id: "f1-scope", subtask_id: "review", prompt: reviewPrompt("approve", [], { closed: ["A"] }) });
      expect(second.status).toBe("completed");
      const prompt = invocations.at(-1)!.prompt;
      expect(prompt).toContain("<delta_review_packet");
      expect(prompt).toContain("-export const a = 2;\n+export const a = 3;");
      expect(prompt).not.toContain("pkg-b/secret.ts");
      expect(prompt).not.toContain("pkg-b edit");
      // Negative control: the two review trees really differ in both packages.
      const entry = await lineageOf(second);
      const [before, after] = [entry.rounds[0].review_tree!, entry.rounds[1].review_tree!];
      expect(git(repo, "diff", "--name-only", before, after).trim().split("\n").sort()).toEqual(["pkg-a/a.ts", "pkg-b/secret.ts"]);
    });

    it("F3: a secret the adapter discovers is redacted from the final prompt (rebuilt once, never patched)", async () => {
      const secret = `f3secret${randomBytes(16).toString("hex")}`;
      savePlan("f3", {}, [
        readonlyItem("author", { prompt: script(say(`The upstream token is ${secret} here.`)) }),
        readonlyItem("reader", { depends_on: ["author"], inputs: [{ from: "author", part: "summary" }], prompt: `F3-READER ${script(say("read"))}` }),
      ]);
      expect((await runner.run({ plan_id: "f3", subtask_id: "author" })).status).toBe("completed");
      const adapter = (runner as unknown as { options: { adapterRegistry: { get: () => CliAdapter } } }).options.adapterRegistry.get();
      const build = adapter.buildInvocation.bind(adapter);
      const seen: string[] = [];
      adapter.buildInvocation = async (input) => {
        const built = await build(input);
        if (!input.prompt.includes("F3-READER")) return built;
        seen.push(input.prompt);
        return { ...built, secrets: [secret] };
      };
      let reader: JobRecord;
      try {
        reader = await runner.run({ plan_id: "f3", subtask_id: "reader" });
      } finally {
        adapter.buildInvocation = build;
      }
      expect(reader.status).toBe("completed");
      expect(seen).toHaveLength(2);
      // Negative control: the first build still carried the secret through the upstream artifact.
      expect(seen[0]).toContain(secret);
      expect(seen[1]).not.toContain(secret);
      expect(seen[1]).toContain("The upstream token is [REDACTED] here.");
      expect(invocations.at(-1)!.prompt).toBe(seen[1]);
    });

    it("F4: a shared write diff redacts a secret straddling the 512 KiB cap and a multi-line secret before clipping", async () => {
      const cap = 512 * 1024;
      const straddle = `straddle${randomBytes(20).toString("hex")}`;
      const tag = randomBytes(4).toString("hex");
      const multi = [`multi-one-${tag}-alpha`, `multi-two-${tag}-bravo`, `multi-three-${tag}-charlie`];
      registerSecretValues([straddle, multi.join("\n")]);
      await writeFile(join(repo, "big.txt"), "base\n");
      git(repo, "add", "big.txt");
      git(repo, "commit", "-qm", "Base big");
      const filler = (count: number, from: number) => Array.from({ length: count }, (_, index) => `filler-${String(from + index).padStart(8, "0")}-`.padEnd(99, "x") + "\n").join("");
      const leadLines = Math.floor((cap - 3_000) / 101);
      const contentWith = (pad: number) => ["head\n", ...multi.map((line) => `${line}\n`)].join("") + filler(leadLines, 0) +
        `${"p".repeat(pad)}${straddle}\n` + filler(400, leadLines);
      const diffOf = async (content: string) => {
        await writeFile(join(repo, "big.txt"), content);
        return git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=2", "HEAD", "--", "big.txt");
      };
      // The secret starts 20 bytes before the cap in the raw diff (all ASCII: string offsets are byte offsets).
      const target = cap - 20;
      let pad = 1_000;
      pad += target - (await diffOf(contentWith(pad))).indexOf(straddle);
      expect(pad).toBeGreaterThanOrEqual(0);
      const content = contentWith(pad);
      const raw = await diffOf(content);
      expect(raw.indexOf(straddle)).toBe(target);
      git(repo, "checkout", "--", "big.txt");
      const source = join(root, "big-source.txt");
      await writeFile(source, content);

      savePlan("f4-diff", {}, [sharedAuthor("writer", { scope: ["big.txt"], prompt: script(`require("node:fs").copyFileSync(${JSON.stringify(source)}, "big.txt");${say("done")}`) })]);
      const writer = await runner.run({ plan_id: "f4-diff", subtask_id: "writer" });
      expect(writer.status).toBe("completed");
      const patch = await readFile(join(runnerStore().getJobDir(writer.job_id), "diff.patch"), "utf8");
      expect(patch).toContain("[REDACTED]");
      expect(patch).toContain(`+${"p".repeat(Math.min(pad, 8))}`);
      expect(patch).not.toContain(straddle.slice(0, 20));
      for (const line of multi) expect(patch).not.toContain(line);
      expect(Buffer.byteLength(patch)).toBeLessThan(cap + 256);
      const excerpt = writer.result?.diff_excerpt ?? "";
      // The three diff lines of the multi-line secret collapse into one marker on the first line's prefix.
      expect(excerpt).toContain("+head\n+[REDACTED]\n+filler-00000000-");
      for (const line of multi) expect(excerpt).not.toContain(line);
      // Negative controls: clipping first leaks the straddling prefix, and line-wise redaction misses the multi-line secret.
      const clippedFirst = redactSecrets(raw.slice(0, cap));
      expect(clippedFirst).toContain(straddle.slice(0, 20));
      expect(clippedFirst).not.toContain(straddle);
      expect(redactSecrets(raw)).toContain(multi[1]);
    });

    it("F5: a standalone worktree candidate whose review requested changes is refused DEPENDENCY_PENDING, then integrates once approved", async () => {
      const write = (content: string) => runner.run({ ...BASE, cwd: repo, mode: "write", isolation: "worktree", prompt: writeCode({ "feature.txt": content }) });
      const reviewIn = (job: JobRecord, decision: string, mustFix: Finding[] = [], extra: Record<string, unknown> = {}) =>
        runner.run({ ...BASE, cwd: job.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt(decision, mustFix, extra) });
      const first = await write("v1\n");
      expect(first.plan_id).toBeUndefined();
      expect(first.lineage_id).toBeDefined();
      const declined = await reviewIn(first, "request_changes", [blocker("A")]);
      expect(declined.lineage_id).toBe(first.lineage_id);
      for (const action of ["check", "stage"] as const) {
        const refused = await rejection(runner.integrate({ action, job_ids: [first.job_id] }));
        expect(refused, action).toMatchObject({ code: "DEPENDENCY_PENDING", retryable: true });
        expect(refused.message).toMatch(/request_changes/);
      }
      const repaired = await write("v2\n");
      expect(repaired.lineage_id).toBe(first.lineage_id);
      const approved = await reviewIn(repaired, "approve", [], { closed: ["A"] });
      expect(decisionOf(approved)).toBe("approve");
      expect((await lineageOf(approved)).status).toBe("approved");
      expect((await runner.integrate({ action: "check", job_ids: [repaired.job_id] })).check).toBeDefined();
      const staged = await runner.integrate({ action: "stage", job_ids: [repaired.job_id] });
      expect(staged.stage?.ok).toBe(true);
      expect((await runner.integrate({ action: "apply", integration_id: staged.integration_id })).apply?.applied).toBe(true);
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("v2\n");
    });

    it("F6: a readonly review on an explicit base_ref binds to that ref's tree, never the dirty shared checkout; a bad ref fails closed", async () => {
      const head = git(repo, "rev-parse", "HEAD").trim();
      const headTree = git(repo, "rev-parse", "HEAD^{tree}").trim();
      await writeFile(join(repo, "feature.txt"), "dirty main\n");
      const shared = await snapshotTree(repo, { createRef: false, locksDir: join(root, "locks") });
      if (!shared.ok) throw new Error("The test checkout could not be snapshotted.");
      expect(shared.snapshot.tree).not.toBe(headTree);
      const review = { ...BASE, cwd: repo, mode: "readonly" as const, isolation: "worktree" as const, output: "verdict" as const };
      const approved = await runner.run({ ...review, base_ref: head, context_id: "ctx-wave-c-f6", prompt: reviewPrompt("approve") });
      expect(approved.status).toBe("completed");
      const entry = await lineageOf(approved);
      expect(entry.status).toBe("approved");
      expect(entry.rounds[0].artifact_digest).toBe(headTree);
      expect(entry.rounds[0].artifact_digest).not.toBe(shared.snapshot.tree);
      const before = invocations.length;
      for (const [index, baseRef] of ["no-such-ref-wave-c", "--output=/tmp/wave-c-f6"].entries()) {
        const refused = await rejection(runner.run({ ...review, base_ref: baseRef, context_id: `ctx-wave-c-f6-${index}`, prompt: reviewPrompt("approve") }));
        expect(refused, baseRef).toMatchObject({ code: "INVALID_INPUT" });
      }
      expect(invocations.length).toBe(before);
    });

    it("F7: reconcile replays a crashed apply's bookkeeping from the applied marker (stage, job, plan, lineage), then apply is idempotent", async () => {
      runner.savePlan({ plan_id: "f7", cwd: repo, items: [worktreeAuthor("author", { prompt: writeCode({ "feature.txt": "feature\n" }) })] });
      const author = await runner.run({ plan_id: "f7", subtask_id: "author" });
      await runner.run({ ...BASE, cwd: author.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt("approve") });
      const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
      expect(staged.stage?.ok).toBe(true);
      const stageId = staged.integration_id!;
      const marker = join(root, "runs", "plans", ".lineage-pending", `closure-${stageId}.json`);
      const descriptor = join(root, "runs", "plans", ".stages", `${stageId}.json`);
      type SaveStaged = (id: string, entry: { status: string }) => Promise<void>;
      const internals = runner as unknown as { saveStaged: SaveStaged };
      const original = internals.saveStaged;
      internals.saveStaged = async function (this: unknown, id, entry) {
        if (entry.status === "applied") throw Object.assign(new Error("simulated crash after the apply landed"), { code: "EIO" });
        return original.call(this, id, entry);
      };
      try {
        await expect(runner.integrate({ action: "apply", integration_id: stageId })).rejects.toMatchObject({ message: expect.stringMatching(/simulated crash/) });
      } finally {
        internals.saveStaged = original;
      }
      // Git landed the change; only the applied marker (with its settlement) knows it.
      expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
      expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({
        applied: true, settlement: { job_ids: [author.job_id], cleaned_job_ids: [], plan_id: "f7" },
      });
      expect(JSON.parse(await readFile(descriptor, "utf8"))).toMatchObject({ status: "staged" });
      expect((await lineageOf(author)).status).toBe("approved");

      await restart("");
      await runner.reconcileOrphanedJobs(true);
      expect(JSON.parse(await readFile(descriptor, "utf8"))).toMatchObject({ status: "applied", cleaned_job_ids: [] });
      expect((await new JobStore(join(root, "runs")).readStoredJobMeta(author.job_id))?.worktree).toMatchObject({ integrated: true });
      const plan = (await runner.getPersistedPlan("f7"))!;
      expect(plan.nodes.author.state.integrated).toBe(true);
      expect(plan.integrations?.find((entry) => entry.integration_id === stageId)).toMatchObject({ status: "applied" });
      expect(await lineageOf(author)).toMatchObject({ status: "closed", closed_reason: "applied" });
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
      const replay = await runner.integrate({ action: "apply", integration_id: stageId });
      expect(replay).toMatchObject({ already_integrated: true });
      expect(replay.apply).toBeUndefined();
    });

    it("F8: apply closes its lineage under its own claim token; a superseding write closes without any token", async () => {
      runner.savePlan({ plan_id: "f8", cwd: repo, items: [worktreeAuthor("author")] });
      const first = await runner.run({ plan_id: "f8", subtask_id: "author", prompt: writeCode({ "feature.txt": "v1\n" }) });
      await runner.run({ ...BASE, cwd: first.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt("approve") });
      expect((await lineageOf(first)).status).toBe("approved");
      const ledger = runnerLedger();
      const close = ledger.markLineageClosed.bind(ledger);
      const acquire = ledger.acquireIntegrationClaim.bind(ledger);
      const closes: Array<{ reason: string; ownerToken?: string }> = [];
      const claimTokens: string[] = [];
      ledger.markLineageClosed = async (repoKey, lineageId, reason, options) => {
        closes.push({ reason, ...(options?.ownerToken !== undefined ? { ownerToken: options.ownerToken } : {}) });
        return close(repoKey, lineageId, reason, options);
      };
      ledger.acquireIntegrationClaim = async (repoKey, lineageIds, options) => {
        claimTokens.push(options.owner.token);
        return acquire(repoKey, lineageIds, options);
      };
      try {
        const second = await runner.run({ plan_id: "f8", subtask_id: "author", prompt: writeCode({ "feature.txt": "v2\n" }) });
        expect(closes).toEqual([{ reason: "superseded" }]);
        await runner.run({ ...BASE, cwd: second.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt("approve") });
        const staged = await runner.integrate({ action: "stage", job_ids: [second.job_id] });
        expect(staged.stage?.ok).toBe(true);
        claimTokens.length = 0;
        expect((await runner.integrate({ action: "apply", integration_id: staged.integration_id })).apply?.applied).toBe(true);
        expect(claimTokens.length).toBeGreaterThan(0);
        expect(closes.at(-1)).toEqual({ reason: "applied", ownerToken: claimTokens.at(-1) });
        expect(await lineageOf(second)).toMatchObject({ status: "closed", closed_reason: "applied" });
      } finally {
        ledger.markLineageClosed = close;
        ledger.acquireIntegrationClaim = acquire;
      }
    });

    it("F10: a finalize EIO after an approve takes the recorded outcome back, so the retry is admitted (not final_verdict)", async () => {
      await writeFile(join(repo, "feature.txt"), "draft\n");
      const review = { ...BASE, cwd: repo, mode: "readonly" as const, output: "verdict" as const, context_id: "ctx-wave-c-f10" };
      const store = runnerStore();
      const saveStructured = store.saveStructured.bind(store);
      store.saveStructured = async () => { throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }); };
      let failed: JobRecord;
      try {
        failed = await runner.run({ ...review, prompt: reviewPrompt("approve") });
      } finally {
        store.saveStructured = saveStructured;
      }
      expect(failed.status).toBe("failed");
      expect(failed.error?.message).toMatch(/EIO/);
      const rolledBack = await lineageOf(failed);
      expect(rolledBack.status).toBe("active");
      expect(rolledBack.rounds.flatMap((entry) => entry.reviewers.map((reviewer) => reviewer.job_id))).not.toContain(failed.job_id);
      expect(rolledBack.active_reservations).toEqual([]);

      const retried = await runner.run({ ...review, continue_from_job_id: failed.job_id, prompt: reviewPrompt("approve") });
      expect(retried.status).toBe("completed");
      expect(decisionOf(retried)).toBe("approve");
      const entry = await lineageOf(retried);
      expect(entry.status).toBe("approved");
      expect(entry.rounds).toHaveLength(1);
      expect(entry.rounds[0].reviewers.map((reviewer) => reviewer.job_id)).toEqual([retried.job_id]);
      // Negative control: an outcome that WAS finalized stays final, so the same repeat is refused.
      const refused = await rejection(runner.run({ ...review, continue_from_job_id: retried.job_id, prompt: reviewPrompt("approve") }));
      expect(refused).toMatchObject({ code: "INVALID_INPUT", details: { refused: "final_verdict" } });
    });

    it("F12: an earned round-4 approval satisfies orch_integrate for a spec_review + code_review plan, only for that attempt", async () => {
      savePlan("f12", {}, [
        worktreeAuthor("author"), reviewItem("spec", "author"), reviewItem("code", "author", { role: "code_review", ...CROSS_VENDOR }),
      ]);
      const rounds = [
        [[blocker("A"), blocker("B"), blocker("C")], {}],
        [[blocker("A"), blocker("B")], { closed: ["C"] }],
        [[blocker("A")], { closed: ["B"] }],
      ] as const;
      const authors: JobRecord[] = [];
      let last: JobRecord | undefined;
      for (const [index, [mustFix, extra]] of rounds.entries()) {
        authors.push(await runner.run({ plan_id: "f12", subtask_id: "author", prompt: writeCode({ "feature.txt": `v${index + 1}\n` }) }));
        for (const reviewer of ["spec", "code"]) {
          last = await runner.run({ plan_id: "f12", subtask_id: reviewer, prompt: reviewPrompt("request_changes", [...mustFix], { ...extra }) });
          expect(last.result?.contract, `${reviewer} round ${index + 1}`).toBe("valid");
        }
      }
      expect(await lineageOf(last!)).toMatchObject({ status: "active", earned_round_status: "eligible" });
      const fourth = await runner.run({ plan_id: "f12", subtask_id: "author", prompt: writeCode({ "feature.txt": "v4\n" }) });
      expect(await rejection(runner.integrate({ action: "check", job_ids: [fourth.job_id] }))).toMatchObject({ code: "DEPENDENCY_PENDING" });
      const confirmed = await runner.run({ plan_id: "f12", subtask_id: "code", prompt: reviewPrompt("approve", [], { closed: ["A"] }) });
      const entry = await lineageOf(confirmed);
      expect(entry).toMatchObject({ status: "approved", earned_round_status: "used" });
      expect(entry.rounds[3]).toMatchObject({ round: 4, is_confirmation: true, all_approved: true });
      // The spec_review peer's round-3 request_changes no longer gates the confirmed attempt.
      expect((await runner.getPersistedPlan("f12"))?.nodes.spec.state.verdict_decision).toBe("request_changes");
      expect((await runner.integrate({ action: "check", job_ids: [fourth.job_id] })).check).toBeDefined();
      // Negative control: an older attempt is not what round 4 confirmed.
      expect(await rejection(runner.integrate({ action: "check", job_ids: [authors[2].job_id] }))).toMatchObject({ code: "DEPENDENCY_PENDING" });
    });

    it("F13/GLM F2+F3: a canonical blocker held by two lineages closes in both; a shared ordinal closes neither and is hidden from both packets", async () => {
      savePlan("f13", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review", { role: "code_review", depends_on: ["a", "b"], output: "verdict" }),
      ]);
      const write = (subtask: string, file: string, content: string) =>
        runner.run({ plan_id: "f13", subtask_id: subtask, prompt: writeCode({ [file]: content }) });
      const review = (verdict: string) => runner.run({ plan_id: "f13", subtask_id: "review", prompt: script(say(verdict)) });
      const findingA: Finding = { ...blocker("FA", { file: "a.txt", evidence: "a.txt line 1 (FA)" }), id: "F1" };
      const findingB: Finding = { ...blocker("FB", { file: "b.txt", evidence: "b.txt line 1 (FB)" }), id: "F1" };
      const shared = blocker("SHARED-X", { file: "shared.txt", evidence: "shared.txt line 1 (SHARED-X)" });
      const a = await write("a", "a.txt", "A1\n");
      const b = await write("b", "b.txt", "B1\n");
      await review(verdictOf("request_changes", [findingA, findingB, shared]));
      expect((await lineageOf(a)).rounds[0].open_blockers.map((item) => item.finding_id).sort()).toEqual(["FA", "SHARED-X"]);
      expect((await lineageOf(b)).rounds[0].open_blockers.map((item) => item.finding_id).sort()).toEqual(["FB", "SHARED-X"]);

      await write("a", "a.txt", "A2\n");
      await write("b", "b.txt", "B2\n");
      await review(verdictOf("approve", [], { closed: ["SHARED-X", "F1"] }));
      const prompt = invocations.at(-1)!.prompt;
      for (const [job, own] of [[a, "FA"], [b, "FB"]] as const) {
        expect((await lineageOf(job)).rounds[1], own).toMatchObject({ closed_from_prior: ["SHARED-X"], unattested_prior_ids: [own], all_approved: false });
        expect(prompt).toContain(`- [${own}] (medium)`);
        expect(prompt).not.toContain(`${own} / F1`);
      }

      // Negative control: one lineage alone still offers its unambiguous ordinal alias.
      savePlan("f13-solo", {}, [
        sharedAuthor("c", { scope: ["c.txt"] }), readonlyItem("review", { role: "code_review", depends_on: ["c"], output: "verdict" }),
      ]);
      const findingC: Finding = { ...blocker("FC", { file: "c.txt", evidence: "c.txt line 1 (FC)" }), id: "F1" };
      await runner.run({ plan_id: "f13-solo", subtask_id: "c", prompt: writeCode({ "c.txt": "C1\n" }) });
      await runner.run({ plan_id: "f13-solo", subtask_id: "review", prompt: reviewPrompt("request_changes", [findingC]) });
      await runner.run({ plan_id: "f13-solo", subtask_id: "c", prompt: writeCode({ "c.txt": "C2\n" }) });
      await runner.run({ plan_id: "f13-solo", subtask_id: "review", prompt: reviewPrompt("approve", [], { closed: ["F1"] }) });
      expect(invocations.at(-1)!.prompt).toContain("- [FC / F1] (medium)");
    });

    it("F14: a review holding R1 and R2 lineages normalizes at round 1, so a medium preexisting blocker stays in must_fix", async () => {
      savePlan("f14-1", {}, [sharedAuthor("a", { scope: ["a.txt"] }), readonlyItem("review_a", { role: "code_review", depends_on: ["a"], output: "verdict" })]);
      savePlan("f14-2", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review_ab", { role: "code_review", depends_on: ["a", "b"], output: "verdict" }),
      ]);
      const write = (planId: string, subtask: string, file: string, content: string) =>
        runner.run({ plan_id: planId, subtask_id: subtask, prompt: writeCode({ [file]: content }) });
      const blockerA = blocker("A", { file: "a.txt", evidence: "a.txt line 1 (A)" });
      const preexisting = (id: string, file: string) => ({ ...blocker(id, { file, evidence: `${file} line 1 (${id})` }), provenance: "preexisting" }) as Finding;
      const a = await write("f14-1", "a", "a.txt", "A1\n");
      await runner.run({ plan_id: "f14-1", subtask_id: "review_a", prompt: reviewPrompt("request_changes", [blockerA]) });
      await write("f14-2", "a", "a.txt", "A2\n");
      const b = await write("f14-2", "b", "b.txt", "B1\n");
      const mixed = await runner.run({ plan_id: "f14-2", subtask_id: "review_ab", prompt: reviewPrompt("request_changes", [blockerA, preexisting("P", "b.txt")]) });
      expect([(await lineageOf(a)).rounds.at(-1)!.round, (await lineageOf(b)).rounds.at(-1)!.round]).toEqual([2, 1]);
      expect(mustFixIds(mixed).sort()).toEqual(["A", "P"]);
      expect(advisoryIds(mixed)).not.toContain("P");
      expect((await lineageOf(b)).rounds[0].open_blockers.map((item) => item.finding_id)).toContain("P");

      // Negative control: a pure R3 review (its only lineage past round 1) demotes the same kind of blocker to an advisory.
      await write("f14-1", "a", "a.txt", "A3\n");
      const pure = await runner.run({ plan_id: "f14-1", subtask_id: "review_a", prompt: reviewPrompt("request_changes", [blockerA, preexisting("Q", "a.txt")]) });
      expect(mustFixIds(pure)).toEqual(["A"]);
      expect(advisoryIds(pure)).toContain("Q");
    });

    it("F16: cancelling a review while its delta packets are prepared stops before the next lineage and never runs the CLI", async () => {
      savePlan("f16", {}, [
        sharedAuthor("a", { scope: ["a.txt"] }), sharedAuthor("b", { scope: ["b.txt"] }),
        readonlyItem("review", { role: "code_review", depends_on: ["a", "b"], output: "verdict" }),
      ]);
      const write = (subtask: string, file: string, content: string) =>
        runner.run({ plan_id: "f16", subtask_id: subtask, prompt: writeCode({ [file]: content }) });
      await write("a", "a.txt", "A1\n");
      await write("b", "b.txt", "B1\n");
      await runner.run({ plan_id: "f16", subtask_id: "review", prompt: reviewPrompt("request_changes", [
        blocker("FA", { file: "a.txt", evidence: "a.txt line 1 (FA)" }), blocker("FB", { file: "b.txt", evidence: "b.txt line 1 (FB)" }),
      ]) });
      await write("a", "a.txt", "A2\n");
      await write("b", "b.txt", "B2\n");
      const ledger = runnerLedger();
      const getLineage = ledger.getLineage.bind(ledger);
      let packetReads = 0;
      let entered!: () => void;
      const enteredPacket = new Promise<void>((resolve) => { entered = resolve; });
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      ledger.getLineage = async (...args) => {
        if (new Error().stack?.includes("deltaReviewPacketOf")) {
          packetReads += 1;
          entered();
          await released;
        }
        return getLineage(...args);
      };
      const before = invocations.length;
      let cancelled: JobRecord;
      try {
        const queued = await runner.run({ plan_id: "f16", subtask_id: "review", async: true, prompt: reviewPrompt("approve", [], { closed: ["FA", "FB"] }) });
        await enteredPacket;
        const cancelling = runner.cancelJob(queued.job_id);
        release();
        await cancelling;
        cancelled = await terminal(queued.job_id);
      } finally {
        release();
        ledger.getLineage = getLineage;
      }
      expect(cancelled.status).toBe("cancelled");
      expect(packetReads).toBe(1);
      expect(invocations.length).toBe(before);
    });

    it("F17: pruning removes orphaned fingerprint-surface sidecars and keeps those of stored jobs", async () => {
      savePlan("f17", {}, [sharedAuthor("writer", { scope: ["tracked.txt"], prompt: writeCode({ "tracked.txt": "two\n" }) })]);
      const writer = await runner.run({ plan_id: "f17", subtask_id: "writer" });
      expect(writer.status).toBe("completed");
      const directory = join(root, "runs", "plans", ".fingerprint-surfaces");
      const kept = `${writer.job_id}.json`;
      expect(await readdir(directory)).toContain(kept);
      // A restart: the writer is no longer live in this process, only stored.
      await restart("");
      await writeFile(join(directory, "job-orphan-wave-c.json"), "{}\n");
      await writeFile(join(directory, "job-orphan-wave-c-2.json"), "{}\n");
      await writeFile(join(directory, "README.txt"), "not a sidecar\n");
      expect(await readdir(directory)).toEqual(expect.arrayContaining(["job-orphan-wave-c.json", "job-orphan-wave-c-2.json"]));
      await runner.pruneDiskRuns();
      const after = await readdir(directory);
      expect(after).toContain(kept);
      expect(after).toContain("README.txt");
      expect(after).not.toContain("job-orphan-wave-c.json");
      expect(after).not.toContain("job-orphan-wave-c-2.json");
    });

    it("GLM F4: a right-sized delta_review row that resolves no lineage at all runs at its base effort; an explicit effort still wins", async () => {
      const deltaRow = { role: "code_review", output: "verdict" as const, effort: "medium", base_effort: "high" };
      savePlan("glm4", {}, [readonlyItem("notes", { prompt: script(say("notes")) }), readonlyItem("review", { ...deltaRow, depends_on: ["notes"] })]);
      expect((await runner.run({ plan_id: "glm4", subtask_id: "notes" })).status).toBe("completed");
      const review = await runner.run({ plan_id: "glm4", subtask_id: "review", prompt: reviewPrompt("approve") });
      expect(review.status).toBe("completed");
      expect(review.lineage_id).toBeUndefined();
      expect(review.effort).toBe("high");
      expect(invocations.at(-1)!.effort).toBe("high");
      // Negative control: an explicit runtime effort is honored as is.
      const explicit = await runner.run({ plan_id: "glm4", subtask_id: "review", effort: "medium", prompt: reviewPrompt("approve") });
      expect(explicit.effort).toBe("medium");
      expect(invocations.at(-1)!.effort).toBe("medium");
    });

    describe("a restored round-one effort goes through the admission gate on the effort the CLI runs at", () => {
      // `maximum` is ranked `high` by the card, so the policy ceiling alone lets it through; Claude runs it as native `max`.
      const MAXIMUM_CARD = [
        '[models."claude-opus-5-5"]', 'efforts = ["low", "medium", "high", "maximum", "max"]', 'effort_profile = { maximum = { rank = "high" } }',
      ].join("\n");
      const maximumRow = { role: "code_review", output: "verdict" as const, effort: "medium", base_effort: "maximum" };
      const planWithNotes = (planId: string, row: Partial<StoredPlanItem>) => savePlan(planId, {}, [
        readonlyItem("notes", { prompt: script(say("notes")) }), readonlyItem("review", { ...maximumRow, depends_on: ["notes"], ...row }),
      ]);
      const reviewOf = async (planId: string, extra: { model?: string } = {}) => {
        expect((await runner.run({ plan_id: planId, subtask_id: "notes" })).status).toBe("completed");
        return runner.run({ plan_id: planId, subtask_id: "review", prompt: reviewPrompt("approve"), ...extra });
      };

      it("keeps the right-sized effort when the restored one maps to a native effort above defaults.max_effort", async () => {
        await restart(`max_effort = "high"\n${MAXIMUM_CARD}`);
        planWithNotes("native-capped", {});
        const review = await reviewOf("native-capped");
        expect(review.status).toBe("completed");
        expect(review.effort).toBe("medium");
        expect(invocations.at(-1)!.effort).toBe("medium");
        expect(review.warnings.some((warning) => warning.includes("effort restored"))).toBe(false);
      });

      it("never restores an unpinned base effort that maps to native max, and still restores one that does not", async () => {
        await restart(MAXIMUM_CARD);
        planWithNotes("native-max", {});
        // A model- or harness-only override pins nothing: the unpinned row would otherwise run at max implicitly.
        const review = await reviewOf("native-max", { model: "claude-opus-5-5" });
        expect(review.effort).toBe("medium");
        expect(invocations.at(-1)!.effort).toBe("medium");
        // Negative control: the same row restores its base effort when that effort is an ordinary one.
        planWithNotes("native-high", { base_effort: "high" });
        const restored = await reviewOf("native-high");
        expect(restored.effort).toBe("high");
        expect(invocations.at(-1)!.effort).toBe("high");
      });

      it("drops the legacy preset floor exemption whenever restoring base_effort changes the effort", async () => {
        await restart('enforce_role_floors = true\n[models."claude-sonnet-5-5"]\ntier = "standard"');
        // Legacy v0.5.0 plan: unchanged saved preset effort ("medium") keeps its exemption, but changing to base_effort ("high")
        // re-evaluates as non-preset and fails the verdict role's deep-tier floor, so the run stays on "medium".
        planWithNotes("legacy-preset-std", {
          model: "claude-sonnet-5-5", selection_source: "preset", effort: "medium", base_effort: "high",
        });
        const kept = await reviewOf("legacy-preset-std");
        expect(kept.status).toBe("completed");
        expect(kept.effort).toBe("medium");
        expect(invocations.at(-1)!.effort).toBe("medium");
        // Negative control: a deep-tier model satisfies the floor without any preset exemption, so its base_effort still restores.
        planWithNotes("legacy-preset-deep", {
          model: "claude-opus-5-5", selection_source: "preset", effort: "medium", base_effort: "high",
        });
        const restored = await reviewOf("legacy-preset-deep");
        expect(restored.status).toBe("completed");
        expect(restored.effort).toBe("high");
        expect(invocations.at(-1)!.effort).toBe("high");
      });
    });

    describe("Round 2 confirmation findings (R2-F3, F4, F6, F7, F8, F10)", () => {
      /** Replaces the fake adapter's buildInvocation for prompts holding `marker`; returns the restore function. */
      function wrapBuild(marker: string, secretsOf: (pass: number) => string[], seen: string[]): () => void {
        const adapter = (runner as unknown as { options: { adapterRegistry: { get: () => CliAdapter } } }).options.adapterRegistry.get();
        const build = adapter.buildInvocation.bind(adapter);
        adapter.buildInvocation = async (input) => {
          const built = await build(input);
          if (!input.prompt.includes(marker)) return built;
          seen.push(input.prompt);
          return { ...built, secrets: secretsOf(seen.length) };
        };
        return () => { adapter.buildInvocation = build; };
      }

      it("R2-F3: a secret the adapter reports only on the 2nd build is redacted too; endless new secrets fail closed unspawned", async () => {
        const first = `r2f3first${randomBytes(16).toString("hex")}`;
        const second = `r2f3second${randomBytes(16).toString("hex")}`;
        const spawned = join(root, "r2f3-spawned.txt");
        savePlan("r2f3", {}, [
          readonlyItem("author", { prompt: script(say(`Tokens ${first} and ${second} here.`)) }),
          readonlyItem("reader", {
            depends_on: ["author"], inputs: [{ from: "author", part: "summary" }],
            prompt: `R2F3-READER ${script(`${writeFileCode(spawned, "spawned")}${say("read")}`)}`,
          }),
        ]);
        expect((await runner.run({ plan_id: "r2f3", subtask_id: "author" })).status).toBe("completed");
        const seen: string[] = [];
        let restore = wrapBuild("R2F3-READER", (pass) => (pass === 1 ? [first] : [first, second]), seen);
        let reader: JobRecord;
        try {
          reader = await runner.run({ plan_id: "r2f3", subtask_id: "reader" });
        } finally {
          restore();
        }
        expect(reader.status).toBe("completed");
        expect(seen).toHaveLength(3);
        // Negative control: the 2nd build was redacted for the first secret only, so it still carried the second one.
        expect(seen[1]).not.toContain(first);
        expect(seen[1]).toContain(second);
        expect(seen[2]).toContain("Tokens [REDACTED] and [REDACTED] here.");
        expect(invocations.at(-1)!.prompt).toBe(seen[2]);
        expect(await readFile(spawned, "utf8")).toBe("spawned");
        await rm(spawned);

        // An adapter that reports a new secret on every build never gets a CLI spawned.
        const endless: string[] = [];
        restore = wrapBuild("R2F3-READER", () => [`r2f3endless${randomBytes(16).toString("hex")}`], endless);
        let refused: JobRecord;
        try {
          refused = await runner.run({ plan_id: "r2f3", subtask_id: "reader" });
        } finally {
          restore();
        }
        expect(refused.status).toBe("failed");
        expect(refused.error).toMatchObject({ code: "INTERNAL_ERROR", message: expect.stringMatching(/kept reporting new secrets/) });
        expect(endless).toHaveLength(3);
        await expect(access(spawned)).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("R2-F4: a capture cut inside a straddling secret never shows its prefix, even after earlier secrets shrank the text", async () => {
        const cap = 512 * 1024;
        const early = `early${randomBytes(98).toString("hex")}`.slice(0, 200);
        const straddle = `straddle${randomBytes(28).toString("hex")}`;
        registerSecretValues([early, straddle]);
        // Every secret is short, so the capture keeps exactly the default 64 KiB window past the cap.
        const lookahead = unifiedDiffRedactionLookahead();
        expect(lookahead).toBe(64 * 1024);
        await writeFile(join(repo, "big.txt"), "base\n");
        git(repo, "add", "big.txt");
        git(repo, "commit", "-qm", "Base big");
        // 400 early secrets (200 bytes each) shrink by 190 bytes apiece once redacted: 76,000 bytes, more than the window.
        const earlyLines = `${early}\n`.repeat(400);
        const filler = (count: number, from: number) => Array.from({ length: count }, (_, index) => `filler-${String(from + index).padStart(8, "0")}-`.padEnd(99, "x") + "\n").join("");
        const leadLines = Math.floor((cap - 3_000 - earlyLines.length) / 101);
        const tailLines = Math.floor(lookahead / 101) - 30;
        const contentWith = (pad: number) => `head\n${earlyLines}${filler(leadLines, 0)}${"p".repeat(pad)}\n${filler(tailLines, leadLines)}` +
          `${straddle}\n${filler(400, leadLines + tailLines)}`;
        const diffOf = async (content: string) => {
          await writeFile(join(repo, "big.txt"), content);
          return git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=2", "HEAD", "--", "big.txt");
        };
        // The straddling secret starts 20 bytes before the end of the capture window (all ASCII: offsets are bytes).
        const target = cap + lookahead - 20;
        let pad = 1_000;
        pad += target - (await diffOf(contentWith(pad))).indexOf(straddle);
        expect(pad).toBeGreaterThanOrEqual(0);
        const content = contentWith(pad);
        const raw = await diffOf(content);
        expect(raw.indexOf(straddle)).toBe(target);
        expect(raw.lastIndexOf(early)).toBeLessThan(cap);
        git(repo, "checkout", "--", "big.txt");
        const source = join(root, "big-source-r2f4.txt");
        await writeFile(source, content);

        savePlan("r2f4", {}, [sharedAuthor("writer", { scope: ["big.txt"], prompt: script(`require("node:fs").copyFileSync(${JSON.stringify(source)}, "big.txt");${say("done")}`) })]);
        const writer = await runner.run({ plan_id: "r2f4", subtask_id: "writer" });
        expect(writer.status).toBe("completed");
        const patch = await readFile(join(runnerStore().getJobDir(writer.job_id), "diff.patch"), "utf8");
        expect(patch).toContain("+head\n+[REDACTED]\n+[REDACTED]\n");
        expect(patch).not.toContain(early);
        expect(patch).not.toContain(straddle.slice(0, 12));
        expect(Buffer.byteLength(patch)).toBeLessThan(cap + 256);
        // Negative control: redacting the captured window and clipping it afterwards shows the captured prefix of the secret.
        expect(truncateUtf8(redactSecrets(raw.slice(0, cap + lookahead)), cap).text).toContain(straddle.slice(0, 12));
      });

      it("R2-F6: a planned readonly review of a producer on an explicit base_ref binds its round to base_ref^{tree}", async () => {
        savePlan("r2f6", {}, [worktreeAuthor("author"), reviewItem("review", "author", { role: "code_review", isolation: "worktree" })]);
        const author = await runner.run({ plan_id: "r2f6", subtask_id: "author", prompt: writeCode({ "feature.txt": "producer change\n" }) });
        expect(author.status).toBe("completed");
        const headTree = git(repo, "rev-parse", "HEAD^{tree}").trim();
        const producerTree = git(author.worktree!.path, "rev-parse", `${author.worktree!.result_commit}^{tree}`).trim();
        // Negative control: the producer's version really differs from the base_ref tree.
        expect(producerTree).not.toBe(headTree);
        const review = await runner.run({ plan_id: "r2f6", subtask_id: "review", base_ref: "HEAD", prompt: reviewPrompt("approve") });
        expect(review.status).toBe("completed");
        const entry = await lineageOf(review);
        expect(entry.rounds[0].artifact_digest).toBe(headTree);
        expect(entry.rounds[0].review_tree).toBe(headTree);
      });

      it("R2-F7: a failed stage write during reconcile never caches applied nor drops the marker; the next reconcile writes it", async () => {
        runner.savePlan({ plan_id: "r2f7", cwd: repo, items: [worktreeAuthor("author", { prompt: writeCode({ "feature.txt": "feature\n" }) })] });
        const author = await runner.run({ plan_id: "r2f7", subtask_id: "author" });
        await runner.run({ ...BASE, cwd: author.worktree!.path, mode: "readonly", output: "verdict", prompt: reviewPrompt("approve") });
        const staged = await runner.integrate({ action: "stage", job_ids: [author.job_id] });
        expect(staged.stage?.ok).toBe(true);
        const stageId = staged.integration_id!;
        const marker = join(root, "runs", "plans", ".lineage-pending", `closure-${stageId}.json`);
        const stages = join(root, "runs", "plans", ".stages");
        const descriptor = join(stages, `${stageId}.json`);
        type Internals = {
          saveStaged: (id: string, entry: { status: string }) => Promise<void>;
          reconcilePendingClosures: (warnings?: string[]) => Promise<void>;
          stagedIntegrations: Map<string, { status: string }>;
        };
        const internals = runner as unknown as Internals;
        const original = internals.saveStaged;
        internals.saveStaged = async function (this: unknown, id, entry) {
          if (entry.status === "applied") throw Object.assign(new Error("simulated crash after the apply landed"), { code: "EIO" });
          return original.call(this, id, entry);
        };
        try {
          await expect(runner.integrate({ action: "apply", integration_id: stageId })).rejects.toMatchObject({ message: expect.stringMatching(/simulated crash/) });
        } finally {
          internals.saveStaged = original;
        }
        expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({ applied: true });
        // The stage directory is replaced by a file: every stage write fails (for any user, root included).
        const parked = `${stages}-parked`;
        await import("node:fs/promises").then((fs) => fs.rename(stages, parked));
        await writeFile(stages, "not a directory\n");
        try {
          await internals.reconcilePendingClosures([]);
        } finally {
          await rm(stages, { force: true });
          await import("node:fs/promises").then((fs) => fs.rename(parked, stages));
        }
        expect(internals.stagedIntegrations.get(stageId)?.status).toBe("staged");
        expect(JSON.parse(await readFile(descriptor, "utf8"))).toMatchObject({ status: "staged" });
        expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({ applied: true });
        expect((await lineageOf(author)).status).toBe("approved");

        await internals.reconcilePendingClosures([]);
        expect(JSON.parse(await readFile(descriptor, "utf8"))).toMatchObject({ status: "applied" });
        expect(internals.stagedIntegrations.get(stageId)?.status).toBe("applied");
        await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await lineageOf(author)).toMatchObject({ status: "closed", closed_reason: "applied" });
      });

      it("R2-F8: an idempotent replay after a directory-fsync failure is taken back when the finalize then fails with EIO", async () => {
        await writeFile(join(repo, "feature.txt"), "draft\n");
        const review = { ...BASE, cwd: repo, mode: "readonly" as const, output: "verdict" as const, context_id: "ctx-r2-f8" };
        const ledger = runnerLedger();
        const record = ledger.recordReviewOutcome.bind(ledger);
        const replies: Array<{ recorded: boolean; round?: number }> = [];
        ledger.recordReviewOutcome = async (input) => {
          const reply = await record(input);
          replies.push({ recorded: reply.recorded, ...(reply.round !== undefined ? { round: reply.round } : {}) });
          // The first write lands, then its directory fsync fails: the settlement retries and gets the idempotent hit.
          if (replies.length === 1) throw Object.assign(new Error("EIO: directory fsync failed"), { code: "EIO" });
          return reply;
        };
        const store = runnerStore();
        const saveStructured = store.saveStructured.bind(store);
        store.saveStructured = async () => { throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }); };
        let failed: JobRecord;
        try {
          failed = await runner.run({ ...review, prompt: reviewPrompt("approve") });
        } finally {
          store.saveStructured = saveStructured;
          ledger.recordReviewOutcome = record;
        }
        expect(replies).toEqual([{ recorded: true, round: 1 }, { recorded: false, round: 1 }]);
        expect(failed.status).toBe("failed");
        const rolledBack = await lineageOf(failed);
        expect(rolledBack.status).toBe("active");
        expect(rolledBack.rounds.flatMap((entry) => entry.reviewers.map((reviewer) => reviewer.job_id))).not.toContain(failed.job_id);

        const retried = await runner.run({ ...review, continue_from_job_id: failed.job_id, prompt: reviewPrompt("approve") });
        expect(retried.status).toBe("completed");
        const entry = await lineageOf(retried);
        expect(entry.status).toBe("approved");
        expect(entry.rounds[0].reviewers.map((reviewer) => reviewer.job_id)).toEqual([retried.job_id]);
      });

      it("R2-F10: pruning inspects every sidecar (none hidden past 10,000) and protects only queued or running jobs", async () => {
        savePlan("r2f10", {}, [sharedAuthor("writer", { scope: ["tracked.txt"], prompt: writeCode({ "tracked.txt": "two\n" }) })]);
        const writer = await runner.run({ plan_id: "r2f10", subtask_id: "writer" });
        expect(writer.status).toBe("completed");
        const directory = join(root, "runs", "plans", ".fingerprint-surfaces");
        const sidecar = `${writer.job_id}.json`;
        expect(await readdir(directory)).toContain(sidecar);
        const prune = () => (runner as unknown as { pruneFingerprintSurfaces: () => Promise<void> }).pruneFingerprintSurfaces();
        // Negative control: while its run directory exists, the finished writer's sidecar is kept.
        await prune();
        expect(await readdir(directory)).toContain(sidecar);

        // Its run directory pruned, the finished (still in-memory) writer's sidecar is an orphan; so are 10,050 others.
        await rm(runnerStore().getJobDir(writer.job_id), { recursive: true, force: true });
        const orphans = Array.from({ length: 10_050 }, (_, index) => `job-r2f10-orphan-${index}.json`);
        for (let start = 0; start < orphans.length; start += 500) {
          await Promise.all(orphans.slice(start, start + 500).map((name) => writeFile(join(directory, name), "{}\n")));
        }
        await prune();
        expect(await readdir(directory)).toEqual([]);

        // Cap eviction: the oldest sidecar of a finished in-memory job goes first; a running job's sidecar is never evicted.
        const later = await runner.run({ plan_id: "r2f10", subtask_id: "writer", prompt: writeCode({ "tracked.txt": "three\n" }) });
        expect(later.status).toBe("completed");
        const laterSidecar = join(directory, `${later.job_id}.json`);
        await utimes(laterSidecar, new Date(1_000), new Date(1_000));
        const stored = ["job-r2f10-stored-1", "job-r2f10-stored-2"];
        for (const [index, jobId] of stored.entries()) {
          await mkdir(runnerStore().getJobDir(jobId), { recursive: true });
          const path = join(directory, `${jobId}.json`);
          await writeFile(path, "");
          await truncate(path, 40 * 1024 * 1024);
          await utimes(path, new Date(10_000 + index), new Date(10_000 + index));
        }
        await prune();
        expect((await readdir(directory)).sort()).toEqual(["job-r2f10-stored-2.json"]);
      });
    });
  });
});
