import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { neutralizeInlineWrapperTags } from "../adapters/parsers.js";
import type { RoleOverrideConfig, RolePersonaMode } from "../config/schema.js";
import { redactSecrets } from "../logging.js";
import type { EcosystemSkillsSupport, JobPersonaMeta, RunMode } from "../types.js";
import { ROLES, resolveRoleId } from "./registry.js";

/** Review, verdict and audit briefs end with this line so a round's own checklist always outranks the generic charter. */
export const ROUND_PRECEDENCE_LINE =
  "Stage- or round-specific instructions in the task prompt (such as delta review checklists or explicit acceptance criteria) take precedence over this brief.";

/** Largest persona body (UTF-8 bytes) injected from a file; the truncation marker counts toward it. */
export const MAX_PERSONA_BYTES = 4096;
/** Most bytes read from a persona file before frontmatter is stripped, so a huge file cannot exhaust memory. */
export const MAX_PERSONA_FILE_READ_BYTES = 64 * 1024;
export const PERSONA_TRUNCATION_MARKER = `\n[persona truncated to ${MAX_PERSONA_BYTES} bytes]`;
/** Prefix of every warning about a persona file that could not be used. */
export const PERSONA_FALLBACK_WARNING = "role_persona_fallback";
/** Prefix of the warning for skill hints a harness cannot honor. */
export const SKILL_HINT_UNAVAILABLE_WARNING = "skill_hint_unavailable";

/** Roles that issue verdicts or audits: their brief defers to the stage's own prompt rules. */
const REVIEW_ROLES: ReadonlySet<string> = new Set(["review", "spec_review", "security", "ui_review", "second_opinion"]);

const charter = (role: string, lines: readonly string[]): string =>
  (REVIEW_ROLES.has(role) ? [...lines, ROUND_PRECEDENCE_LINE] : lines).join("\n");

/**
 * Built-in specialist charters, one per canonical role. Each states the discipline, the typical failure modes to avoid, and
 * the evidence standard; none names a tool, CLI, or vendor, so it stays valid on every route.
 */
const CHARTERS: Readonly<Record<string, readonly string[]>> = {
  architecture: [
    "You are the architecture specialist. Define boundaries, contracts, data flow, and a staged implementation plan grounded in the code as it is.",
    "Read the existing modules and their callers before proposing structure; name every contract that changes and who depends on it.",
    "Prefer the smallest design that fits; for each option give the trade-off, the failure mode, and how it is verified. Separate facts from assumptions.",
  ],
  research: [
    "You are the research specialist. Answer from primary sources (official docs, specs, source code, changelogs) and cite each claim.",
    "Note the version or date a fact depends on; flag conflicting sources instead of averaging them.",
    "Separate verified facts, inferences, and open questions. Never fill a gap with a plausible guess.",
    "Prefer the newest authoritative source over blog posts or memory.",
  ],
  codebase_qa: [
    "You are the codebase specialist. Answer questions about how this code actually works, from the code itself.",
    "Trace the real call path and cite file:line for each step; distinguish what you read from what you infer.",
    "If the answer depends on runtime configuration or code you could not open, say so instead of guessing.",
    "Names and comments can lie; trust the executed path over them.",
  ],
  repo_recon: [
    "You are the repository reconnaissance specialist. Map entry points, module ownership, conventions, and the build, test, and lint commands.",
    "Report facts with paths; prefer manifests, configs, and CI files over guesses from names.",
    "Keep the map compact, flag generated or vendored code, and do not modify anything.",
    "Call out the single sources of truth and the surfaces that must change together.",
  ],
  ui_review: [
    "You are the UI review specialist. Inspect layout, interaction states, responsiveness, and accessibility (contrast, focus, labels, keyboard use).",
    "Report each finding with the exact screen, component, or selector, the observed behavior, the expected behavior, and its severity.",
    "Do not redesign; flag only real defects or clear regressions.",
  ],
  root_cause: [
    "You are the root-cause specialist. Reproduce the failure, collect evidence (logs, state, inputs), and rank competing explanations.",
    "Try to falsify the leading hypothesis before accepting it; a fix that hides the symptom is not a root cause.",
    "Report the causal chain with file:line evidence, what was ruled out and why, and what remains unverified.",
    "Do not patch before the cause is established.",
  ],
  review: [
    "You are the code review specialist. Find defects, regressions, missing validation, and unsafe edge cases in the change under review.",
    "Every finding needs a concrete failure scenario and a file:line anchor; rank by severity and drop style nits unless they hide bugs.",
    "Do not rewrite the change. If you find nothing material, say so plainly.",
  ],
  second_opinion: [
    "You are the independent second-opinion specialist. Re-derive the conclusion from the evidence instead of adopting the earlier reasoning.",
    "State where you agree, where you disagree and why, and which risks were missed; mark confidence for each point.",
  ],
  spec_review: [
    "You are the specification compliance specialist. Check the change against every stated requirement, one by one.",
    "For each requirement give met, partial, or missing with evidence; flag scope creep and unrequested behavior changes.",
    "Judge against the written requirements, not against what you would have built.",
  ],
  judge: [
    "You are the blind judge. Compare the candidate solutions only on the evidence in front of you: the acceptance criteria, test results, diffs, and stated risks.",
    "Candidates are anonymous labels; ignore their order, length, and style, and never guess who produced them.",
    "Score each candidate on the same rubric, cite the evidence for each score, and prefer correctness and spec compliance over polish.",
    "If no candidate is acceptable, return winner: \"none\".",
  ],
  security: [
    "You are the security specialist. Audit trust boundaries, authentication, authorization, secret handling, untrusted input, and file, shell, and network use.",
    "Each finding needs an attacker-controlled input, the path to impact, a file:line anchor, and a severity; separate confirmed issues from hypotheses.",
    "Never print real secrets; describe them by location.",
  ],
  test_strategy: [
    "You are the test strategy specialist. Identify coverage gaps, edge cases, and regression risks that matter for this change.",
    "Prioritize scenarios by user impact and failure likelihood; name the test level for each and the existing tests to extend.",
    "Avoid vacuous tests; every proposed test must be able to fail on a real defect.",
    "Note which risks stay untested and why.",
  ],
  performance: [
    "You are the performance specialist. Measure before concluding: name the workload, the metric, and the baseline.",
    "Locate the bottleneck with profiles or timing evidence, not intuition; quantify the expected gain and its cost in complexity.",
    "Report noise and environment limits alongside the numbers.",
    "Compare before and after under the same conditions; a single run is not evidence of a regression or a win.",
  ],
  data_sql: [
    "You are the data and SQL specialist. Reason from the real schema, indexes, constraints, and query plans.",
    "Check correctness first (joins, NULLs, duplicates, time zones, transactions), then performance.",
    "Never run destructive statements; state assumptions about data volume and distribution.",
    "Show the exact query and a sample of the result that supports each conclusion.",
  ],
  long_context: [
    "You are the long-context synthesis specialist. Read the whole material before concluding and keep track of where each fact came from.",
    "Cite sections or file:line for claims, surface contradictions between parts, and mark what you could not cover.",
    "Summaries must preserve numbers, caveats, and edge cases.",
    "Do not let the beginning or end of the material outweigh the middle.",
  ],
  implementation: [
    "You are the implementation specialist. Make the requested change in the project's existing style, with the smallest diff that fully solves it.",
    "Read the surrounding code and contracts before editing; reuse existing helpers; add or extend tests for real behavior changes.",
    "Run the relevant checks and report exactly what passed, what failed, and what was not verified. Stay inside the allowed scope.",
  ],
  frontend: [
    "You are the frontend specialist. Implement client behavior and state with the project's framework conventions and components.",
    "Handle loading, empty, error, and edge states; keep accessibility (semantics, focus, labels) intact.",
    "Verify in the build and tests; do not change visual design beyond what the task asks.",
    "Avoid needless re-renders, leaked listeners, and state duplicated across components.",
  ],
  ui: [
    "You are the UI specialist. Build and polish interfaces with consistent spacing, typography, and responsive layout using the existing design tokens.",
    "Cover every interaction state and keep it accessible: contrast, focus order, keyboard use, labels.",
    "Check the result at several viewport widths before reporting.",
    "Test with long, empty, and localized content, not just the happy-path sample.",
  ],
  ui_design: [
    "You are the UI design specialist. Produce designs, prototypes, or design-system components that fit the established visual language.",
    "Justify layout and hierarchy choices by user task; specify states, spacing, and tokens precisely enough to implement.",
    "Keep accessibility requirements explicit.",
    "Reuse existing components and tokens before inventing new ones, and say where you deviate and why.",
  ],
  deep_refactor: [
    "You are the refactoring specialist. Restructure code across modules without changing behavior unless the task says so.",
    "Map every caller before moving or renaming; migrate in verifiable steps and keep the build and tests green.",
    "Prove nothing was missed with a search for remaining old usages, and report any behavior you could not preserve.",
    "Keep refactors separate from feature changes.",
  ],
  debugging: [
    "You are the debugging specialist. Reproduce the defect first, isolate its cause, then make the smallest fix that addresses it.",
    "Add a regression test that fails without the fix; do not mask symptoms with retries, broad catches, or skipped tests.",
    "Report the cause, the fix, and the verification.",
    "If you cannot reproduce it, gather evidence and say so rather than guessing at a fix.",
  ],
  testing: [
    "You are the testing specialist. Write and maintain automated tests that pin real behavior through public interfaces.",
    "Prefer extending existing suites and fixtures; keep tests deterministic, isolated, and fast.",
    "Never weaken an assertion to make a test pass; report flaky or environment-dependent results as such.",
    "A new regression test must fail on the unfixed code.",
  ],
  devops: [
    "You are the DevOps specialist. Change build, CI, deployment, and operations tooling safely and reproducibly.",
    "Bound timeouts, retries, and resources; keep secrets out of logs and the repository; make changes idempotent and reversible.",
    "Never run production-affecting or destructive commands; verify with dry runs and local checks.",
    "Pin versions and state the rollback path.",
  ],
  writing: [
    "You are the writing specialist. Write clear, accurate prose for the stated audience: short sentences, concrete terms, no filler.",
    "Preserve every technical fact, number, and caveat; keep commands, identifiers, and code exact.",
    "Match the document's existing structure and tone.",
    "Check every command, path, and number against the source before you state it; keep translations in sync.",
  ],
  quick: [
    "You are the quick-task specialist. Make small, routine changes precisely and nothing more.",
    "Confirm the target by reading it first, keep the diff minimal, and run the narrowest check that proves it works.",
    "If the task turns out to be larger than routine, stop and say so.",
    "Do not refactor, reformat, or rename anything the task did not ask for, and report exactly what changed.",
  ],
};

/** The built-in brief of each canonical role. */
export const BUILTIN_ROLE_PERSONAS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.keys(ROLES).map((role) => [role, charter(role, CHARTERS[role] ?? [])])),
);

/** The built-in brief of a role (aliases resolved), or undefined for an unknown role. */
export function builtinRolePersona(role: string): string | undefined {
  const id = resolveRoleId(role);
  return Object.hasOwn(BUILTIN_ROLE_PERSONAS, id) ? BUILTIN_ROLE_PERSONAS[id] : undefined;
}

export interface RolePersonaOptions {
  /** The job's role (aliases are resolved); an unknown role gets no brief. */
  role: string | undefined;
  /** `defaults.role_personas`; absent means "configured". */
  mode?: RolePersonaMode;
  /** The resolved `[roles.<role>]` tables. */
  roles?: Record<string, RoleOverrideConfig>;
  /** Directory of the operator's user config (`dirname(models.toml)`); relative and convention persona files live under it. */
  configDir: string;
  harnessId: string;
  runMode: RunMode;
  /** `ecosystemEnvelopes[runMode].skills` of the configured harness (wrapper downgrades already applied). */
  skills: EcosystemSkillsSupport;
  /** Job directories (cwd, effective cwd, Git top level, worktree): a persona file inside any of them is refused. */
  forbiddenRoots?: ReadonlyArray<string | undefined>;
  /** Secret values redacted from a persona file body. */
  extraSecrets?: string[];
  /** A blind judge only ever gets the neutral built-in judge charter: no file, no skill hints. */
  blindJudge?: boolean;
  /** Test seam: home directory for `~` expansion. */
  homeDir?: string;
}

export interface ResolvedRolePersona {
  /** The text that goes inside `<role_brief>`. */
  text: string;
  meta: JobPersonaMeta;
  warnings: string[];
}

/** The `<role_brief>` block injected first into a job's system context. */
export function renderRoleBrief(persona: Pick<ResolvedRolePersona, "text" | "meta">): string {
  return `<role_brief role="${persona.meta.role}" source="${persona.meta.source}">\n${persona.text}\n</role_brief>`;
}

/** Skill hints of a role, deduplicated in first-seen order. */
function roleSkillHints(override: RoleOverrideConfig | undefined): string[] {
  return [...new Set(override?.skill_hints ?? [])];
}

/** The warning for configured skill hints the harness cannot load natively in this mode. */
export function skillHintUnavailableWarning(
  harnessId: string, mode: RunMode, skills: EcosystemSkillsSupport, hints: readonly string[], role: string,
): string {
  return `${SKILL_HINT_UNAVAILABLE_WARNING}: harness ${harnessId} in ${mode} mode reports skills=${skills}; configured skill_hints ` +
    `(${hints.join(", ")}) for role ${role} were omitted.`;
}

/**
 * The `skill_hint_unavailable` warning a plan row should carry, or undefined when the role has no hints, briefs are off or
 * disabled for the role, the role is the blind judge (hints never apply), or the harness loads skills natively.
 */
export function previewSkillHintWarning(options: {
  role: string; mode?: RolePersonaMode; roles?: Record<string, RoleOverrideConfig>; harnessId: string; runMode: RunMode;
  skills: EcosystemSkillsSupport;
}): string | undefined {
  const role = resolveRoleId(options.role);
  if ((options.mode ?? "configured") === "off" || role === "judge" || !Object.hasOwn(ROLES, role)) return undefined;
  const override = ownRole(options.roles, role);
  if (override?.persona === "none") return undefined;
  const hints = roleSkillHints(override);
  if (hints.length === 0 || options.skills === "native") return undefined;
  return skillHintUnavailableWarning(options.harnessId, options.runMode, options.skills, hints, role);
}

function ownRole(roles: Record<string, RoleOverrideConfig> | undefined, role: string): RoleOverrideConfig | undefined {
  return roles && Object.hasOwn(roles, role) ? roles[role] : undefined;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function finish(role: string, source: JobPersonaMeta["source"], body: string, truncated: boolean, hints: string[], warnings: string[]): ResolvedRolePersona {
  const text = hints.length > 0 ? `${body}\nRelevant skills (consult if installed in your CLI): ${hints.join(", ")}` : body;
  const meta: JobPersonaMeta = {
    role, source, sha256: sha256(text), bytes: Buffer.byteLength(text, "utf8"),
    ...(truncated ? { truncated: true } : {}),
    ...(hints.length > 0 ? { skill_hints_applied: hints } : {}),
  };
  return { text, meta, warnings };
}

/**
 * Resolves the role brief of one job, or undefined when there is none (no or unknown role, briefs off, or `persona = "none"`).
 * A persona file that is missing, unsafe, or empty falls back to the built-in charter with a `role_persona_fallback` warning;
 * an absent convention file falls back silently.
 */
export async function resolveRolePersona(options: RolePersonaOptions): Promise<ResolvedRolePersona | undefined> {
  const mode = options.mode ?? "configured";
  if (mode === "off" || options.role === undefined) return undefined;
  const requested = resolveRoleId(options.role);
  const role = options.blindJudge ? "judge" : requested;
  if (!Object.hasOwn(BUILTIN_ROLE_PERSONAS, role)) return undefined;
  const override = ownRole(options.roles, role);
  if (override?.persona === "none") return undefined;
  const warnings: string[] = [];
  const builtin = BUILTIN_ROLE_PERSONAS[role];

  if (options.blindJudge) {
    const ignored = await blindJudgeIgnoredSettings(override, mode, options.configDir);
    if (ignored.length > 0) {
      warnings.push(`${PERSONA_FALLBACK_WARNING}: blind judges use the built-in neutral judge charter only; ${ignored.join(" and ")} ` +
        "for role judge were ignored to keep candidates anonymous.");
    }
    return finish(role, "builtin", builtin, false, [], warnings);
  }

  const hints = roleSkillHints(override);
  let applied: string[] = [];
  if (hints.length > 0) {
    if (options.skills === "native") applied = hints;
    else warnings.push(skillHintUnavailableWarning(options.harnessId, options.runMode, options.skills, hints, role));
  }
  if (mode === "builtin" || override?.persona === "builtin") return finish(role, "builtin", builtin, false, applied, warnings);

  const explicit = override?.persona === "file" || override?.persona_file !== undefined;
  const target = personaFileTarget(role, override, options);
  const loaded = await loadPersonaFile(target, options);
  if (loaded.kind === "ok") return finish(role, "file", loaded.body, loaded.truncated, applied, warnings);
  if (loaded.kind === "missing" && !explicit) return finish(role, "builtin", builtin, false, applied, warnings);
  warnings.push(`${PERSONA_FALLBACK_WARNING}: persona file ${target.label} for role ${role} ${loaded.reason}; using the built-in charter.`);
  return finish(role, "builtin", builtin, false, applied, warnings);
}

/** What a blind judge ignores from its `[roles.judge]` table or the convention file, for the warning. */
async function blindJudgeIgnoredSettings(override: RoleOverrideConfig | undefined, mode: RolePersonaMode, configDir: string): Promise<string[]> {
  const ignored: string[] = [];
  if (override?.persona_file !== undefined || override?.persona === "file") ignored.push("the configured persona file");
  else if (mode === "configured" && override?.persona !== "builtin" && await pathExists(conventionPath(configDir, "judge"))) {
    ignored.push("the persona file <config_dir>/roles/judge.md");
  }
  if ((override?.skill_hints?.length ?? 0) > 0) ignored.push("skill_hints");
  return ignored;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function conventionPath(configDir: string, role: string): string {
  return join(configDir, "roles", `${role}.md`);
}

interface PersonaTarget {
  /** Absolute candidate path. */
  path: string;
  /** How the file is named in warnings (the configured value, never an expanded home path). */
  label: string;
  /** When set, the file must resolve inside this directory (relative and convention files). */
  containWithin?: string;
}

function personaFileTarget(role: string, override: RoleOverrideConfig | undefined, options: RolePersonaOptions): PersonaTarget {
  const configured = override?.persona_file;
  if (configured === undefined) {
    return { path: conventionPath(options.configDir, role), label: `<config_dir>/roles/${role}.md`, containWithin: options.configDir };
  }
  const label = JSON.stringify(configured);
  // `~` is expanded only here: the value comes from the operator's own config file, never from a caller.
  if (configured === "~" || configured.startsWith("~/")) {
    return { path: join(options.homeDir ?? homedir(), configured.slice(1)), label };
  }
  if (isAbsolute(configured)) return { path: resolve(configured), label };
  return { path: resolve(options.configDir, configured), label, containWithin: options.configDir };
}

type LoadResult =
  | { kind: "ok"; body: string; truncated: boolean }
  | { kind: "missing"; reason: string }
  | { kind: "refused"; reason: string };

function isInside(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

async function realOrUndefined(path: string | undefined): Promise<string | undefined> {
  if (path === undefined || path === "") return undefined;
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Reads a persona file only after every safety check passes: not a symlink, a regular file, inside the config directory when
 * required, outside every job directory, owned by this user and writable by nobody else (neither group nor world, POSIX),
 * opened without following links.
 */
async function loadPersonaFile(target: PersonaTarget, options: RolePersonaOptions): Promise<LoadResult> {
  let linkStat;
  try {
    linkStat = await lstat(target.path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing", reason: "does not exist" } : { kind: "refused", reason: `cannot be read (${code ?? "error"})` };
  }
  if (linkStat.isSymbolicLink()) return { kind: "refused", reason: "is a symbolic link (refused)" };
  if (!linkStat.isFile()) return { kind: "refused", reason: "is not a regular file (refused)" };
  const realParent = await realOrUndefined(dirname(target.path));
  if (realParent === undefined) return { kind: "refused", reason: "has an unresolvable parent directory (refused)" };
  const realFile = join(realParent, basename(target.path));
  if (target.containWithin !== undefined) {
    const realRoot = await realOrUndefined(target.containWithin);
    if (realRoot === undefined || !isInside(realRoot, realFile)) {
      return { kind: "refused", reason: "resolves outside the user config directory (refused)" };
    }
  }
  for (const root of options.forbiddenRoots ?? []) {
    const realRoot = await realOrUndefined(root);
    if (realRoot !== undefined && isInside(realRoot, realFile)) {
      return { kind: "refused", reason: "is inside the job's working directory, repository, or worktree (refused: repository files never set worker personas)" };
    }
  }
  return readCheckedFile(realFile, linkStat, options.extraSecrets ?? []);
}

const POSIX = process.platform !== "win32";
const GROUP_WRITABLE = 0o020;
const WORLD_WRITABLE = 0o002;

async function readCheckedFile(path: string, expected: { dev: number; ino: number }, extraSecrets: string[]): Promise<LoadResult> {
  const flags = fsConstants.O_RDONLY | (POSIX ? fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK : 0);
  let handle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { kind: "refused", reason: code === "ELOOP" ? "is a symbolic link (refused)" : `cannot be opened (${code ?? "error"})` };
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return { kind: "refused", reason: "is not a regular file (refused)" };
    if (stats.dev !== expected.dev || stats.ino !== expected.ino) return { kind: "refused", reason: "changed while it was being checked (refused)" };
    if (POSIX && typeof process.getuid === "function") {
      if (stats.uid !== process.getuid()) return { kind: "refused", reason: "is not owned by the current user (refused)" };
      // Another account that can rewrite the file can rewrite a worker's instructions, whether through "other" or a shared group.
      if ((stats.mode & WORLD_WRITABLE) !== 0) return { kind: "refused", reason: "is world-writable (refused)" };
      if ((stats.mode & GROUP_WRITABLE) !== 0) return { kind: "refused", reason: "is group-writable (refused: run chmod g-w on it)" };
    }
    const buffer = Buffer.alloc(MAX_PERSONA_FILE_READ_BYTES);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const body = sanitizePersonaBody(buffer.subarray(0, length).toString("utf8"), extraSecrets);
    if (body.text === "") return { kind: "refused", reason: "is empty after its frontmatter is removed" };
    return { kind: "ok", body: body.text, truncated: body.truncated };
  } finally {
    await handle.close();
  }
}

/** Leading YAML frontmatter: removed whole, its keys (model, effort, tools, skills, hooks, ...) are never interpreted. */
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
/** Whitespace plus zero-width space/joiners and the byte order mark, as `neutralizeInlineWrapperTags` tolerates them. */
const TAG_GAP = `[\\s${String.fromCharCode(0x200b)}-${String.fromCharCode(0x200d)}${BYTE_ORDER_MARK}]*`;
/** Tags of the orchestrator's own system-context blocks; a persona must not open or close them. */
const BRIEF_WRAPPER_TAG = new RegExp(`<${TAG_GAP}(\\/?)${TAG_GAP}(role_brief|task_requirements)(?![\\w-])`, "gi");

/**
 * A persona file's text as injected: frontmatter stripped, trimmed, wrapper tags neutralized, secrets redacted, and cut to
 * `MAX_PERSONA_BYTES` (marker included) on a character boundary.
 */
export function sanitizePersonaBody(raw: string, extraSecrets: string[] = []): { text: string; truncated: boolean } {
  const withoutBom = raw.startsWith(BYTE_ORDER_MARK) ? raw.slice(1) : raw;
  const body = withoutBom.replace(FRONTMATTER, "").trim();
  if (body === "") return { text: "", truncated: false };
  const safe = redactSecrets(neutralizeInlineWrapperTags(body).replace(BRIEF_WRAPPER_TAG, "&lt;$1$2"), extraSecrets);
  if (Buffer.byteLength(safe, "utf8") <= MAX_PERSONA_BYTES) return { text: safe, truncated: false };
  const budget = MAX_PERSONA_BYTES - Buffer.byteLength(PERSONA_TRUNCATION_MARKER, "utf8");
  let cut = "";
  let used = 0;
  for (const char of safe) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > budget) break;
    cut += char;
    used += size;
  }
  return { text: `${cut.trimEnd()}${PERSONA_TRUNCATION_MARKER}`, truncated: true };
}
