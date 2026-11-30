/**
 * Removes sensitive tool payloads from Claude's JSON / stream-json output before it reaches stdout.log or fallback
 * diagnostics: `permission_denials[].tool_input`, `assistant` `tool_use.input`, `user` `tool_result.content`, and
 * `tool_use_result`. Both single-line JSON events and pretty-printed multi-line JSON (including line breaks between a
 * key and `:`) are handled, and excessively deep subtrees fail closed.
 */

const MAX_SCRUB_DEPTH = 32;

type Json = Record<string, unknown>;

export interface ClaudeScrubMarkers {
  toolInput: string;
  toolResult: string;
}

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Scrubs sensitive tool payloads from a parsed Claude JSON value (single event, final result object, or array of
 * events). Subtrees deeper than `MAX_SCRUB_DEPTH` fail closed and are replaced with the marker instead of left verbatim.
 */
export function scrubParsedClaudePayload(
  value: unknown,
  markers: ClaudeScrubMarkers,
): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (node: unknown, depth: number): unknown => {
    if (Array.isArray(node)) {
      if (depth > MAX_SCRUB_DEPTH) {
        changed = true;
        return markers.toolInput;
      }
      return node.map((item) => walk(item, depth + 1));
    }
    if (!isPlainObject(node)) return node;
    if (depth > MAX_SCRUB_DEPTH) {
      changed = true;
      return markers.toolInput;
    }
    if (node.type === "tool_result" && "content" in node) {
      changed = true;
      return {
        type: "tool_result",
        ...(node.tool_use_id !== undefined ? { tool_use_id: node.tool_use_id } : {}),
        ...(node.is_error !== undefined ? { is_error: node.is_error } : {}),
        content: markers.toolResult,
      };
    }
    const isUser = node.type === "user";
    const isToolUse = node.type === "tool_use";
    const out: Json = {};
    for (const [key, child] of Object.entries(node)) {
      if (isUser && key === "tool_use_result") {
        // `tool_use_result` mirrors the tool_result body at the user event top level; omit it cleanly.
        changed = true;
        continue;
      }
      if (!isUser && key === "tool_use_result") {
        changed = true;
        out[key] = markers.toolResult;
        continue;
      }
      if (isToolUse && key === "input") {
        changed = true;
        out[key] = markers.toolInput;
        continue;
      }
      if (key === "permission_denials" && Array.isArray(child)) {
        out[key] = child.map((denial) => {
          if (!isPlainObject(denial)) return walk(denial, depth + 1);
          const nextDenial: Json = {};
          for (const [denialKey, denialVal] of Object.entries(denial)) {
            if (denialKey === "tool_input") {
              changed = true;
              nextDenial[denialKey] = markers.toolInput;
            } else {
              nextDenial[denialKey] = walk(denialVal, depth + 1);
            }
          }
          return nextDenial;
        });
        continue;
      }
      out[key] = walk(child, depth + 1);
    }
    return out;
  };
  const result = walk(value, 0);
  return { value: result, changed };
}

/** Replaces `tool_input` in each denial of a parsed value; kept for callers that only need denial scrubbing. */
export function scrubParsedDenials(value: unknown, marker: string): { value: unknown; changed: boolean } {
  return scrubParsedClaudePayload(value, { toolInput: marker, toolResult: marker });
}

interface ContainerFrame {
  kind: "object" | "array";
  /** Inside an object: true before a property key (right after `{` or `,`). */
  expectingKey: boolean;
  /** Unquoted property name last seen before `:`. */
  lastKey?: string;
  /** Inside a `permission_denials` array (inherited down the subtree). */
  inDenials: boolean;
  /** True for a `content` array inside an object (Claude `message.content[]`). */
  isMessageContentArray: boolean;
  /** True for an object element directly inside `message.content[]` (a content block). */
  isContentBlock: boolean;
}

type SkipState =
  | { kind: "none" }
  | { kind: "awaiting" }
  | { kind: "container"; depth: number; inString: boolean; escaped: boolean }
  | { kind: "string"; escaped: boolean }
  | { kind: "scalar" };

/**
 * Stateful line-by-line JSON scrubber for pretty-printed or truncated multi-line Claude output where no single line
 * parses on its own. Tracks JSON structure across arbitrary line breaks (including newlines between a key and `:`),
 * drops sensitive values (`permission_denials[].tool_input`, `tool_use.input`, `tool_result.content`, `tool_use_result`),
 * and fails closed when nesting exceeds `MAX_SCRUB_DEPTH`.
 */
export class DenialInputScrubber {
  private readonly stack: ContainerFrame[] = [];
  private skip: SkipState = { kind: "none" };
  /** True while scanning an emitted JSON string token that was split across a line boundary (malformed input). */
  private inEmittedString = false;
  private escapedInEmittedString = false;

  /** True when the scrubber is actively consuming a multi-line skipped value. */
  get skippingValue(): boolean {
    return this.skip.kind !== "none";
  }

  /** True when multi-line JSON state is open (either skipping a value or inside an unclosed container). */
  get active(): boolean {
    return this.skip.kind !== "none" || this.stack.length > 0 || this.inEmittedString;
  }

  reset(): void {
    this.stack.length = 0;
    this.skip = { kind: "none" };
    this.inEmittedString = false;
    this.escapedInEmittedString = false;
  }

  scrub(line: string, markerOrMarkers: string | ClaudeScrubMarkers): string {
    const markers: ClaudeScrubMarkers = typeof markerOrMarkers === "string"
      ? { toolInput: markerOrMarkers, toolResult: markerOrMarkers }
      : markerOrMarkers;
    let out = "";
    let index = 0;

    while (index < line.length) {
      if (this.skip.kind !== "none") {
        index = this.consumeSkipped(line, index);
        continue;
      }

      const char = line[index];
      if (this.inEmittedString) {
        out += char;
        index += 1;
        if (this.escapedInEmittedString) this.escapedInEmittedString = false;
        else if (char === "\\") this.escapedInEmittedString = true;
        else if (char === '"') this.inEmittedString = false;
        continue;
      }

      if (char === '"') {
        const { token, nextIndex, closed } = this.readStringToken(line, index);
        out += token;
        index = nextIndex;
        if (!closed) {
          this.inEmittedString = true;
          this.escapedInEmittedString = false;
          continue;
        }
        const top = this.stack[this.stack.length - 1];
        if (top && top.kind === "object" && top.expectingKey) {
          top.lastKey = unquoteSimpleKey(token);
          top.expectingKey = false;
        }
        continue;
      }

      if (char === ":") {
        out += char;
        index += 1;
        const top = this.stack[this.stack.length - 1];
        if (top && top.kind === "object" && top.lastKey !== undefined) {
          const replacement = this.markerForKey(top, top.lastKey, markers);
          if (replacement !== undefined) {
            // Preserve a single space after `:` if the original had horizontal whitespace right after `:`.
            const afterSpace = index < line.length && (line[index] === " " || line[index] === "\t") ? " " : "";
            out += afterSpace + JSON.stringify(replacement);
            this.skip = { kind: "awaiting" };
            top.lastKey = undefined;
          }
        }
        continue;
      }

      if (char === "{") {
        const top = this.stack[this.stack.length - 1];
        if (this.stack.length >= MAX_SCRUB_DEPTH) {
          // Fail closed on overly deep containers so sensitive keys buried past the depth limit cannot leak.
          out += JSON.stringify(markers.toolInput);
          this.skip = { kind: "container", depth: 1, inString: false, escaped: false };
          index += 1;
          continue;
        }
        const isContentBlock = Boolean(top && top.kind === "array" && top.isMessageContentArray);
        this.stack.push({
          kind: "object",
          expectingKey: true,
          inDenials: Boolean(top?.inDenials),
          isMessageContentArray: false,
          isContentBlock,
        });
        out += char;
        index += 1;
        continue;
      }

      if (char === "[") {
        const top = this.stack[this.stack.length - 1];
        if (this.stack.length >= MAX_SCRUB_DEPTH) {
          out += JSON.stringify(markers.toolInput);
          this.skip = { kind: "container", depth: 1, inString: false, escaped: false };
          index += 1;
          continue;
        }
        const inDenials = Boolean(top?.inDenials) || Boolean(top?.kind === "object" && top.lastKey === "permission_denials");
        const isMessageContentArray = Boolean(top?.kind === "object" && !top.isContentBlock && top.lastKey === "content");
        this.stack.push({
          kind: "array",
          expectingKey: false,
          inDenials,
          isMessageContentArray,
          isContentBlock: false,
        });
        out += char;
        index += 1;
        continue;
      }

      if (char === "}" || char === "]") {
        const expected = char === "}" ? "object" : "array";
        if (this.stack.length > 0 && this.stack[this.stack.length - 1].kind === expected) {
          this.stack.pop();
        }
        out += char;
        index += 1;
        continue;
      }

      if (char === ",") {
        const top = this.stack[this.stack.length - 1];
        if (top && top.kind === "object") {
          top.expectingKey = true;
          top.lastKey = undefined;
        }
        out += char;
        index += 1;
        continue;
      }

      out += char;
      index += 1;
    }

    return out;
  }

  private markerForKey(frame: ContainerFrame, key: string, markers: ClaudeScrubMarkers): string | undefined {
    if (key === "tool_use_result") return markers.toolResult;
    if (key === "tool_input" && frame.inDenials) return markers.toolInput;
    if (frame.isContentBlock && key === "input") return markers.toolInput;
    if (frame.isContentBlock && key === "content") return markers.toolResult;
    return undefined;
  }

  private readStringToken(line: string, start: number): { token: string; nextIndex: number; closed: boolean } {
    for (let index = start + 1; index < line.length; index += 1) {
      if (line[index] === "\\") index += 1;
      else if (line[index] === '"') return { token: line.slice(start, index + 1), nextIndex: index + 1, closed: true };
    }
    return { token: line.slice(start), nextIndex: line.length, closed: false };
  }

  private consumeSkipped(line: string, from: number): number {
    let index = from;
    if (this.skip.kind === "awaiting") {
      while (index < line.length && /\s/.test(line[index])) index += 1;
      if (index >= line.length) return index;
      const char = line[index];
      if (char === "{" || char === "[") {
        this.skip = { kind: "container", depth: 1, inString: false, escaped: false };
        return index + 1;
      }
      if (char === '"') {
        this.skip = { kind: "string", escaped: false };
        return index + 1;
      }
      this.skip = { kind: "scalar" };
      return index;
    }

    if (this.skip.kind === "string") {
      while (index < line.length) {
        const char = line[index];
        index += 1;
        if (this.skip.escaped) this.skip.escaped = false;
        else if (char === "\\") this.skip.escaped = true;
        else if (char === '"') {
          this.skip = { kind: "none" };
          return index;
        }
      }
      return index;
    }

    if (this.skip.kind === "scalar") {
      while (index < line.length && !/[\s,}\]]/.test(line[index])) index += 1;
      // A JSON primitive cannot span lines; once whitespace, delimiter, or EOL is reached the scalar is finished.
      this.skip = { kind: "none" };
      return index;
    }

    if (this.skip.kind === "container") {
      while (index < line.length) {
        const char = line[index];
        index += 1;
        if (this.skip.inString) {
          if (this.skip.escaped) this.skip.escaped = false;
          else if (char === "\\") this.skip.escaped = true;
          else if (char === '"') this.skip.inString = false;
        } else if (char === '"') {
          this.skip.inString = true;
        } else if (char === "{" || char === "[") {
          this.skip.depth += 1;
        } else if (char === "}" || char === "]") {
          this.skip.depth -= 1;
          if (this.skip.depth === 0) {
            this.skip = { kind: "none" };
            return index;
          }
        }
      }
      return index;
    }

    return index;
  }
}

function unquoteSimpleKey(token: string): string {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) return token;
  if (!token.includes("\\")) return token.slice(1, -1);
  try {
    const parsed = JSON.parse(token);
    return typeof parsed === "string" ? parsed : token.slice(1, -1);
  } catch {
    return token.slice(1, -1);
  }
}
