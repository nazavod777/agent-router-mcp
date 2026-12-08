import { redactionLookahead, truncateUtf8 } from "./runtime/output.js";

const REDACTED = "[REDACTED]";
const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
const SENSITIVE_FIELD_NAME = /token|password|passwd|secret|api[_-]?key|authorization|cookie|credential/i;
/** `Authorization` and `X-API-Key` header lines, plain or inside JSON (`"x-api-key": "value"`). */
const HEADER_VALUE = /\b((?:Authorization|X-API-Key)(?:\\?["'])?[ \t]*:[ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)/gi;
const BEARER_TOKEN = /\b(Bearer[ \t]+)[^\s,;"'<>]+/gi;
const PREFIXED_TOKEN = new RegExp([
  String.raw`\b(?:sk-|ghp_|xoxb-)[\w-]+`,
  String.raw`\bAIza[A-Za-z0-9_-]{20,}`,
  String.raw`\bxai-[A-Za-z0-9_-]{12,}`,
  String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`,
  String.raw`\bgh[ous]_[A-Za-z0-9]{20,}`,
  String.raw`\bglpat-[A-Za-z0-9_-]{16,}`,
  String.raw`\bAKIA[0-9A-Z]{16}\b`,
  String.raw`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
].join("|"), "g");

const MAX_USERINFO_LENGTH = 512;
/**
 * `scheme://userinfo@host`, plain or JSON-escaped (`https:\/\/user:pass@host`). The userinfo may hold quotes and escaped
 * characters, but never a slash, so it cannot swallow a path.
 */
const URL_USERINFO = new RegExp(
  String.raw`\b([a-z][a-z0-9+.-]*:(?:\\?\/){2})(?:[^\s/\\@]|\\(?!\/)[^\s]){1,${MAX_USERINFO_LENGTH}}@`,
  "gi",
);
/** A whole URL up to whitespace, a quote, or a bracket; JSON-escaped slashes (`\/`) and `\uXXXX` stay inside it. */
const URL_WITH_QUERY = /\b[a-z][a-z0-9+.-]*:(?:\\?\/){2}(?:\\\/|\\u[0-9a-f]{4}|[^\s"'<>\\])*[?#](?:\\\/|\\u[0-9a-f]{4}|[^\s"'<>\\])*/gi;

/** Query values and the whole fragment of a URL are credentials until proven otherwise (`?token=…`, `#access_token=…`). */
function redactUrlTail(url: string): string {
  const queryStart = url.search(/[?#]/);
  if (queryStart < 0) return url;
  const head = url.slice(0, queryStart);
  const tail = url.slice(queryStart);
  const fragmentStart = tail.indexOf("#");
  const query = fragmentStart < 0 ? tail : tail.slice(0, fragmentStart);
  const redactedQuery = query.length <= 1 ? query : `?${query.slice(1).split(/&|\\u0026/).map((pair) => {
    const equals = pair.indexOf("=");
    return equals < 0 ? REDACTED : `${pair.slice(0, equals + 1)}${REDACTED}`;
  }).join("&")}`;
  const fragment = fragmentStart < 0 || tail.length - fragmentStart <= 1 ? "" : `#${REDACTED}`;
  return `${head}${redactedQuery}${fragment}`;
}

/** The value as it appears inside a JSON string literal, so a secret with quotes or backslashes is still found there. */
function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

const MIN_REGISTERED_SECRET_LENGTH = 8;
const MAX_REGISTERED_SECRETS = 256;
/** Insertion-ordered, so the oldest value is evicted first once the cap is reached. */
const registeredSecrets = new Set<string>();

/**
 * Remembers secret values (for example credentials an adapter read from a user config file) so every later redaction in
 * this process masks them. Bounded: values shorter than 8 characters are ignored and the oldest entry is evicted past 256.
 */
export function registerSecretValues(values: readonly string[]): void {
  for (const value of values) {
    if (value.length < MIN_REGISTERED_SECRET_LENGTH) continue;
    // Re-registering moves a value to the newest position.
    registeredSecrets.delete(value);
    registeredSecrets.add(value);
    while (registeredSecrets.size > MAX_REGISTERED_SECRETS) {
      registeredSecrets.delete(registeredSecrets.values().next().value as string);
    }
    multilinePieces = undefined;
  }
}

/** Test seam: forgets every registered secret value. */
export function clearRegisteredSecretValues(): void {
  registeredSecrets.clear();
  multilinePieces = undefined;
}

/** The non-empty lines of the registered multi-line secrets; rebuilt lazily after the registry changes. */
let multilinePieces: readonly string[] | undefined;

/**
 * Read-only view of the non-empty lines of every secret registered process-wide (`registerSecretValues`) that spans lines.
 * Redaction matches each such secret as one literal over joined text, so a caller that drops or merges log lines (a repeat
 * coalescer) must keep every line holding one of these pieces, however often it repeats. The registry itself is not exposed.
 */
export function registeredMultilineSecretPieces(): readonly string[] {
  if (multilinePieces === undefined) {
    const pieces = new Set<string>();
    for (const secret of registeredSecrets) {
      if (!/[\r\n]/.test(secret)) continue;
      for (const piece of secret.split(/\r?\n|\r/)) if (piece.trim() !== "") pieces.add(piece);
    }
    multilinePieces = Object.freeze([...pieces]);
  }
  return multilinePieces;
}

/** Every secret value redaction masks: the caller's, the registered ones, and the values of secret-named env variables. */
function knownSecretPool(extraSecrets: readonly string[]): string[] {
  const envSecrets = Object.entries(process.env).flatMap(([name, value]) =>
    SECRET_ENV_NAME.test(name) && value && value.length >= 8 ? [value] : [],
  );
  return [...new Set([...extraSecrets, ...registeredSecrets, ...envSecrets])].filter(Boolean);
}

const escapeRegExp = (literal: string): string => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const LINE_BREAK = /\r\n|\n|\r/;
/** Between two lines of a secret inside a unified diff: a line break, then the optional `+`, `-` or ` ` line prefix. */
const DIFF_LINE_SEPARATOR = String.raw`(?:\r?\n|\r)[+\- ]?`;

/** The lines of a multi-line secret, without the empty lines at either end (they hold nothing secret and would eat a neighbor). */
function secretLines(secret: string): string[] {
  const lines = secret.split(LINE_BREAK);
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

// --- origin-tracked redaction ------------------------------------------------------------------------------------------

/**
 * One piece of redacted text and the span of the raw input it stands for: copied verbatim (`raw`, `text` is exactly the raw
 * slice `[start, end)`), or a replacement covering that whole raw span.
 */
interface RedactedPiece {
  text: string;
  start: number;
  end: number;
  raw: boolean;
}

/** A replacement of the current text's `[from, to)` (offsets into the joined pieces) by `text`. */
interface TextReplacement {
  from: number;
  to: number;
  text: string;
}

/** Builds the replacement of one match; `group` is the first capture group when the pattern has one. */
type MatchReplacer = (match: string, group: string | undefined) => string;
type ReplacePass = readonly [pattern: RegExp, replacer: MatchReplacer];

const joinPieces = (pieces: readonly RedactedPiece[]): string => pieces.map((piece) => piece.text).join("");

/** Applies sorted, non-overlapping `replacements` to the joined `pieces`, keeping every surviving character's raw origin. */
function replaceRanges(pieces: readonly RedactedPiece[], replacements: readonly TextReplacement[]): RedactedPiece[] {
  if (replacements.length === 0) return [...pieces];
  const offsets: number[] = [];
  let total = 0;
  for (const piece of pieces) {
    offsets.push(total);
    total += piece.text.length;
  }
  /** Index of the last piece starting at or before `offset` (pieces are never empty). */
  const pieceAt = (offset: number): number => {
    let low = 0;
    let high = pieces.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (offsets[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const overlapping = (from: number, to: number, visit: (piece: RedactedPiece, a: number, b: number) => void): void => {
    for (let index = pieceAt(from); index < pieces.length && offsets[index] < to; index += 1) {
      const begin = offsets[index];
      const a = Math.max(from, begin) - begin;
      const b = Math.min(to, begin + pieces[index].text.length) - begin;
      if (a < b) visit(pieces[index], a, b);
    }
  };
  const result: RedactedPiece[] = [];
  const copy = (from: number, to: number): void => overlapping(from, to, (piece, a, b) => {
    result.push(piece.raw
      ? { text: piece.text.slice(a, b), start: piece.start + a, end: piece.start + b, raw: true }
      : { ...piece, text: piece.text.slice(a, b) });
  });
  let cursor = 0;
  for (const { from, to, text } of replacements) {
    copy(cursor, from);
    let start = Number.POSITIVE_INFINITY;
    let end = Number.NEGATIVE_INFINITY;
    overlapping(from, to, (piece, a, b) => {
      start = Math.min(start, piece.raw ? piece.start + a : piece.start);
      end = Math.max(end, piece.raw ? piece.start + b : piece.end);
    });
    if (text !== "" && Number.isFinite(start)) result.push({ text, start, end, raw: false });
    cursor = to;
  }
  copy(cursor, total);
  return result;
}

/** One regex pass (global `pattern`) over the joined pieces, origin-tracked. */
function replaceTracked(pieces: readonly RedactedPiece[], [pattern, replacer]: ReplacePass): RedactedPiece[] {
  const replacements: TextReplacement[] = [];
  for (const match of joinPieces(pieces).matchAll(pattern)) {
    if (match[0] === "") continue;
    replacements.push({ from: match.index, to: match.index + match[0].length, text: replacer(match[0], match[1]) });
  }
  return replaceRanges(pieces, replacements);
}

/** The same pass over a plain string (the fast path of `createSecretRedactor`). */
function replacePlain(text: string, [pattern, replacer]: ReplacePass): string {
  return text.replace(pattern, (match: string, ...rest: unknown[]) => replacer(match, typeof rest[0] === "string" ? rest[0] : undefined));
}

// --- unified diff redaction ---------------------------------------------------------------------------------------------

/** Joined (`\n`) content of one side of a hunk, with where each line's content starts in the redacted text. */
interface DiffSideStream {
  lines: Array<{ offset: number; content: string }>;
  /** True while the stream's block was still open when the text ended (a capture cut may hide the rest of a secret). */
  openAtEnd: boolean;
  /** True when the stream's last line ended with a line break in the text. */
  lastLineTerminated: boolean;
}

/**
 * The old-side (` ` and `-` lines) and new-side (` ` and `+` lines) content streams of every hunk body in `text`. A unified diff
 * superimposes both file versions, so a secret spanning lines of one version may be interleaved with lines of the other. File
 * headers (`--- `/`+++ ` outside a hunk), `@@` lines, `diff ` lines and any other text end a block; `\ No newline` lines belong
 * to neither side and end nothing.
 */
function diffSideStreams(text: string): DiffSideStream[] {
  const streams: DiffSideStream[] = [];
  let oldSide: DiffSideStream["lines"] = [];
  let newSide: DiffSideStream["lines"] = [];
  let lastTerminated = { old: false, new: false };
  const flush = (openAtEnd: boolean): void => {
    if (oldSide.length > 0) streams.push({ lines: oldSide, openAtEnd, lastLineTerminated: lastTerminated.old });
    if (newSide.length > 0) streams.push({ lines: newSide, openAtEnd, lastLineTerminated: lastTerminated.new });
    oldSide = [];
    newSide = [];
    lastTerminated = { old: false, new: false };
  };
  let inHunk = false;
  let lineStart = 0;
  while (lineStart < text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    const terminated = newline >= 0;
    const line = text.slice(lineStart, lineEnd);
    const prefix = line[0];
    if (line.startsWith("@@")) {
      flush(false);
      inHunk = true;
    } else if (line.startsWith("diff ")) {
      flush(false);
      inHunk = false;
    } else if (prefix === "\\") {
      // `\ No newline at end of file`: on neither side.
    } else if ((prefix === "+" || prefix === "-" || prefix === " " || (inHunk && line === "")) &&
        (inHunk || !(line.startsWith("--- ") || line.startsWith("+++ ")))) {
      const content = line.slice(1).replace(/\r$/, "");
      const entry = { offset: lineStart + 1, content };
      if (prefix !== "+") {
        oldSide.push(entry);
        lastTerminated.old = terminated;
      }
      if (prefix !== "-") {
        newSide.push(entry);
        lastTerminated.new = terminated;
      }
    } else {
      flush(false);
      inHunk = false;
    }
    lineStart = lineEnd + 1;
  }
  flush(true);
  return streams;
}

/**
 * Ranges (in `text`) of every multi-line secret found in one side of a hunk: each matched slice of each line's content, the
 * line prefixes left alone. With `openEnd` (the text was cut at capture), a stream still open at the end whose tail is the start
 * of a secret has that tail masked too, since the rest of the secret may lie past the cut.
 */
function sideStreamSecretRanges(stream: DiffSideStream, secrets: readonly string[], openEnd: boolean): Array<[number, number]> {
  const starts: number[] = [];
  let length = 0;
  for (const [index, line] of stream.lines.entries()) {
    if (index > 0) length += 1;
    starts.push(length);
    length += line.content.length;
  }
  const joined = stream.lines.map((line) => line.content).join("\n");
  const ranges: Array<[number, number]> = [];
  const mark = (from: number, to: number): void => {
    for (const [index, line] of stream.lines.entries()) {
      const a = Math.max(from, starts[index]);
      const b = Math.min(to, starts[index] + line.content.length);
      if (a < b) ranges.push([line.offset + a - starts[index], line.offset + b - starts[index]]);
    }
  };
  for (const secret of secrets) {
    for (let at = joined.indexOf(secret); at >= 0; at = joined.indexOf(secret, at + secret.length)) mark(at, at + secret.length);
    if (!openEnd || !stream.openAtEnd) continue;
    const tail = stream.lastLineTerminated ? `${joined}\n` : joined;
    for (let size = Math.min(secret.length - 1, tail.length); size > 0; size -= 1) {
      if (secret[size - 1] === tail[tail.length - 1] && tail.endsWith(secret.slice(0, size))) {
        mark(tail.length - size, joined.length);
        break;
      }
    }
  }
  return ranges;
}

/** Sorted, merged (overlapping or touching) ranges, each replaced by the redaction marker. */
function mergedRedactions(ranges: Array<[number, number]>): TextReplacement[] {
  const merged: TextReplacement[] = [];
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else merged.push({ from, to, text: REDACTED });
  }
  return merged;
}

/**
 * Every redaction of a unified diff, origin-tracked: (1) a multi-line secret on consecutive lines, whatever their `+`/`-`/` `
 * prefixes (none included), is replaced from its first line through its last (`+L1\n+L2` becomes `+[REDACTED]`); (2) one
 * interleaved with lines of the other file version (`+L1\n-x\n+L2`) is found in that version's stream and masked on each of its
 * lines (`+[REDACTED]\n-x\n+[REDACTED]`); (3) every single-line, JSON, URL, header and bearer form, as by `redactSecrets`.
 */
function redactUnifiedDiffPieces(diffText: string, extraSecrets: readonly string[], openEnd: boolean): RedactedPiece[] {
  const pool = knownSecretPool(extraSecrets);
  const multiline = pool.filter((secret) => /[\r\n]/.test(secret)).map(secretLines).filter((lines) => lines.length > 1)
    .sort((a, b) => b.join("\n").length - a.join("\n").length);
  let pieces: RedactedPiece[] = diffText === "" ? [] : [{ text: diffText, start: 0, end: diffText.length, raw: true }];
  if (multiline.length > 0) {
    // R3-F3: find contiguous and per-side matches on the ORIGINAL diffText before applying any replacement, so redacting a
    // secret on one side never destroys a shared context line needed to match the other side's copy.
    const ranges: Array<[number, number]> = [];
    const contiguous = [...new Set(multiline.map((lines) => lines.map(escapeRegExp).join(DIFF_LINE_SEPARATOR)))];
    const pattern = new RegExp(contiguous.join("|"), "g");
    for (const match of diffText.matchAll(pattern)) {
      if (match.index !== undefined && match[0].length > 0) ranges.push([match.index, match.index + match[0].length]);
    }
    const secrets = [...new Set(multiline.map((lines) => lines.join("\n")))];
    for (const stream of diffSideStreams(diffText)) ranges.push(...sideStreamSecretRanges(stream, secrets, openEnd));
    pieces = replaceRanges(pieces, mergedRedactions(ranges));
  }
  for (const pass of secretPasses(pool)) pieces = replaceTracked(pieces, pass);
  return pieces;
}

/**
 * Masks secrets in a unified diff: a multi-line secret on consecutive lines (`+L1\n+L2` becomes `+[REDACTED]`, whatever the
 * prefixes), one interleaved with lines of the other file version inside a hunk (each of its lines masked, prefixes kept), then
 * every single-line, JSON, URL, header and bearer form as by `redactSecrets`. Uses the same secret pool as `createSecretRedactor`.
 */
export function redactUnifiedDiffSecrets(diffText: string, extraSecrets: string[] = []): string {
  return joinPieces(redactUnifiedDiffPieces(diffText, extraSecrets, false));
}

/**
 * The redacted text of `pieces` limited to raw offsets below `cut`: verbatim text past it is dropped, and a replacement whose
 * raw span crosses it is the bare marker (it may quote raw text from past the cut).
 */
function piecesBeforeCut(pieces: readonly RedactedPiece[], cut: number): string {
  let text = "";
  let crossing: RedactedPiece | undefined;
  for (const piece of pieces) {
    if (piece.start >= cut) continue;
    if (piece.raw) {
      text += piece.text.slice(0, cut - piece.start);
    } else if (piece.end <= cut) {
      text += piece.text;
    } else if (!crossing || crossing.start !== piece.start || crossing.end !== piece.end) {
      // A replacement sliced by a later pass is one span: masked once.
      crossing = piece;
      text += REDACTED;
    }
  }
  return text;
}

/**
 * A captured unified diff, redacted and bounded to `maxBytes`. When the capture itself was cut (`rawTruncated`: Git printed
 * more than the `maxBytes` + lookahead window kept), NO text from raw offsets at or past the `maxBytes` boundary is ever
 * returned, even where earlier redactions shrank the text before it: a secret whose start was captured but whose rest was not
 * would otherwise leak its prefix. Matches starting before the boundary are masked whole; the result is clipped to `maxBytes`
 * once more (a marker may be longer than a short secret).
 */
export function redactBoundedUnifiedDiff(
  raw: string, maxBytes: number, rawTruncated: boolean, extraSecrets: readonly string[] = [],
): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const pieces = redactUnifiedDiffPieces(raw, extraSecrets, rawTruncated);
  if (!rawTruncated) {
    const clipped = truncateUtf8(joinPieces(pieces), limit);
    return { text: clipped.text, truncated: clipped.truncated };
  }
  const cut = truncateUtf8(raw, limit).text.length;
  return { text: truncateUtf8(piecesBeforeCut(pieces, cut), limit).text, truncated: true };
}

/**
 * Bytes to keep beyond a diff size cap so any known secret straddling the cap is still whole when it is redacted: the plain
 * `redactionLookahead` window, widened by up to two bytes per secret line (a diff prefix and a CR of a CRLF file).
 */
export function unifiedDiffRedactionLookahead(extraSecrets: readonly string[] = []): number {
  const pool = knownSecretPool(extraSecrets);
  const diffSpans = pool.map((secret) => Buffer.byteLength(secret) + 2 * secret.split(LINE_BREAK).length);
  return Math.max(redactionLookahead(pool), ...diffSpans);
}

/**
 * The redaction passes, in order, over a known secret pool: the literal values (plain and JSON-escaped, longest first), then URL
 * userinfo, URL query and fragment values, prefixed tokens, credential headers and bearer tokens.
 */
function secretPasses(known: readonly string[]): ReplacePass[] {
  const secrets = [...new Set(known.flatMap((secret) => [secret, jsonEscaped(secret)]))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const literals = secrets.map(escapeRegExp);
  return [
    ...(literals.length > 0 ? [[new RegExp(literals.join("|"), "g"), () => REDACTED] as const] : []),
    [URL_USERINFO, (_match, scheme) => `${scheme ?? ""}${REDACTED}@`],
    [URL_WITH_QUERY, (match) => redactUrlTail(match)],
    [PREFIXED_TOKEN, () => REDACTED],
    [HEADER_VALUE, (_match, name) => `${name ?? ""}${REDACTED}`],
    [BEARER_TOKEN, (_match, scheme) => `${scheme ?? ""}${REDACTED}`],
  ];
}

export function createSecretRedactor(extraSecrets: string[] = []): (text: string) => string {
  const passes = secretPasses(knownSecretPool(extraSecrets));
  return (text) => passes.reduce(replacePlain, text);
}

export function redactSecrets(text: string, extraSecrets: string[] = []): string {
  return createSecretRedactor(extraSecrets)(text);
}

export type LogLevel = "debug" | "info" | "warn" | "error";

/** A metadata field named like a credential is replaced whole, whatever its value looks like (numbers and booleans stay: they are counts). */
function isSensitiveField(key: string, value: unknown): boolean {
  return SENSITIVE_FIELD_NAME.test(key) && value != null && typeof value !== "number" && typeof value !== "boolean";
}

export function log(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
  const entry = { time: new Date().toISOString(), level, message, fields };
  const redact = createSecretRedactor();
  const line = JSON.stringify(entry, (key, value: unknown) => {
    if (isSensitiveField(key, value)) return REDACTED;
    if (typeof value === "string") return redact(value);
    if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
    if (typeof value === "bigint") return value.toString();
    return value;
  });
  process.stderr.write(`${line}\n`);
}

export const logger = {
  debug: (message: string, fields?: Record<string, unknown>) => log("debug", message, fields),
  info: (message: string, fields?: Record<string, unknown>) => log("info", message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => log("warn", message, fields),
  error: (message: string, fields?: Record<string, unknown>) => log("error", message, fields),
};
