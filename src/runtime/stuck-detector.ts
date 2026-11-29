import { createHash } from "node:crypto";
import { redactSecrets } from "../logging.js";

export type StuckPattern = "repeated_action_outcome" | "repeated_error" | "alternating_loop" | "progressless_monologue";
export type StuckDetectionMode = "warn" | "terminate" | "off";

export type NormalizedActionEvent = {
  tool: string;
  target?: string;
  variant?: string;
  outcomeStatus: "ok" | "error" | "unknown";
  outcomeSignature?: string;
  artifactFingerprint?: string;
};

export type StuckSignalResult = {
  pattern: StuckPattern;
  count: number;
  summary: string;
  highConfidence: boolean;
  detectedAt: string;
};

export type StuckDetectorOptions = {
  maxWindow?: number;
  repeatThreshold?: number;
  errorThreshold?: number;
  alternatingCycles?: number;
  monologueTurns?: number;
  extraSecrets?: string[];
  now?: () => Date;
};

const DEFAULT_MAX_WINDOW = 24;
const DEFAULT_REPEAT_THRESHOLD = 4;
const DEFAULT_ERROR_THRESHOLD = 3;
const DEFAULT_ALTERNATING_CYCLES = 3;
const DEFAULT_MONOLOGUE_TURNS = 5;
const MAX_ERROR_SIGNATURE_CHARS = 160;
const MAX_SUMMARY_CHARS = 240;
const SOURCE_POSITION = /(^|[\s(])((?:[a-z]:)?[^\s():]+):\d+(?::(\d+)\b|(?=([:\s)]|$)))/gi;
// A bare file:line can look like host:port. Require a path or a recognizable source filename in that form.
const SOURCE_PATH = /[\\/]|^(?:makefile|dockerfile)$|\.(?:[cm]?[jt]sx?|py|rb|rs|go|c|cc|cpp|h|hpp|cs|java|kt|php|swift|sh|lua|vue|svelte|json|ya?ml|toml)$/i;

function canonicalErrorSignature(raw: string, extraSecrets?: string[]): string {
  return redactSecrets(raw, extraSecrets)
    .replace(/\b(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:[ \t]?(?:Z|[+-]\d{2}:?\d{2}))?\b/gi, "<time>")
    .replace(/(\btimestamp(?:\s+|\s*[:=]\s*))\d{10,13}\b/gi, "$1<time>")
    .replace(/(\b(?:commit|hash)(?:\s+|\s*[:=#]\s*))\d{7,}\b/gi, "$1<hex>")
    .replace(/\b(?:0x[0-9a-f]{7,}|(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,}|[a-f]{8,})\b/gi, "<hex>")
    .replace(SOURCE_POSITION, (match, prefix: string, path: string, column?: string, next?: string) => {
      if (!/[a-z_]/i.test(path) || (!column && next !== ":" && !SOURCE_PATH.test(path))) return match;
      return prefix + path + ":<location>";
    })
    .replace(/(\b(?:line|col(?:umn)?)(?:\s+|\s*[:=#]\s*))\d+\b/gi, "$1<location>")
    .replace(/\bpid(?:\s+|\s*[:=#[(]\s*)\d+\b/gi, "pid=<pid>")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeErrorSignature(raw: string, extraSecrets?: string[]): string {
  return canonicalErrorSignature(raw, extraSecrets).slice(0, MAX_ERROR_SIGNATURE_CHARS);
}

type RecordedAction = {
  key: string;
  errorKey?: string;
  artifactKey: string;
};

/** Keep complete comparison keys without retaining raw tool arguments or long diagnostic strings. */
function fingerprint(parts: Array<string | undefined>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function positiveInteger(value: number, option: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${option} must be a positive safe integer`);
  return value;
}

/** Detects consecutive event patterns for one job. The caller decides how to act on a signal. */
export class SemanticStuckDetector {
  private readonly actions: RecordedAction[] = [];
  private readonly maxWindow: number;
  private readonly repeatThreshold: number;
  private readonly errorThreshold: number;
  private readonly alternatingLength: number;
  private readonly monologueTurns: number;
  private readonly extraSecrets: string[];
  private readonly now: () => Date;
  private monologue?: { count: number; artifactKey: string };
  private signal?: StuckSignalResult;

  constructor(options: StuckDetectorOptions = {}) {
    this.maxWindow = positiveInteger(options.maxWindow ?? DEFAULT_MAX_WINDOW, "maxWindow");
    this.repeatThreshold = positiveInteger(options.repeatThreshold ?? DEFAULT_REPEAT_THRESHOLD, "repeatThreshold");
    this.errorThreshold = positiveInteger(options.errorThreshold ?? DEFAULT_ERROR_THRESHOLD, "errorThreshold");
    this.alternatingLength = 2 * positiveInteger(options.alternatingCycles ?? DEFAULT_ALTERNATING_CYCLES, "alternatingCycles");
    this.monologueTurns = positiveInteger(options.monologueTurns ?? DEFAULT_MONOLOGUE_TURNS, "monologueTurns");
    this.extraSecrets = [...(options.extraSecrets ?? [])];
    this.now = options.now ?? (() => new Date());
  }

  recordAction(event: NormalizedActionEvent): StuckSignalResult | undefined {
    this.monologue = undefined;
    const { tool, target, variant, outcomeStatus, outcomeSignature, artifactFingerprint } = event;
    // Error text can contain volatile metadata. Successful output signatures may themselves be hashes.
    const signature = outcomeStatus === "error"
      ? canonicalErrorSignature(outcomeSignature ?? "", this.extraSecrets)
      : (outcomeSignature ?? "").trim();
    const action: RecordedAction = {
      key: fingerprint([tool, target, variant, outcomeStatus, signature]),
      artifactKey: fingerprint([artifactFingerprint]),
    };
    if (outcomeStatus === "error") {
      action.errorKey = fingerprint(signature ? [signature] : [tool, target]);
    }
    if (this.actions.length === this.maxWindow) this.actions.shift();
    this.actions.push(action);

    // Prefer the specific failure pattern when the same events also match an action pattern.
    if (action.errorKey !== undefined
      && this.recentActions(this.errorThreshold)?.every((entry) => entry.errorKey === action.errorKey)) {
      return this.recordSignal("repeated_error", this.errorThreshold, `The same tool error occurred in ${this.errorThreshold} consecutive actions.`, true);
    }
    if (this.recentActions(this.repeatThreshold)?.every((entry) => entry.key === action.key)) {
      return this.recordSignal("repeated_action_outcome", this.repeatThreshold, `The same action and outcome repeated ${this.repeatThreshold} times.`, true);
    }
    const alternating = this.recentActions(this.alternatingLength);
    if (alternating && alternating[0].key !== alternating[1].key
      && alternating.every((entry, index) => entry.key === alternating[index % 2].key)) {
      return this.recordSignal("alternating_loop", this.alternatingLength, `Two actions and outcomes alternated across ${this.alternatingLength} events.`, true);
    }
    return undefined;
  }

  recordAssistantTurn(turn: { textLength: number; hadToolCall: boolean; artifactFingerprint?: string }): StuckSignalResult | undefined {
    if (turn.hadToolCall) {
      this.monologue = undefined;
      return undefined;
    }
    const artifactKey = fingerprint([turn.artifactFingerprint]);
    if (!this.monologue || this.monologue.artifactKey !== artifactKey) {
      this.monologue = { count: 1, artifactKey };
    } else if (this.monologue.count < this.monologueTurns) {
      this.monologue.count += 1;
    }
    if (this.monologue.count < this.monologueTurns) return undefined;
    return this.recordSignal("progressless_monologue", this.monologueTurns, `${this.monologueTurns} consecutive assistant turns had no tool calls or artifact changes.`, false);
  }

  /** The most recent emitted signal, including after a later event breaks the pattern. */
  latestSignal(): StuckSignalResult | undefined {
    return this.signal && { ...this.signal };
  }

  reset(): void {
    this.actions.length = 0;
    this.monologue = undefined;
    this.signal = undefined;
  }

  private recentActions(count: number): RecordedAction[] | undefined {
    if (this.actions.length < count) return undefined;
    const window = this.actions.slice(-count);
    const artifactKey = window[0].artifactKey;
    return window.every((entry) => entry.artifactKey === artifactKey) ? window : undefined;
  }

  private recordSignal(pattern: StuckPattern, count: number, summary: string, highConfidence: boolean): StuckSignalResult {
    const signal = {
      pattern, count, highConfidence,
      summary: redactSecrets(summary, this.extraSecrets).slice(0, MAX_SUMMARY_CHARS),
      detectedAt: this.now().toISOString(),
    };
    this.signal = signal;
    return { ...signal };
  }
}
