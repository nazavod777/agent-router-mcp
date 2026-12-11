import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_SUPPRESSED_LOG_LINE, CLAUDE_VERBATIM_COPIES, CLAUDE_WRITE_EDIT_HINT, ClaudeAdapter, isSuppressedClaudeLogLine, repeatedLinesSummary,
} from "../../src/adapters/claude.js";
import {
  CODEX_MULTI_AGENT_NOTICE_ID, CodexAdapter, codexConfigNoticeFingerprint, codexConfigNoticeHealth, codexConfigNoticeId,
  nativeSubagentArgs, resetCodexConfigNotices,
} from "../../src/adapters/codex.js";
import type { AdapterStreamParser, BuildInvocationInput, FinishParseInput } from "../../src/adapters/types.js";
import { codexConfigNoticeHints, codexDoctorHints, codexMigrationHints } from "../../src/cli/doctor.js";
import { clearCliLimitsCache, discoverCliLimits, emptyCliLimits } from "../../src/config/cli-limits.js";
import type { HarnessConfig } from "../../src/config/schema.js";
import { clearRegisteredSecretValues, registerSecretValues } from "../../src/logging.js";
import { COMPLEXITY_EXEMPT_ROLES } from "../../src/planner/preview.js";
import { defaultModeForRole, getRoleDefinition, keywordsForRole, preferredTierForRole, resolveRoleId } from "../../src/roles/registry.js";
import { JobStore, LogBudget } from "../../src/runtime/job-store.js";
import { consumeLog } from "../../src/runtime/runner.js";
import type { RunMode } from "../../src/types.js";

function finishInput(overrides: Partial<FinishParseInput> = {}): FinishParseInput {
  return { exitCode: 0, signal: null, stderrTail: "", stdoutTruncated: false, oversizedLinesDropped: 0, ...overrides };
}

function progressOf(parser: AdapterStreamParser): number {
  return parser.progressEvents?.() ?? 0;
}

/** Progress events one pushed line adds. */
function progressDelta(parser: AdapterStreamParser, line: unknown): number {
  const before = progressOf(parser);
  parser.pushLine(typeof line === "string" ? line : JSON.stringify(line));
  return progressOf(parser) - before;
}

const assistant = (id: string, content: unknown[]) => ({ type: "assistant", message: { id, role: "assistant", content } });
const thinkingDelta = (uuid: string, thinking: string) => ({
  type: "stream_event", uuid, session_id: "s1", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
});

type CoalescingParser = AdapterStreamParser & { flushLogSummary(): string | undefined };

/** Copies of one line that are persisted verbatim before identical repeats start to be suppressed. */
const VERBATIM = CLAUDE_VERBATIM_COPIES;
const copiesOf = (line: string, count: number): string[] => Array.from({ length: count }, () => line);

function claudeLogParser(extraSecrets?: string[]): CoalescingParser {
  return new ClaudeAdapter().createStreamParser(extraSecrets ? { extraSecrets } : undefined) as CoalescingParser;
}

// ---------------------------------------------------------------------------
// B1: Claude reasoning counts as liveness, never as text or edits
// ---------------------------------------------------------------------------

describe("Claude thinking-block liveness", () => {
  const SECRET_THOUGHT = "private chain of thought 7f3a";

  it("counts a new thinking block once and ignores a byte-identical repeat", () => {
    const parser = new ClaudeAdapter().createStreamParser({ mode: "write" });
    const event = assistant("m1", [{ type: "thinking", thinking: SECRET_THOUGHT, signature: "sig" }]);
    // A new message is a turn (+1) and the thinking block is activity (+1).
    expect(progressDelta(parser, event)).toBe(2);
    expect(progressDelta(parser, event)).toBe(0);
    expect(progressDelta(parser, assistant("m1", [{ type: "thinking", thinking: `${SECRET_THOUGHT} continued` }]))).toBe(1);
  });

  it("ignores an empty thinking block and counts redacted_thinking and reasoning blocks", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    parser.pushLine(JSON.stringify(assistant("m1", [{ type: "text", text: "start" }])));
    expect(progressDelta(parser, assistant("m1", [{ type: "thinking", thinking: "   " }]))).toBe(0);
    expect(progressDelta(parser, assistant("m1", [{ type: "redacted_thinking", data: "opaque-1" }]))).toBe(1);
    expect(progressDelta(parser, assistant("m1", [{ type: "redacted_thinking", data: "opaque-1" }]))).toBe(0);
    expect(progressDelta(parser, assistant("m1", [{ type: "redacted_thinking" }]))).toBe(1);
    expect(progressDelta(parser, assistant("m1", [{ type: "reasoning", text: "plan the change" }]))).toBe(1);
    expect(progressDelta(parser, assistant("m1", [{ type: "reasoning" }]))).toBe(0);
    expect(progressDelta(parser, assistant("m1", [{ type: "unknown_block", thinking: "x" }]))).toBe(0);
  });

  it("counts the same thinking text again only in a different message", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    parser.pushLine(JSON.stringify(assistant("m1", [{ type: "thinking", thinking: "same" }])));
    // New message: turn (+1) and a block that was never seen in this message (+1).
    expect(progressDelta(parser, assistant("m2", [{ type: "thinking", thinking: "same" }]))).toBe(2);
  });

  it("counts advancing thinking deltas (stream_event envelope and bare) and ignores repeats and other deltas", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    expect(progressDelta(parser, thinkingDelta("u1", "first"))).toBe(1);
    expect(progressDelta(parser, thinkingDelta("u1", "first"))).toBe(0);
    expect(progressDelta(parser, thinkingDelta("u2", "second"))).toBe(1);
    expect(progressDelta(parser, thinkingDelta("u3", ""))).toBe(0);
    expect(progressDelta(parser, {
      type: "stream_event", uuid: "u4", event: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "abc" } },
    })).toBe(0);
    expect(progressDelta(parser, { type: "stream_event", uuid: "u5", event: { type: "message_start", message: {} } })).toBe(0);
    const bare = { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "bare step" } };
    expect(progressDelta(parser, bare)).toBe(1);
    expect(progressDelta(parser, bare)).toBe(0);
  });

  it("never treats repeated wrapper lines or keepalives as progress", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    for (let index = 0; index < 50; index += 1) {
      expect(progressDelta(parser, "[claude-glm] waiting for upstream...")).toBe(0);
      expect(progressDelta(parser, { type: "system", subtype: "api_retry", attempt: 1 })).toBe(0);
    }
  });

  it("keeps no thinking text in the checkpoint, live stats, turns, or summary, and records no edit", () => {
    const parser = new ClaudeAdapter().createStreamParser({ mode: "write" });
    parser.pushLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }));
    parser.pushLine(JSON.stringify(thinkingDelta("u1", SECRET_THOUGHT)));
    parser.pushLine(JSON.stringify(assistant("m1", [{ type: "thinking", thinking: SECRET_THOUGHT }])));
    parser.pushLine(JSON.stringify(assistant("m1", [{ type: "redacted_thinking", data: SECRET_THOUGHT }])));
    expect(parser.drainActionEvents?.() ?? []).toEqual([]);
    expect(JSON.stringify(parser.checkpoint?.())).not.toContain(SECRET_THOUGHT);
    expect(JSON.stringify(parser.liveProgress?.())).not.toContain(SECRET_THOUGHT);
    parser.pushLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1" }));
    const result = parser.finish(finishInput());
    expect(result).toMatchObject({ ok: true, summary: "done" });
    expect(JSON.stringify(result)).not.toContain(SECRET_THOUGHT);
    expect(parser.drainAssistantTurns?.()).toEqual([{ textLength: 0, hadToolCall: false }]);
    expect(parser.drainActionEvents?.() ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// M3: reasoning replays never refresh the idle timer
// ---------------------------------------------------------------------------

describe("Claude reasoning replay deduplication", () => {
  const blocks = (count: number) => Array.from({ length: count }, (_, index) => ({ type: "thinking", thinking: `step ${index}` }));

  it("counts a 33-block thinking message once and none of it on a replay, whole or block by block", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    const message = assistant("m1", blocks(33));
    expect(progressDelta(parser, message)).toBe(1 + 33);
    expect(progressDelta(parser, message)).toBe(0);
    // The same blocks re-sent one per event (the stream-json shape) are all known, even the first of the 33.
    for (const block of blocks(33)) expect(progressDelta(parser, assistant("m1", [block]))).toBe(0);
    expect(progressDelta(parser, assistant("m1", [{ type: "thinking", thinking: "step 33" }]))).toBe(1);
  });

  it("still remembers the first block of a 500-block message when it is replayed", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    expect(progressDelta(parser, assistant("big", blocks(500)))).toBe(1 + 500);
    expect(progressDelta(parser, assistant("big", [{ type: "thinking", thinking: "step 0" }]))).toBe(0);
  });

  it("does not count identical id-less assistant messages as new turns", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    const idless = { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "loop" }, { type: "text", text: "same" }] } };
    // Turn, text, and reasoning: three progress events the first time.
    expect(progressDelta(parser, idless)).toBe(3);
    for (let replay = 0; replay < 20; replay += 1) expect(progressDelta(parser, { ...idless, uuid: `envelope-${replay}` })).toBe(0);
    parser.pushLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" }));
    expect(parser.finish(finishInput())).toMatchObject({ ok: true, summary: "same" });
    expect(parser.drainAssistantTurns?.()).toEqual([{ textLength: 4, hadToolCall: false }]);
  });

  it("keeps genuinely new id-less turns countable", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    const turn = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
    expect(progressDelta(parser, turn("first"))).toBe(2);
    expect(progressDelta(parser, turn("second"))).toBe(2);
  });

  it("stops a 513-delta cycle replayed past the fingerprint memory from refreshing liveness, until real progress", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    const cycle = Array.from({ length: 513 }, (_, index) => thinkingDelta(`u${index}`, `cycle step ${index}`));
    const pass = () => cycle.reduce((sum, delta) => sum + progressDelta(parser, delta), 0);
    const first = pass();
    const second = pass();
    const third = pass();
    // Genuine new reasoning counts; the replays may only use up the bounded budget and then count nothing at all.
    expect(first).toBe(513);
    expect(first + second).toBe(1_024);
    expect(third).toBe(0);
    // Real progress (assistant text) restores the budget for genuinely new reasoning.
    expect(progressDelta(parser, assistant("m-text", [{ type: "text", text: "progress" }]))).toBe(2);
    expect(progressDelta(parser, thinkingDelta("fresh", "a genuinely new thought"))).toBe(1);
  });

  it("stops a cycle of thinking-only messages from counting turns once the reasoning budget is spent (M3)", () => {
    for (const withIds of [true, false]) {
      const parser = new ClaudeAdapter().createStreamParser();
      let pass = 0;
      const message = (index: number) => {
        const content = [{ type: "thinking", thinking: `loop step ${index}` }];
        return withIds
          ? assistant(`m-${pass}-${index}`, content)
          : { type: "assistant", uuid: `p-${pass}-${index}`, message: { role: "assistant", content } };
      };
      const run = () => {
        pass += 1;
        return Array.from({ length: 513 }, (_, index) => progressDelta(parser, message(index))).reduce((sum, delta) => sum + delta, 0);
      };
      const first = run();
      const second = run();
      const third = run();
      // Each counted message is a turn plus its reasoning; past the budget neither counts any more.
      expect(first).toBe(2 * 513);
      expect(first + second).toBe(2 * 1_024);
      expect(third).toBe(0);
      // A text block of the next message is real progress: its turn counts again.
      expect(progressDelta(parser, assistant("m-real", [{ type: "text", text: "progress" }]))).toBe(2);
    }
  });

  it("counts a thinking-only message's turn once a later text block of the same message arrives (M3)", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    for (let index = 0; index < 1_024; index += 1) progressDelta(parser, assistant(`burn-${index}`, [{ type: "thinking", thinking: `b ${index}` }]));
    expect(progressDelta(parser, assistant("late", [{ type: "thinking", thinking: "spent" }]))).toBe(0);
    expect(progressDelta(parser, assistant("late", [{ type: "text", text: "answer" }]))).toBe(2);
  });

  it("keeps an id-less answer that returns after other turns, and still suppresses back-to-back replays", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    const turn = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
    const user = { type: "user", message: { role: "user", content: [{ type: "text", text: "continue" }] } };
    expect(progressDelta(parser, turn("answer A"))).toBe(2);
    expect(progressDelta(parser, { ...turn("answer A"), uuid: "replay" })).toBe(0);
    expect(progressDelta(parser, { type: "system", subtype: "api_retry", attempt: 1 })).toBe(0);
    expect(progressDelta(parser, turn("answer A"))).toBe(0);
    parser.pushLine(JSON.stringify(user));
    expect(progressDelta(parser, turn("answer B"))).toBe(2);
    parser.pushLine(JSON.stringify(user));
    expect(progressDelta(parser, turn("answer A"))).toBe(2);
    expect(progressDelta(parser, turn("answer A"))).toBe(0);
    parser.pushLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" }));
    expect(parser.finish(finishInput())).toMatchObject({ ok: true, summary: "answer A" });
    expect(parser.drainAssistantTurns?.()).toEqual([
      { textLength: 8, hadToolCall: false }, { textLength: 8, hadToolCall: false }, { textLength: 8, hadToolCall: false },
    ]);
  });

  it("keeps suppressing a replayed message with an id after a turn boundary", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    const message = assistant("m1", [{ type: "text", text: "once" }]);
    expect(progressDelta(parser, message)).toBe(2);
    parser.pushLine(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "next" }] } }));
    expect(progressDelta(parser, message)).toBe(0);
  });

  it("ignores partial-message replays that only change the envelope uuid", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    expect(progressDelta(parser, thinkingDelta("u1", "alpha"))).toBe(1);
    for (let replay = 2; replay < 40; replay += 1) expect(progressDelta(parser, thinkingDelta(`u${replay}`, "alpha"))).toBe(0);
    expect(progressDelta(parser, thinkingDelta("u99", "beta"))).toBe(1);
    // A new message (its message_start carries a new id) may repeat earlier delta text and is progress again.
    parser.pushLine(JSON.stringify({ type: "stream_event", uuid: "s2", event: { type: "message_start", message: { id: "msg_2" } } }));
    expect(progressDelta(parser, thinkingDelta("u100", "alpha"))).toBe(1);
    expect(progressDelta(parser, thinkingDelta("u101", "alpha"))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// M2: reasoning payloads never reach stdout.log or fallback diagnostics
// ---------------------------------------------------------------------------

describe("Claude reasoning payload scrubbing", () => {
  const THOUGHT = "hidden reasoning payload 51c9";
  const lines = {
    block: JSON.stringify(assistant("m1", [{ type: "thinking", thinking: THOUGHT, signature: "sig-1" }, { type: "text", text: "visible" }])),
    redacted: JSON.stringify(assistant("m1", [{ type: "redacted_thinking", data: THOUGHT }])),
    reasoning: JSON.stringify(assistant("m1", [{ type: "reasoning", text: THOUGHT, summary: [THOUGHT] }])),
    wrapped: JSON.stringify(thinkingDelta("u1", THOUGHT)),
    bare: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: THOUGHT } }),
    start: JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: THOUGHT } } }),
  };

  it.each(Object.entries(lines))("drops the reasoning text of a %s line from the persisted log", (_name, line) => {
    const persisted = claudeLogParser().sanitizeLogLine!(line);
    expect(persisted).not.toContain(THOUGHT);
    expect(persisted).toContain("[thinking omitted from log]");
    expect(() => JSON.parse(persisted)).not.toThrow();
  });

  it("keeps everything else of the event, including the signature and the visible text", () => {
    const persisted = JSON.parse(claudeLogParser().sanitizeLogLine!(lines.block));
    expect(persisted.message.content).toEqual([
      { type: "thinking", thinking: "[thinking omitted from log]", signature: "sig-1" },
      { type: "text", text: "visible" },
    ]);
    const plain = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" });
    expect(claudeLogParser().sanitizeLogLine!(plain)).toBe(plain);
  });

  it("drops the reasoning text from a pretty-printed thinking member", () => {
    const parser = claudeLogParser();
    const pretty = ["{", '  "type": "thinking",', `  "thinking": "${THOUGHT} \\"quoted\\"",`, '  "signature": "s"', "}"];
    const out = pretty.map((line) => parser.sanitizeLogLine!(line));
    expect(out.join("\n")).not.toContain(THOUGHT);
    expect(out[2]).toBe('  "thinking": "[thinking omitted from log]",');
  });

  it("drops reasoning payloads printed before their object's type, whatever the member order (M2)", () => {
    const blocks = [
      ["{", `  "data": "${THOUGHT}",`, '  "type": "redacted_thinking"', "}"],
      ["{", `  "text": "${THOUGHT}",`, `  "summary": ["${THOUGHT}"],`, '  "type": "reasoning"', "}"],
      ["{", '  "signature": "s",', `  "thinking": "${THOUGHT}",`, '  "type": "thinking"', "}"],
    ];
    for (const block of blocks) {
      const parser = claudeLogParser();
      const streamed = block.map((line) => parser.sanitizeLogLine!(line)).join("\n");
      expect(streamed).not.toContain(THOUGHT);
      expect(streamed).toContain("[thinking omitted from log]");
      expect(streamed).toContain('"type"');
    }
    // Negative control: a text block printed type-first keeps its visible text.
    const parser = claudeLogParser();
    const text = ["{", '  "type": "text",', '  "text": "visible answer"', "}"];
    expect(text.map((line) => parser.sanitizeLogLine!(line))).toEqual(text);
  });

  it("drops a standalone thinking member that sits outside any object on its line (M2)", () => {
    expect(claudeLogParser().sanitizeLogLine!(`"thinking": "${THOUGHT}",`)).toBe('"thinking": "[thinking omitted from log]",');
    expect(claudeLogParser().sanitizeLogLine!(`  "thinking" : "${THOUGHT}"`)).toBe('  "thinking" : "[thinking omitted from log]"');
    // Another loose member is left alone.
    expect(claudeLogParser().sanitizeLogLine!('"note": "keep me",')).toBe('"note": "keep me",');
  });

  it.each([["constructor"], ["toString"], ["__proto__"], ["hasOwnProperty"]])(
    "never throws on an event or block typed %j, and still scrubs reasoning around it",
    (type) => {
      const line = JSON.stringify({ type, thinking: "kept as is", nested: { type: "thinking", thinking: THOUGHT } });
      const persisted = claudeLogParser().sanitizeLogLine!(line);
      expect(persisted).not.toContain(THOUGHT);
      expect(JSON.parse(persisted)).toMatchObject({ type, nested: { type: "thinking", thinking: "[thinking omitted from log]" } });
      const parser = new ClaudeAdapter().createStreamParser();
      expect(() => parser.pushLine(line)).not.toThrow();
      expect(() => parser.pushLine(JSON.stringify(assistant("m1", [{ type, text: "x" }])))).not.toThrow();
    },
  );

  it("never persists reasoning held in a parsed __proto__ member", () => {
    const line = `{"type":"assistant","__proto__":{"type":"thinking","thinking":"${THOUGHT}"},"after":1}`;
    const persisted = claudeLogParser().sanitizeLogLine!(line);
    expect(persisted).not.toContain(THOUGHT);
    expect(JSON.parse(persisted)).toMatchObject({ type: "assistant", after: 1 });
  });

  describe("pretty-printed reasoning split across lines", () => {
    const SECRETS = ["split thinking 1a", "split redacted 2b", "split reasoning 3c", "split summary 4d", "same line 5e"];
    const pretty = [
      "{",
      '  "type": "assistant",',
      '  "message": {',
      '    "content": [',
      "      {",
      '        "type": "thinking",',
      '        "thinking":',
      `          "${SECRETS[0]}",`,
      '        "signature": "sig-1"',
      "      },",
      "      {",
      '        "type": "redacted_thinking",',
      '        "data"',
      `        : "${SECRETS[1]}"`,
      "      },",
      "      {",
      '        "type": "reasoning",',
      '        "text":',
      "",
      `          "${SECRETS[2]}",`,
      '        "summary": [',
      `          "${SECRETS[3]}"`,
      "        ]",
      "      },",
      `      { "type": "thinking", "thinking": "${SECRETS[4]}" },`,
      '      { "type": "text", "text": "visible answer", "data": "visible data" }',
      "    ]",
      "  }",
      "}",
    ];

    it("drops every reasoning payload from the persisted log and keeps the rest", () => {
      const parser = claudeLogParser();
      const persisted = pretty.map((line) => parser.sanitizeLogLine!(line)).join("\n");
      for (const secret of SECRETS) expect(persisted).not.toContain(secret);
      expect(persisted).toContain("visible answer");
      expect(persisted).toContain("visible data");
      expect(persisted).toContain('"signature": "sig-1"');
      expect(persisted.match(/\[thinking omitted from log\]/g)).toHaveLength(5);
      // Later plain text is untouched and coalesced as usual: the structure closed cleanly.
      expect(copiesOf("tail", VERBATIM + 1).map((line) => parser.sanitizeLogLine!(line)).at(-1)).toBe("");
    });

    it("drops every reasoning payload from the fallback diagnostics of a non-zero exit", () => {
      const parser = new ClaudeAdapter().createStreamParser();
      for (const line of pretty) parser.pushLine(line);
      const result = parser.finish(finishInput({ exitCode: 1 }));
      expect(result.ok).toBe(false);
      const serialized = JSON.stringify(result);
      for (const secret of SECRETS) expect(serialized).not.toContain(secret);
      expect(result.error?.message).toContain("visible answer");
    });
  });

  it("never puts reasoning into the error when the stream starts with deltas and exits non-zero before system.init", () => {
    for (const first of [lines.wrapped, lines.bare, lines.start]) {
      const parser = new ClaudeAdapter().createStreamParser();
      parser.pushLine(first);
      parser.pushLine(lines.bare);
      const result = parser.finish(finishInput({ exitCode: 1, stderrTail: "" }));
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(THOUGHT);
      expect(result.error?.message ?? "").not.toContain("thinking_delta");
    }
  });

  it("never puts assistant thinking blocks into the error of a failed run", () => {
    const parser = new ClaudeAdapter().createStreamParser();
    parser.pushLine(lines.block);
    parser.pushLine(lines.redacted);
    const result = parser.finish(finishInput({ exitCode: 1 }));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.error)).not.toContain(THOUGHT);
  });
});

// ---------------------------------------------------------------------------
// B2: Claude log coalescing of identical non-JSON wrapper lines
// ---------------------------------------------------------------------------

describe("Claude log coalescing of repeated non-JSON lines", () => {
  const WRAPPER = "[claude-glm] proxy keepalive";

  it("keeps the first copies verbatim, suppresses later repeats, and writes one summary when the line changes", () => {
    const parser = claudeLogParser();
    const event = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" });
    const input = [...copiesOf(WRAPPER, VERBATIM + 2), "other diagnostic", event, event, "other diagnostic"];
    const suppressed: boolean[] = [];
    const out = input.map((line) => {
      const text = parser.sanitizeLogLine!(line);
      suppressed.push(isSuppressedClaudeLogLine(parser));
      return text;
    });
    expect(out).toEqual([
      ...copiesOf(WRAPPER, VERBATIM), "", "", `${repeatedLinesSummary(2)}\nother diagnostic`, event, event, "other diagnostic",
    ]);
    expect(suppressed).toEqual([...copiesOf("", VERBATIM).map(() => false), true, true, false, false, false, false]);
    expect(CLAUDE_SUPPRESSED_LOG_LINE).toBe("");
    expect(VERBATIM).toBeGreaterThanOrEqual(2);
    expect(repeatedLinesSummary(2)).toBe("[... repeated 2 identical non-JSON line(s) ...]");
    expect(parser.flushLogSummary()).toBeUndefined();
  });

  it("flushes the pending count at stream end exactly once", () => {
    const parser = claudeLogParser();
    for (let index = 0; index < VERBATIM + 4; index += 1) parser.sanitizeLogLine!(WRAPPER);
    expect(parser.flushLogSummary()).toBe(repeatedLinesSummary(4));
    expect(parser.flushLogSummary()).toBeUndefined();
  });

  it("writes a bounded summary every 1000 repeats and keeps the persisted bytes small", () => {
    const parser = claudeLogParser();
    const line = `${WRAPPER} ${"x".repeat(100)}`;
    const total = VERBATIM + 10_000;
    const out = Array.from({ length: total }, () => parser.sanitizeLogLine!(line));
    expect(out.slice(0, VERBATIM)).toEqual(copiesOf(line, VERBATIM));
    expect(out[VERBATIM + 999]).toBe(repeatedLinesSummary(1000));
    expect(out.filter((text) => text !== "")).toEqual([...copiesOf(line, VERBATIM), ...copiesOf(repeatedLinesSummary(1000), 10)]);
    // The runner adds one newline per line; the raw lines would cost about 1.3 MB.
    const persisted = out.reduce((sum, text) => sum + Buffer.byteLength(text) + 1, 0);
    expect(persisted).toBeLessThan(12_000);
    expect(Buffer.byteLength(line) * total).toBeGreaterThan(1_000_000);
  });

  it("flags only a suppressed repeat, never a pretty-printed tool call line scrubbed to nothing", () => {
    const parser = claudeLogParser();
    const pretty = [
      "{", '  "type": "assistant",', '  "message": {', '    "content": [', "      {", '        "type": "tool_use",',
      '        "id": "t1",', '        "name": "Bash",', '        "input": {', '          "command": "cat TOOL-INPUT-SECRET-77"',
      "        }", "      }", "    ]", "  }", "}",
    ];
    const prettyOut = pretty.map((line) => {
      const text = parser.sanitizeLogLine!(line);
      expect(isSuppressedClaudeLogLine(parser)).toBe(false);
      return text;
    });
    // The tool input line is scrubbed to an empty string, which is not a suppressed repeat.
    expect(prettyOut).toContain("");
    expect(prettyOut.join("\n")).not.toContain("TOOL-INPUT-SECRET-77");
    expect(parser.flushLogSummary()).toBeUndefined();

    const flags = copiesOf(WRAPPER, VERBATIM + 3).map((line) => {
      parser.sanitizeLogLine!(line);
      return isSuppressedClaudeLogLine(parser);
    });
    expect(flags).toEqual([...copiesOf("", VERBATIM).map(() => false), true, true, true]);
    expect(parser.flushLogSummary()).toBe(repeatedLinesSummary(3));
    expect(parser.flushLogSummary()).toBeUndefined();
    // Another adapter's parser is never reported as suppressing a line.
    expect(isSuppressedClaudeLogLine(new CodexAdapter().createStreamParser())).toBe(false);
  });

  it("never coalesces JSON events, pretty-printed JSON lines, JSON arrays, or blank lines", () => {
    const parser = claudeLogParser();
    const pretty = ["{", '  "type": "result",', '  "values": [', "    1,", "    1,", "    1", "  ],", '  "result": "ok"', "}"];
    expect(pretty.map((line) => parser.sanitizeLogLine!(line))).toEqual(pretty);
    const array = JSON.stringify([{ type: "system" }]);
    expect([array, array].map((line) => parser.sanitizeLogLine!(line))).toEqual([array, array]);
    expect(["", "", "   ", "   "].map((line) => parser.sanitizeLogLine!(line))).toEqual(["", "", "   ", "   "]);
  });

  it.each([["true"], ["false"], ["null"], ["0"], ["42"], ["-1.5e3"], [" 7 "], ["[]"]])(
    "never coalesces a repeated standalone JSON value %j",
    (value) => {
      const parser = claudeLogParser();
      expect([value, value, value].map((line) => parser.sanitizeLogLine!(line))).toEqual([value, value, value]);
      expect(parser.flushLogSummary()).toBeUndefined();
    },
  );

  it("still coalesces plain text that only starts like a JSON value", () => {
    const parser = claudeLogParser();
    const lines = ["null pointer retry", "42 workers idle", "trying again"].flatMap((line) => copiesOf(line, VERBATIM + 1));
    expect(lines.map((line) => parser.sanitizeLogLine!(line)).filter((line) => line === "")).toHaveLength(3);
  });

  it("still scrubs tool bodies and keeps distinct diagnostic lines verbatim", () => {
    const parser = claudeLogParser();
    const secret = "TOOL-RESULT-SECRET-9911";
    const toolResult = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: secret }] } });
    const scrubbed = [toolResult, toolResult].map((line) => parser.sanitizeLogLine!(line));
    for (const text of scrubbed) {
      expect(text).not.toContain(secret);
      expect(text).toContain("[tool_result omitted from log]");
    }
    const distinct = ["warn: retry 1", "warn: retry 2", "warn: retry 3"];
    expect(distinct.map((line) => parser.sanitizeLogLine!(line))).toEqual(distinct);
  });

  it("leaves the parser's own view of the stream untouched", () => {
    const parser = claudeLogParser();
    for (let index = 0; index < 3; index += 1) {
      parser.sanitizeLogLine!(WRAPPER);
      parser.pushLine(WRAPPER);
    }
    const result = parser.finish(finishInput({ exitCode: 1 }));
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain(WRAPPER);
  });
});

// ---------------------------------------------------------------------------
// M1: coalescing never splits a multi-line secret before the runner redacts it
// ---------------------------------------------------------------------------

describe("Claude log coalescing keeps multi-line secrets whole", () => {
  let root: string;
  let counter = 0;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "orch-p1b-secret-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /**
   * Streams `text` through the runner's own log path (sanitizer, suppressed-line skipping and the end-of-stream summary, then
   * whole-chunk redaction) and returns stdout.log.
   */
  async function persist(text: string, parserSecrets: string[], runnerSecrets: string[], budgetBytes = 1_000_000): Promise<string> {
    counter += 1;
    const jobId = `job-${counter}`;
    const store = new JobStore(join(root, "runs"));
    await store.initialize(jobId);
    const writer = await store.openLog(jobId, "stdout", new LogBudget(budgetBytes));
    const parser = claudeLogParser(parserSecrets);
    const stream = new PassThrough();
    const done = consumeLog(stream, writer, 1_000_000, runnerSecrets, () => undefined, parser.sanitizeLogLine!.bind(parser), undefined, parser);
    stream.end(text);
    await done;
    await writer.close();
    return readFile(join(store.getJobDir(jobId), "stdout.log"), "utf8");
  }

  it("redacts a four-line secret whose two middle lines are identical", async () => {
    const secret = "secret header line\nrepeat me please\nrepeat me please\nsecret footer line";
    const written = await persist(`before\n${secret}\nafter\n`, [secret], [secret]);
    expect(written).toBe("before\n[REDACTED]\nafter\n");
    for (const piece of secret.split("\n")) expect(written).not.toContain(piece);
  });

  it("never coalesces inside PEM armor, even for a secret the parser was not told about", async () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
    const secret = `-----BEGIN PRIVATE KEY-----\n${body}\n${body}\n-----END PRIVATE KEY-----`;
    const written = await persist(`log\n${secret}\ntail\n`, [], [secret]);
    expect(written).toBe("log\n[REDACTED]\ntail\n");
  });

  it("never coalesces identical non-key lines between PEM armor lines", () => {
    const parser = claudeLogParser();
    const lines = ["-----BEGIN OPENSSH PRIVATE KEY-----", "same body text", "same body text", "-----END OPENSSH PRIVATE KEY-----"];
    expect(lines.map((line) => parser.sanitizeLogLine!(line))).toEqual(lines);
    // After the END line coalescing works again.
    expect(copiesOf("after", VERBATIM + 1).map((line) => parser.sanitizeLogLine!(line))).toEqual([...copiesOf("after", VERBATIM), ""]);
  });

  it("never coalesces key-like base64 or hex lines, or lines that hold a recognizable secret", () => {
    const parser = claudeLogParser(["extra-secret-value-123"]);
    for (const line of ["QUJDREVGR0hJSktMTU5PUA==", "0123456789abcdef0123456789abcdef", "token sk-abcdefghijklmnop", "uses extra-secret-value-123 here"]) {
      expect([line, line].map((text) => parser.sanitizeLogLine!(text))).toEqual([line, line]);
    }
  });

  it("never coalesces a line of a multi-line secret taken from the environment", () => {
    vi.stubEnv("P1B_TEST_MULTILINE_VALUE", "env first line\nenv repeated line\nenv repeated line");
    try {
      const parser = claudeLogParser();
      expect(["env repeated line", "env repeated line"].map((line) => parser.sanitizeLogLine!(line)))
        .toEqual(["env repeated line", "env repeated line"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("still coalesces ordinary wrapper lines through the runner's log path, leaving no trace of suppressed lines (M4)", async () => {
    const written = await persist(`${"noise\n".repeat(VERBATIM + 2)}end\n`, ["unrelated secret\nsecond line"], []);
    // A suppressed line and its newline are skipped; the summary follows when the line changes.
    expect(written).toBe(`${"noise\n".repeat(VERBATIM)}${repeatedLinesSummary(2)}\nend\n`);
  });

  it("writes the pending repeat summary at the end of the stream, terminated or not (M4)", async () => {
    await expect(persist("noise\n".repeat(VERBATIM + 3), [], [])).resolves.toBe(`${"noise\n".repeat(VERBATIM)}${repeatedLinesSummary(3)}\n`);
    // The final line has no newline and is itself a suppressed repeat: it is counted, and the summary ends the log.
    await expect(persist(`${"noise\n".repeat(VERBATIM + 2)}noise`, [], [])).resolves.toBe(`${"noise\n".repeat(VERBATIM)}${repeatedLinesSummary(3)}\n`);
    // A different unterminated last line flushes the summary before it and stays unterminated.
    await expect(persist(`${"noise\n".repeat(VERBATIM + 2)}tail`, [], [])).resolves.toBe(`${"noise\n".repeat(VERBATIM)}${repeatedLinesSummary(2)}\ntail`);
    // Nothing suppressed, nothing appended.
    await expect(persist("a\nb\n", [], [])).resolves.toBe("a\nb\n");
  });

  it("never writes the end-of-stream summary past a tight log budget (M4)", async () => {
    const budget = Buffer.byteLength("noise\n".repeat(VERBATIM)) + 12;
    const written = await persist("noise\n".repeat(VERBATIM + 5), [], [], budget);
    expect(written.startsWith("noise\n".repeat(VERBATIM))).toBe(true);
    expect(written).toContain(`log truncated at ${budget} bytes`);
    expect(written).not.toContain(repeatedLinesSummary(5));
    const marker = `\n[... log truncated at ${budget} bytes ...]\n`;
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(budget + Buffer.byteLength(marker));
  });

  describe("secrets registered only process-wide", () => {
    afterEach(() => clearRegisteredSecretValues());

    it("rechecks process-wide secret registration mid-run and flushes any pending repeat summary before emitting verbatim (M1)", async () => {
      const inner = "shared midstream inner line";
      const secret = ["midstream open", inner, inner, "midstream close"].join("\n");
      counter += 1;
      const jobId = `job-${counter}`;
      const store = new JobStore(join(root, "runs"));
      await store.initialize(jobId);
      const writer = await store.openLog(jobId, "stdout", new LogBudget(1_000_000));
      const parser = claudeLogParser([]);
      const stream = new PassThrough();
      const pending = consumeLog(stream, writer, 1_000_000, [], () => undefined, parser.sanitizeLogLine!.bind(parser), undefined, parser);
      // Drive the line past the verbatim limit so repeats are actively being suppressed.
      stream.write(`${inner}\n`.repeat(VERBATIM + 2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Now register a multiline secret containing that same line mid-stream, then feed the SAME repeated line first:
      // the coalescer must recheck safety on that repeat, flush the pending repeat summary, and emit it verbatim.
      registerSecretValues([secret]);
      stream.write(`${inner}\n${secret}\n`);
      stream.end();
      await pending;
      await writer.close();
      const written = await readFile(join(store.getJobDir(jobId), "stdout.log"), "utf8");
      expect(written).toContain(`${repeatedLinesSummary(2)}\n${inner}\n[REDACTED]\n`);
      expect(written).not.toContain("midstream open");
      expect(written).not.toContain("midstream close");
    });

    it("keeps such a secret whole however many identical middle lines it repeats past the verbatim limit (M1)", async () => {
      const secret = ["opening process line", ...copiesOf("same process inner line", VERBATIM + 4), "closing process line"].join("\n");
      registerSecretValues([secret]);
      const written = await persist(`x\n${secret}\ny\n`, [], []);
      expect(written).toBe("x\n[REDACTED]\ny\n");
      expect(written).not.toContain("same process inner line");
    });

    it("redacts a four-line secret with two identical middle lines the parser and the runner were never given", async () => {
      const secret = "process header line\nprocess repeat line\nprocess repeat line\nprocess footer line";
      registerSecretValues([secret]);
      const written = await persist(`before\n${secret}\nafter\n`, [], []);
      expect(written).toBe("before\n[REDACTED]\nafter\n");
      for (const piece of secret.split("\n")) expect(written).not.toContain(piece);
    });

    it("keeps such a secret whole while it repeats a line up to the verbatim limit", async () => {
      const secret = ["opening line", ...copiesOf("same inner line", VERBATIM), "closing line"].join("\n");
      registerSecretValues([secret]);
      const written = await persist(`x\n${secret}\ny\n`, [], []);
      expect(written).toBe("x\n[REDACTED]\ny\n");
    });
  });
});

// ---------------------------------------------------------------------------
// B2: Claude write-mode Edit/Write hint
// ---------------------------------------------------------------------------

describe("Claude write-mode Edit/Write hint", () => {
  let root: string;
  let counter = 0;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "orch-p1b-claude-"));
    mkdirSync(join(root, "home", ".claude"), { recursive: true });
    mkdirSync(join(root, "cwd"), { recursive: true });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function input(mode: RunMode, systemContext?: string, extraArgs: string[] = [], prompt = "Fix the bug in src/a.ts."): BuildInvocationInput {
    counter += 1;
    const jobDir = join(root, `job-${counter}`);
    mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    const home = join(root, "home");
    return {
      harnessId: "claude",
      harness: { driver: "claude", display_name: "claude", binary: process.execPath, enabled: true, extra_args: extraArgs },
      modelId: "test",
      model: {
        display_name: "Test", harness: "claude", cli_model: "demo", tier: "standard", efforts: ["medium", "high"],
        default_effort: "medium", cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [],
        weaknesses: [], best_for: [], avoid_for: [], checked_at: "2026-11-25", enabled: true,
      },
      effort: "high", mode, prompt, cwd: join(root, "cwd"), jobDir, isGitRepo: true,
      inheritMcp: false,
      ...(systemContext !== undefined ? { systemContext } : {}),
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
    };
  }

  const adapter = () => new ClaudeAdapter({ managedMcpPath: join(root, "no-managed-mcp.json") });

  it("is one concise line that names the native tools and the shell edits to avoid", () => {
    expect(CLAUDE_WRITE_EDIT_HINT).not.toContain("\n");
    expect(CLAUDE_WRITE_EDIT_HINT.length).toBeLessThan(160);
    for (const word of ["Edit", "Write", "sed", "python3"]) expect(CLAUDE_WRITE_EDIT_HINT).toContain(word);
  });

  it("appends the hint to a write run's prompt and leaves argv and the system prompt as configured", async () => {
    const bare = await adapter().buildInvocation(input("write"));
    expect(bare.stdin).toBe(`Fix the bug in src/a.ts.\n\n${CLAUDE_WRITE_EDIT_HINT}`);
    expect(bare.args).not.toContain("--append-system-prompt-file");
    expect(bare.args.join(" ")).not.toContain(CLAUDE_WRITE_EDIT_HINT);

    const withContext = input("write", "only this");
    const contextual = await adapter().buildInvocation(withContext);
    expect(contextual.stdin.endsWith(CLAUDE_WRITE_EDIT_HINT)).toBe(true);
    expect(readFileSync(join(withContext.jobDir, "claude-system.txt"), "utf8")).toBe("only this");
  });

  it("never adds the hint to a readonly run", async () => {
    const readonly = await adapter().buildInvocation(input("readonly"));
    expect(readonly.stdin).toBe("Fix the bug in src/a.ts.");
  });

  it.each([[["--input-format", "stream-json"]], [["--input-format=stream-json"]], [["--input-format", "text", "--input-format", "stream-json"]]])(
    "keeps structured stdin valid JSON lines under %j",
    async (extraArgs) => {
      const prompt = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Fix the bug." }] } });
      const invocation = await adapter().buildInvocation(input("write", undefined, extraArgs, prompt));
      expect(invocation.args).toEqual(expect.arrayContaining(extraArgs));
      expect(invocation.stdin).toBe(prompt);
      for (const line of invocation.stdin.split("\n").filter((text) => text.trim() !== "")) expect(() => JSON.parse(line)).not.toThrow();
      expect(invocation.stdin).not.toContain(CLAUDE_WRITE_EDIT_HINT);
    },
  );

  it("stops reading --input-format at the -- option terminator", async () => {
    const prompt = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Fix the bug." }] } });
    const invocation = await adapter().buildInvocation(
      input("write", undefined, ["--input-format", "stream-json", "--", "--input-format=text"], prompt),
    );
    expect(invocation.stdin).toBe(prompt);
    const plain = await adapter().buildInvocation(input("write", undefined, ["--", "--input-format", "stream-json"]));
    expect(plain.stdin.endsWith(CLAUDE_WRITE_EDIT_HINT)).toBe(true);
  });

  it("never reads another option's value as --input-format (M6)", async () => {
    const prompt = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Fix the bug." }] } });
    for (const extraArgs of [
      ["--input-format", "stream-json", "--name", "--input-format=text"],
      ["--input-format", "stream-json", "-n", "--input-format=text"],
      ["--input-format", "stream-json", "--debug-file", "--input-format=text"],
      // (Not --fallback-model: a fallback model other than the admitted one is refused as a route change before this parser matters.)
      ["--input-format", "stream-json", "--json-schema", "--input-format", "text"],
      ["--input-format", "stream-json", "--betas", "--input-format=text", "beta-two"],
    ]) {
      const invocation = await adapter().buildInvocation(input("write", undefined, extraArgs, prompt));
      expect(invocation.stdin).toBe(prompt);
    }
    // Optional-value flags (-r, --resume, --from-pr, -w, --worktree) must NOT swallow a following --input-format flag
    // when given without a value, and still recognize --input-format after an explicit value.
    for (const flag of ["-r", "--resume", "--from-pr", "-w", "--worktree"]) {
      const bare = await adapter().buildInvocation(input("write", undefined, [flag, "--input-format", "stream-json"], prompt));
      expect(bare.stdin, `${flag} without value`).toBe(prompt);
      const valued = await adapter().buildInvocation(input("write", undefined, [flag, "sess-1", "--input-format", "stream-json"], prompt));
      expect(valued.stdin, `${flag} with value`).toBe(prompt);
    }
    // A real later --input-format after a value-taking option still counts.
    const plain = await adapter().buildInvocation(input("write", undefined, ["--input-format", "stream-json", "--name", "job", "--input-format=text"]));
    expect(plain.stdin.endsWith(CLAUDE_WRITE_EDIT_HINT)).toBe(true);
  });

  it("keeps the hint when the last --input-format is plain text", async () => {
    const invocation = await adapter().buildInvocation(input("write", undefined, ["--input-format", "stream-json", "--input-format=text"]));
    expect(invocation.stdin.endsWith(CLAUDE_WRITE_EDIT_HINT)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B3: Codex config notice registry, refusal dedupe, doctor wording
// ---------------------------------------------------------------------------

const DEPRECATION_NOTICE =
  "`[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools " +
  "even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.";
const SHORT_DEPRECATION_NOTICE = "[features].multi_agent is deprecated. It still controls the V1 fallback.";
const CYBER_REFUSAL =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. " +
  "Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier.";

function codexRun(lines: unknown[], input: Partial<FinishParseInput> = {}) {
  const parser = new CodexAdapter().createStreamParser();
  for (const line of lines) parser.pushLine(JSON.stringify(line));
  return parser.finish(finishInput(input));
}

const healthyWith = (notice: string) => [
  { type: "thread.started", thread_id: "t1" },
  { type: "item.completed", item: { id: "item_0", type: "error", message: notice } },
  { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
  { type: "turn.completed" },
];
const healthyWithNotice = healthyWith(DEPRECATION_NOTICE);

describe("Codex config notice registry", () => {
  let root: string;
  beforeEach(() => {
    resetCodexConfigNotices();
    root = mkdtempSync(join(tmpdir(), "orch-p1b-codex-"));
    vi.stubEnv("CODEX_HOME", join(root, "codex-a"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetCodexConfigNotices();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the known notice out of every job's warnings, job #1 included, and counts every job in the health view", () => {
    for (let job = 0; job < 5; job += 1) {
      const result = codexRun(healthyWithNotice);
      expect(result.ok).toBe(true);
      expect(result.warnings).toBeUndefined();
    }
    const health = codexConfigNoticeHealth();
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({
      id: CODEX_MULTI_AGENT_NOTICE_ID, fingerprint: `config:${join(root, "codex-a", "config.toml")}`, occurrences: 5,
    });
    expect(health[0].notice).not.toContain("`");
  });

  it("never warns about the notice on a failed job either", () => {
    const result = codexRun([
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "turn.failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests" } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("RATE_LIMITED");
    expect(result.warnings?.join("\n") ?? "").not.toContain("multi_agent");
  });

  it("counts the short and the long printing under one identity, keeping the longer text", () => {
    expect(codexConfigNoticeId(SHORT_DEPRECATION_NOTICE)).toBe(CODEX_MULTI_AGENT_NOTICE_ID);
    expect(codexConfigNoticeId(DEPRECATION_NOTICE)).toBe(CODEX_MULTI_AGENT_NOTICE_ID);
    expect(codexConfigNoticeId("`[features].something_else` is deprecated.")).toBeUndefined();

    expect(codexRun(healthyWith(SHORT_DEPRECATION_NOTICE)).warnings).toBeUndefined();
    expect(codexRun(healthyWith(DEPRECATION_NOTICE)).warnings).toBeUndefined();
    // One job printing both forms counts once.
    expect(codexRun([{ type: "error", message: SHORT_DEPRECATION_NOTICE }, ...healthyWithNotice]).warnings).toBeUndefined();
    const health = codexConfigNoticeHealth();
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({ id: CODEX_MULTI_AGENT_NOTICE_ID, occurrences: 3 });
    expect(health[0].notice).toContain("[agents].enabled = false disables subagent tools");
  });

  it("counts a notice printed several times by one job once", () => {
    const result = codexRun([
      { type: "error", message: DEPRECATION_NOTICE },
      { type: "error", message: DEPRECATION_NOTICE },
      ...healthyWithNotice,
    ]);
    expect(result.warnings).toBeUndefined();
    expect(codexConfigNoticeHealth()[0].occurrences).toBe(1);
  });

  it("keeps a separate entry per Codex config", () => {
    codexRun(healthyWithNotice);
    vi.stubEnv("CODEX_HOME", join(root, "codex-b"));
    codexRun(healthyWithNotice);
    codexRun(healthyWithNotice);
    expect(codexConfigNoticeHealth().map((entry) => entry.occurrences)).toEqual([1, 2]);
  });

  it("attributes a notice to each job's own Codex config from the options the runner passes, never the server's env (M9)", () => {
    const run = (options: { env?: NodeJS.ProcessEnv; configPath?: string }) => {
      const parser = new CodexAdapter().createStreamParser(options);
      for (const line of healthyWithNotice) parser.pushLine(JSON.stringify(line));
      return parser.finish(finishInput());
    };
    run({ env: { CODEX_HOME: join(root, "job-a") } });
    run({ env: { CODEX_HOME: join(root, "job-b") } });
    run({ env: { CODEX_HOME: join(root, "job-b") } });
    run({ env: { HOME: join(root, "home-c") } });
    run({ env: { USERPROFILE: join(root, "home-d") } });
    run({ env: { CODEX_HOME: join(root, "ignored") }, configPath: join(root, "explicit.toml") });
    expect(codexConfigNoticeHealth().map((entry) => [entry.fingerprint, entry.occurrences])).toEqual([
      [`config:${join(root, "job-a", "config.toml")}`, 1],
      [`config:${join(root, "job-b", "config.toml")}`, 2],
      [`config:${join(root, "home-c", ".codex", "config.toml")}`, 1],
      [`config:${join(root, "home-d", ".codex", "config.toml")}`, 1],
      [`config:${join(root, "explicit.toml")}`, 1],
    ]);
  });

  it("keeps the registry bounded and resettable", () => {
    for (let index = 0; index < 40; index += 1) {
      vi.stubEnv("CODEX_HOME", join(root, `codex-${index}`));
      codexRun(healthyWithNotice);
    }
    const health = codexConfigNoticeHealth();
    expect(health.length).toBeLessThanOrEqual(16);
    expect(health.at(-1)?.fingerprint).toBe(`config:${join(root, "codex-39", "config.toml")}`);
    health[0].occurrences = 999;
    expect(codexConfigNoticeHealth()[0].occurrences).toBe(1);
    resetCodexConfigNotices();
    expect(codexConfigNoticeHealth()).toEqual([]);
  });

  it("keeps unknown config-like notices visible on every job", () => {
    const unknown = "`[features].something_else` is deprecated.";
    for (let job = 0; job < 2; job += 1) {
      const result = codexRun([
        { type: "error", message: unknown },
        { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
        { type: "turn.completed" },
      ]);
      expect(result.warnings?.join("\n")).toContain("recovered after transient error(s)");
      expect(result.warnings?.join("\n")).toContain("something_else");
    }
    expect(codexConfigNoticeHealth()).toEqual([]);
  });

  it("derives the fingerprint from CODEX_HOME and shows in-process notices as doctor hints", () => {
    expect(codexConfigNoticeFingerprint({ CODEX_HOME: "/x/codex" })).toBe(`config:${join("/x/codex", "config.toml")}`);
    expect(codexConfigNoticeHints([])).toEqual([]);
    codexRun(healthyWithNotice);
    codexRun(healthyWithNotice);
    const [hint, ...rest] = codexConfigNoticeHints();
    expect(rest).toEqual([]);
    expect(hint).toContain("in 2 job(s)");
    expect(hint).toContain(join(root, "codex-a", "config.toml"));
    expect(hint).toContain("[features].multi_agent is deprecated");
  });
});

describe("doctor reads the Codex config itself and merges in-process notices", () => {
  let root: string;
  let home: string;
  const codexHarness: HarnessConfig = { driver: "codex", display_name: "codex", binary: "codex", enabled: true };
  const harnesses = [{ harness: "codex", driver: "codex", version: "0.172.0" }];

  beforeEach(() => {
    resetCodexConfigNotices();
    clearCliLimitsCache();
    root = mkdtempSync(join(tmpdir(), "orch-p1b-doctor-"));
    home = join(root, "home");
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(root, "project"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetCodexConfigNotices();
    clearCliLimitsCache();
    rmSync(root, { recursive: true, force: true });
  });

  async function limitsFor(configText: string) {
    writeFileSync(join(home, ".codex", "config.toml"), configText);
    clearCliLimitsCache();
    return discoverCliLimits("codex", codexHarness, {
      env: {}, home, cwd: join(root, "project"), platform: "linux", cacheTtlMs: 0, systemRoot: join(root, "system"),
    });
  }

  it("reports the deprecated key from the config file with no job run in this process", async () => {
    const limits = await limitsFor("[features]\nmulti_agent = false\n");
    expect(codexConfigNoticeHealth()).toEqual([]);
    const hints = codexDoctorHints(harnesses, { codex: limits });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("[features].multi_agent");
    expect(hints[0]).toContain(join(home, ".codex", "config.toml"));
  });

  it("does not repeat an in-process notice about a config file the migration hint already covers", async () => {
    const limits = await limitsFor("[features]\nmulti_agent = false\n");
    vi.stubEnv("CODEX_HOME", join(home, ".codex"));
    codexRun(healthyWithNotice);
    expect(codexConfigNoticeHealth()).toHaveLength(1);
    const hints = codexDoctorHints(harnesses, { codex: limits });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("Replace it with `[agents]`");
  });

  it("adds an in-process notice the config file does not explain", async () => {
    const limits = await limitsFor("[agents]\nenabled = true\n");
    vi.stubEnv("CODEX_HOME", join(root, "other-codex"));
    codexRun(healthyWithNotice);
    const hints = codexDoctorHints(harnesses, { codex: limits });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("Codex printed a config notice in 1 job(s)");
    expect(hints[0]).toContain(join(root, "other-codex", "config.toml"));
    expect(codexDoctorHints(harnesses, { codex: limits }, [])).toEqual([]);
  });
});

describe("Codex CONTENT_REFUSAL transient dedupe", () => {
  beforeEach(() => resetCodexConfigNotices());

  it("does not repeat the terminal cyber refusal as an earlier transient warning", () => {
    const result = codexRun([
      { type: "error", message: CYBER_REFUSAL },
      { type: "turn.failed", error: { message: CYBER_REFUSAL } },
    ], { exitCode: 1 });
    expect(result.error).toMatchObject({ code: "CONTENT_REFUSAL", retryable: false });
    expect(result.error?.details).toMatchObject({ refusal_kind: "cybersecurity" });
    expect(result.warnings?.join("\n") ?? "").not.toContain("earlier transient");
  });

  it("treats a transient copy of the cyber flag that the terminal message wraps as the same refusal", () => {
    const result = codexRun([
      { type: "error", message: "  THIS content was flagged for possible\ncybersecurity risk.  " },
      { type: "turn.failed", error: { message: `stream error: ${CYBER_REFUSAL}` } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("CONTENT_REFUSAL");
    expect(result.warnings?.join("\n") ?? "").not.toContain("earlier transient");
  });

  it("keeps unrelated transient errors next to the terminal refusal", () => {
    const result = codexRun([
      { type: "error", message: "stream disconnected, reconnecting 1/5" },
      { type: "item.completed", item: { id: "e1", type: "error", message: CYBER_REFUSAL } },
      { type: "turn.failed", error: { message: CYBER_REFUSAL } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("CONTENT_REFUSAL");
    const warning = result.warnings?.find((text) => text.includes("earlier transient")) ?? "";
    expect(warning).toContain("stream disconnected");
    expect(warning).not.toContain("cybersecurity");
  });

  it("keeps a transient refusal when the job recovered or failed for another reason", () => {
    const recovered = codexRun([
      { type: "error", message: CYBER_REFUSAL },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "done" } },
      { type: "turn.completed" },
    ]);
    expect(recovered.ok).toBe(true);
    expect(recovered.warnings?.join("\n")).toMatch(/recovered after transient error\(s\):.*cybersecurity/);

    const rateLimited = codexRun([
      { type: "error", message: CYBER_REFUSAL },
      { type: "turn.failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests" } },
    ], { exitCode: 1 });
    expect(rateLimited.error?.code).toBe("RATE_LIMITED");
    expect(rateLimited.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*cybersecurity/);
  });

  it("keeps a transient refusal of a different kind than the terminal one", () => {
    const result = codexRun([
      { type: "error", message: CYBER_REFUSAL },
      { type: "turn.failed", error: { message: "request blocked by safety policy" } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("CONTENT_REFUSAL");
    expect(result.error?.details).toMatchObject({ refusal_kind: "content_policy" });
    expect(result.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*cybersecurity/);
  });

  it("never collapses a refusal into a terminal one that only shares a word prefix (rule 1 vs rule 10)", () => {
    const result = codexRun([
      { type: "error", message: "request blocked by safety policy rule 1" },
      { type: "turn.failed", error: { message: "request blocked by safety policy rule 10" } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("CONTENT_REFUSAL");
    expect(result.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*rule 1(?!0)/);

    const echo = codexRun([
      { type: "error", message: "Request blocked by safety policy rule 10." },
      { type: "turn.failed", error: { message: "stream error: request blocked by safety policy rule 10" } },
    ], { exitCode: 1 });
    expect(echo.warnings?.join("\n") ?? "").not.toContain("earlier transient");
  });

  it("keeps the sign of a number in a refusal, so rule -1 and rule 1 stay different (M10)", () => {
    const result = codexRun([
      { type: "error", message: "request blocked by safety policy rule -1" },
      { type: "turn.failed", error: { message: "request blocked by safety policy rule 1" } },
    ], { exitCode: 1 });
    expect(result.error?.code).toBe("CONTENT_REFUSAL");
    expect(result.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*rule -1/);
    // The same signed number is still the same refusal, whatever punctuation surrounds it.
    const echo = codexRun([
      { type: "error", message: "Request blocked by safety policy rule (-1)." },
      { type: "turn.failed", error: { message: "request blocked by safety policy rule −1" } },
    ], { exitCode: 1 });
    expect(echo.warnings?.join("\n") ?? "").not.toContain("earlier transient");
  });

  it("uses stderr for dedupe only when stderr supplied the refusal classification (M10)", () => {
    const result = codexRun([
      { type: "error", message: "request blocked by safety policy rule alpha" },
      { type: "turn.failed", error: { message: "request blocked by safety policy rule beta" } },
    ], { exitCode: 1, stderrTail: "request blocked by safety policy rule alpha\n" });
    expect(result.error?.code).toBe("CONTENT_REFUSAL");
    expect(result.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*rule alpha/);
  });

  it("collapses a transient refusal into the stderr refusal that classified a generic turn.failed", () => {
    const result = codexRun([
      { type: "error", message: CYBER_REFUSAL },
      { type: "turn.failed", error: { message: "turn failed" } },
    ], { exitCode: 1, stderrTail: `2026-12-06T09:00:00Z ERROR codex_core: ${CYBER_REFUSAL}\n` });
    expect(result.error).toMatchObject({ code: "CONTENT_REFUSAL", details: { refusal_kind: "cybersecurity" } });
    expect(result.warnings?.join("\n") ?? "").not.toContain("earlier transient");

    // A different transient refusal still stays next to the stderr one.
    const other = codexRun([
      { type: "error", message: "content was flagged by our usage filter (attempt 1)" },
      { type: "turn.failed", error: { message: "turn failed" } },
    ], { exitCode: 1, stderrTail: CYBER_REFUSAL });
    expect(other.error?.code).toBe("CONTENT_REFUSAL");
    expect(other.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*usage filter/);

    // Without refusal evidence on stderr the generic turn.failed keeps the transient refusal as context.
    const generic = codexRun([
      { type: "error", message: CYBER_REFUSAL },
      { type: "turn.failed", error: { message: "turn failed" } },
    ], { exitCode: 1, stderrTail: "" });
    expect(generic.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*cybersecurity/);
  });

  it("keeps a transient refusal of the same kind with a different message", () => {
    const contentPolicy = codexRun([
      { type: "error", message: "content was flagged by our usage filter (attempt 1)" },
      { type: "turn.failed", error: { message: "request blocked by safety policy" } },
    ], { exitCode: 1 });
    expect(contentPolicy.error).toMatchObject({ code: "CONTENT_REFUSAL" });
    expect(contentPolicy.error?.details).toMatchObject({ refusal_kind: "content_policy" });
    expect(contentPolicy.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*usage filter/);

    const cyber = codexRun([
      { type: "error", message: "stop_reason=refusal: cybersecurity classifier, region eu-1" },
      { type: "turn.failed", error: { message: CYBER_REFUSAL } },
    ], { exitCode: 1 });
    expect(cyber.error?.details).toMatchObject({ refusal_kind: "cybersecurity" });
    expect(cyber.warnings?.join("\n")).toMatch(/earlier transient error\(s\):.*region eu-1/);
  });
});

describe("doctor wording of the per-job Codex subagent off-switch", () => {
  const limits = (keys: string[]) => ({
    ...emptyCliLimits("codex"), deprecated_keys: ["features.multi_agent"], discovered_keys: keys, config_files: ["/home/u/.codex/config.toml"],
  });
  const hintFor = (version: string | undefined) =>
    codexMigrationHints([{ harness: "codex", driver: "codex", version }], { codex: limits(["features.multi_agent"]) })[0];

  it("says the off-switch is passed only for off or depth 0, never for a cli_limit depth above 0", () => {
    for (const [version, flag] of [["0.172.0", "-c agents.enabled=false"], ["0.150.2", "-c features.multi_agent=false"]] as const) {
      const hint = hintFor(version);
      expect(hint).toContain(flag);
      expect(hint).toContain("only when native subagents are switched off for it");
      expect(hint).toContain("`native_subagents = \"off\"` or a subagent depth of 0");
      expect(hint).toContain("never for a `cli_limit` run with a depth above 0");
      expect(hint).not.toMatch(/per-job runs (?:already )?use/);
    }
  });

  it("matches what nativeSubagentArgs actually passes", () => {
    expect(nativeSubagentArgs({ policy: "off", maxDepth: 3 }, "0.172.0")).toEqual(["-c", "agents.enabled=false"]);
    expect(nativeSubagentArgs({ policy: "cli_limit", maxDepth: 0 }, "0.172.0")).toEqual(["-c", "agents.enabled=false"]);
    expect(nativeSubagentArgs({ policy: "cli_limit", maxDepth: 2 }, "0.172.0")).toEqual([]);
    expect(nativeSubagentArgs({ policy: "off", maxDepth: 0 }, "0.150.2")).toEqual(["-c", "features.multi_agent=false"]);
  });
});

// ---------------------------------------------------------------------------
// B4: role aliases
// ---------------------------------------------------------------------------

describe("canonical role aliases", () => {
  it.each([
    ["bugfix", "debugging", "write", "author"],
    ["code_review", "review", "readonly", "review"],
    ["review_strict", "review", "readonly", "review"],
    ["investigation", "root_cause", "readonly", "analysis"],
  ] as const)("%s resolves to %s (%s, %s)", (alias, role, mode, category) => {
    expect(resolveRoleId(alias)).toBe(role);
    expect(resolveRoleId(`  ${alias.toUpperCase()} `)).toBe(role);
    expect(defaultModeForRole(alias)).toBe(mode);
    expect(getRoleDefinition(alias)).toBe(getRoleDefinition(role));
    expect(getRoleDefinition(alias)?.category).toBe(category);
    expect(preferredTierForRole(alias)).toBe(preferredTierForRole(role));
    expect(keywordsForRole(alias).map(String)).toEqual(keywordsForRole(role).map(String));
  });

  it("gives review aliases the review role's complexity exemption", () => {
    for (const alias of ["code_review", "review_strict"]) expect(COMPLEXITY_EXEMPT_ROLES.has(resolveRoleId(alias))).toBe(true);
    expect(COMPLEXITY_EXEMPT_ROLES.has(resolveRoleId("bugfix"))).toBe(false);
  });

  it.each([
    ["planning", "architecture"], ["backend", "implementation"], ["refactoring", "deep_refactor"], ["migration", "deep_refactor"],
    ["docs", "writing"], ["triage", "quick"], ["sql_data", "data_sql"], ["data_analysis", "data_sql"], ["security_review", "security"],
    ["spec_compliance", "spec_review"], ["blind_judge", "judge"], ["test_implementation", "testing"], ["devops_terminal", "devops"],
    ["ops_diagnosis", "devops"], ["release_validation", "review"], ["coherence", "second_opinion"], ["synthesis", "second_opinion"],
  ])("keeps the existing alias %s -> %s", (alias, role) => {
    expect(resolveRoleId(alias)).toBe(role);
  });

  it("keeps canonical roles and unknown task types as they are", () => {
    for (const role of ["review", "debugging", "root_cause", "writing", "implementation"]) expect(resolveRoleId(role)).toBe(role);
    expect(resolveRoleId("not_a_role")).toBe("not_a_role");
    expect(getRoleDefinition("not_a_role")).toBeUndefined();
    expect(defaultModeForRole("not_a_role")).toBe("readonly");
  });
});

// ---------------------------------------------------------------------------
// B5: SKILL.md soft-timeout extension wording
// ---------------------------------------------------------------------------

describe("SKILL.md soft-timeout extension wording", () => {
  const skill = readFileSync(fileURLToPath(new URL("../../skills/orchestrate/SKILL.md", import.meta.url)), "utf8").replace(/\s+/g, " ");

  it("separates readonly semantic progress from progress-gated write extensions", () => {
    expect(skill).toContain("a `readonly` streaming job extends while it keeps making semantic progress (text, tool calls, reasoning) within `activity_window_sec`");
    expect(skill).toContain("A `write` job extends only after a verified file edit or new artifact in its checkout within `max(activity_window_sec, timeout_extension_sec)`");
    expect(skill).toContain("write progress the server checks in the checkout while the job streams");
    expect(skill).toContain("at most `max_extensions` (default 2) times");
    expect(skill).toContain("bare stdout, CPU, or reasoning never extends it");
    expect(skill).toContain("an unresolved high-confidence repeated-tool stall or an open polling-call wait exceeding 120 s without file progress vetoes the extension, also under the default `stuck_detection = \"warn\"`");
    expect(skill).not.toContain("keeps producing real output or CPU activity gets its soft deadline extended");
  });

  it("keeps the surrounding timeout guidance intact", () => {
    expect(skill).toContain("Timeouts: **omit `timeout_sec`.**");
    expect(skill).toContain("up to the hard cap of 3600 s (`max_timeout_sec`)");
    expect(skill).toContain("A streaming job with no activity for `idle_timeout_sec` (default 900 s; 0 disables) is stopped early as idle.");
    expect(skill).toContain("Pass `strict_timeout: true` only when a hard, exact wall-clock limit is truly required: it disables extension.");
    expect(skill).toContain("`agrmcp wait` defaults to 1800 s with a 7200 s maximum.");
  });
});
