import { describe, expect, it } from "vitest";
import { normalizeErrorSignature, SemanticStuckDetector } from "../../src/runtime/stuck-detector.js";
import type { NormalizedActionEvent } from "../../src/runtime/stuck-detector.js";

const read: NormalizedActionEvent = {
  tool: "read", target: "src/main.ts", variant: "offset=0,limit=50", outcomeStatus: "ok", outcomeSignature: "50 lines",
};
const runTests: NormalizedActionEvent = { tool: "shell", target: "npm test", outcomeStatus: "ok" };
const failure: NormalizedActionEvent = { ...runTests, outcomeStatus: "error", outcomeSignature: "permission denied" };
const monologue = { textLength: 75, hadToolCall: false };

describe("normalizeErrorSignature", () => {
  it("collapses timestamps, hashes, source locations, PIDs and whitespace", () => {
    const first = "2026-01-02T03:04:05.678Z   pid=123\nfailed at src/main.ts:12:2 (line 12, column 2) for a1b2c3d";
    const second = "2026-03-04T05:06:07.123Z pid=456  failed at src/main.ts:39:8 (line 39, column 8) for e4f5a6b";
    expect(normalizeErrorSignature(first)).toBe(normalizeErrorSignature(second));
    expect(normalizeErrorSignature(first)).not.toContain("a1b2c3d");
    expect(normalizeErrorSignature("failed at main.ts:12")).toBe(normalizeErrorSignature("failed at main.ts:39"));
    expect(normalizeErrorSignature("failed on commit 1234567")).toBe(normalizeErrorSignature("failed on commit 7654321"));
    expect(normalizeErrorSignature("HTTP 401: request failed")).not.toBe(normalizeErrorSignature("HTTP 403: request failed"));
    expect(normalizeErrorSignature("connection refused at 127.0.0.1:8080")).not
      .toBe(normalizeErrorSignature("connection refused at 127.0.0.1:8081"));
    expect(normalizeErrorSignature("connection refused at api.example:8080")).not
      .toBe(normalizeErrorSignature("connection refused at api.example:8081"));
  });

  it("redacts before clipping a token that crosses the length limit", () => {
    const secret = "synthetic-unprefixed-secret";
    const signature = normalizeErrorSignature(`${"a ".repeat(77)}${secret} ${"more ".repeat(20)}`, [secret]);
    expect(signature.length).toBeLessThanOrEqual(160);
    expect(signature).toContain("[REDAC");
    expect(signature).not.toContain("synthe");
    expect(normalizeErrorSignature("Bearer synthetic-test-token")).toBe("Bearer [REDACTED]");
  });
});

describe("SemanticStuckDetector", () => {
  it("reports four identical action outcomes and timestamps the signal with the injected clock", () => {
    const detectedAt = "2026-01-02T03:04:05.000Z";
    const detector = new SemanticStuckDetector({ now: () => new Date(detectedAt) });
    for (let index = 0; index < 3; index += 1) expect(detector.recordAction(read)).toBeUndefined();
    expect(detector.latestSignal()).toBeUndefined();
    const signal = detector.recordAction(read);
    expect(signal).toMatchObject({ pattern: "repeated_action_outcome", count: 4, highConfidence: true, detectedAt });
    expect(detector.latestSignal()).toEqual(signal);
    expect(detector.recordAction(runTests)).toBeUndefined();
    expect(detector.latestSignal()).toEqual(signal);
  });

  it.each([
    { field: "variant", first: "offset=0,limit=50", second: "offset=50,limit=50" },
    { field: "artifactFingerprint", first: "before", second: "after" },
    { field: "outcomeSignature", first: "deadbeef", second: "feedbeef" },
    { field: "outcomeSignature", first: "12 tests passed", second: "13 tests passed" },
  ])("does not report a repeated outcome when $field changes from $first to $second", ({ field, first, second }) => {
    const detector = new SemanticStuckDetector();
    const initial = { ...read, [field]: first };
    for (let index = 0; index < 3; index += 1) expect(detector.recordAction(initial)).toBeUndefined();
    expect(detector.recordAction({ ...read, [field]: second })).toBeUndefined();
  });

  it("reports the same error across tools and volatile timestamps or PIDs", () => {
    const detector = new SemanticStuckDetector();
    for (const [index, tool] of ["shell", "read", "write"].entries()) {
      const signal = detector.recordAction({
        ...failure, tool, outcomeSignature: `2026-01-02T03:04:0${index}Z pid=${100 + index} permission denied`,
      });
      if (index < 2) expect(signal).toBeUndefined();
      else expect(signal).toMatchObject({ pattern: "repeated_error", count: 3, highConfidence: true });
    }
  });

  it("distinguishes error reasons beyond the public signature's length limit", () => {
    const detector = new SemanticStuckDetector();
    const prefix = "while running tests: ".repeat(12);
    for (const reason of ["permission denied", "permission denied", "connection refused"]) {
      expect(detector.recordAction({ ...failure, outcomeSignature: prefix + reason })).toBeUndefined();
    }
  });

  it("reports repeated errors at different source locations in extensionless files", () => {
    const detector = new SemanticStuckDetector();
    expect(detector.recordAction({ ...failure, outcomeSignature: "Makefile:12:2: missing separator" })).toBeUndefined();
    expect(detector.recordAction({ ...failure, outcomeSignature: "Makefile:17:2: missing separator" })).toBeUndefined();
    expect(detector.recordAction({ ...failure, outcomeSignature: "Makefile:22:9: missing separator" }))
      .toMatchObject({ pattern: "repeated_error", count: 3 });
  });

  it("requires consecutive failures with the same error and artifact fingerprint", () => {
    const detector = new SemanticStuckDetector();
    expect(detector.recordAction(failure)).toBeUndefined();
    expect(detector.recordAction({ ...failure, outcomeSignature: "connection refused" })).toBeUndefined();
    expect(detector.recordAction(failure)).toBeUndefined();
    expect(detector.recordAction(runTests)).toBeUndefined();
    expect(detector.recordAction(failure)).toBeUndefined();
    expect(detector.recordAction(failure)).toBeUndefined();
    expect(detector.recordAction({ ...failure, artifactFingerprint: "changed" })).toBeUndefined();
  });

  it("falls back to tool and target for a missing or blank error signature", () => {
    const detector = new SemanticStuckDetector();
    const missingSignature = { ...failure, outcomeSignature: undefined };
    const otherTarget = { ...missingSignature, target: "npm run build" };
    expect(detector.recordAction(missingSignature)).toBeUndefined();
    expect(detector.recordAction(otherTarget)).toBeUndefined();
    expect(detector.recordAction({ ...otherTarget, outcomeSignature: " \n " })).toBeUndefined();
    expect(detector.recordAction(otherTarget)).toMatchObject({ pattern: "repeated_error", count: 3 });
  });

  it("reports alternation on the sixth unchanged action including distinct variants of one tool", () => {
    const detector = new SemanticStuckDetector();
    const nextPage = { ...read, variant: "offset=50,limit=50" };
    for (const event of [read, nextPage, read, nextPage, read]) {
      expect(detector.recordAction(event)).toBeUndefined();
    }
    expect(detector.recordAction(nextPage)).toMatchObject({ pattern: "alternating_loop", count: 6, highConfidence: true });
  });

  it("requires unchanged artifacts throughout an alternating action window", () => {
    const detector = new SemanticStuckDetector();
    const events = [read, runTests, read, runTests, read, runTests];
    for (const [index, event] of events.entries()) {
      expect(detector.recordAction({ ...event, artifactFingerprint: index >= 3 ? "after" : "before" })).toBeUndefined();
    }
  });

  it("waits through four tool-less turns and reports the fifth with low confidence", () => {
    const detector = new SemanticStuckDetector();
    for (let index = 0; index < 4; index += 1) expect(detector.recordAssistantTurn(monologue)).toBeUndefined();
    expect(detector.recordAssistantTurn(monologue)).toMatchObject({
      pattern: "progressless_monologue", count: 5, highConfidence: false,
    });
  });

  it("restarts the turn streak after a tool call or an artifact change", () => {
    const detector = new SemanticStuckDetector();
    for (let index = 0; index < 4; index += 1) expect(detector.recordAssistantTurn(monologue)).toBeUndefined();
    expect(detector.recordAssistantTurn({ ...monologue, hadToolCall: true })).toBeUndefined();
    for (let index = 0; index < 4; index += 1) expect(detector.recordAssistantTurn(monologue)).toBeUndefined();
    const changed = { ...monologue, artifactFingerprint: "changed" };
    for (let index = 0; index < 4; index += 1) expect(detector.recordAssistantTurn(changed)).toBeUndefined();
    expect(detector.recordAssistantTurn(changed)?.pattern).toBe("progressless_monologue");
  });

  it("clears the turn streak when an action is recorded between assistant turns", () => {
    const detector = new SemanticStuckDetector();
    for (let index = 0; index < 4; index += 1) expect(detector.recordAssistantTurn(monologue)).toBeUndefined();
    detector.recordAction(read);
    expect(detector.recordAssistantTurn(monologue)).toBeUndefined();
  });

  it("keeps secrets in targets and errors out of summaries and applies the extra redactor", () => {
    const targetSecret = "sk-synthetic-test-key";
    const errorSecret = "synthetic-private-token";
    const detector = new SemanticStuckDetector({ extraSecrets: [errorSecret, "consecutive"] });
    const event = { ...failure, target: targetSecret, outcomeSignature: `failed with token ${errorSecret}` };
    detector.recordAction(event);
    detector.recordAction(event);
    const signal = detector.recordAction(event);
    expect(signal).toMatchObject({ pattern: "repeated_error" });
    expect(signal?.summary).toContain("[REDACTED]");
    expect(signal?.summary).not.toContain(targetSecret);
    expect(signal?.summary).not.toContain(errorSecret);
    expect(signal!.summary.length).toBeLessThanOrEqual(240);
  });

  it.each([[undefined, 24], [8, 8]])("bounds the action window to %s (expected %s) after 100 events", (maxWindow, expectedLength) => {
    const detector = new SemanticStuckDetector({ maxWindow });
    for (let index = 0; index < 100; index += 1) {
      expect(detector.recordAction({ ...read, variant: `offset=${index}` })).toBeUndefined();
    }
    expect(detector["actions"]).toHaveLength(expectedLength);
    for (let index = 0; index < 3; index += 1) expect(detector.recordAction(read)).toBeUndefined();
    expect(detector.recordAction(read)?.pattern).toBe("repeated_action_outcome");
    expect(detector["actions"]).toHaveLength(expectedLength);
  });

  it("clears the last signal, action history and turn streak on reset", () => {
    const detector = new SemanticStuckDetector();
    for (let index = 0; index < 4; index += 1) detector.recordAction(read);
    for (let index = 0; index < 4; index += 1) detector.recordAssistantTurn(monologue);
    expect(detector.latestSignal()?.pattern).toBe("repeated_action_outcome");
    detector.reset();
    expect(detector.latestSignal()).toBeUndefined();
    expect(detector.recordAssistantTurn(monologue)).toBeUndefined();
    expect(detector.recordAction(read)).toBeUndefined();
  });
});
