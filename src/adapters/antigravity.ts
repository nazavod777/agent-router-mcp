import type { HarnessConfig } from "../config/schema.js";
import { DRIVER_METADATA } from "../drivers.js";
import { assertArgvPromptFits, assertCommandLineFits, assertSandboxExtraArgs, createJsonResultParser, extractContentText, versionAtLeast, withInlineSystemContext } from "./parsers.js";
import { asNumber, asString, compactUsage, execProbe, healthNow, isExplicitEffort, isObject, mapEffortWith, probeBinaryAndVersion, requireLaunch } from "./probe-utils.js";
import type { BuildInvocationInput, BuiltInvocation, CliAdapter } from "./types.js";
import type { EcosystemEnvelope, ExecutionEnvelope, RunMode, StructuredError } from "../types.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { getEnvValue } from "../runtime/guard.js";
import { assertNoSelectiveMcpAllowlist, isOrchestratorMcpServer, mcpPolicyViolation, mcpRunPolicy, type ConfiguredMcpServer } from "./mcp-policy.js";
import { readOptionalConfigText, tryParseJson, UNVERIFIED_ECOSYSTEM_ENVELOPE } from "./probe-utils.js";

const LABEL = DRIVER_METADATA.antigravity.label;
const MAX_MCP_CONFIG_BYTES = 1024 * 1024;
/** T3 Code spawns `agy acp` with this synthetic loopback sentinel so ACP uses file storage; standalone `agy` skips GNOME Keyring if it inherits it. */
const SYNTHETIC_LOOPBACK_SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

function hasSyntheticLoopbackSsh(env: NodeJS.ProcessEnv): boolean {
  return getEnvValue(env, "SSH_CONNECTION") === SYNTHETIC_LOOPBACK_SSH_CONNECTION;
}

/**
 * The MCP servers of Antigravity's configs: `<GEMINI_HOME or ~/.gemini>/config/mcp_config.json` (current layout) and
 * `antigravity/mcp_config.json` (legacy), both read since either may be the one in use. A missing file holds none; one
 * that exists but cannot be read or parsed refuses an inheriting run: a server in it might be the orchestrator.
 */
export async function readAntigravityMcpServers(env: NodeJS.ProcessEnv): Promise<ConfiguredMcpServer[]> {
  const gemini = getEnvValue(env, "GEMINI_HOME")?.trim() || join(homedir(), ".gemini");
  const servers: ConfiguredMcpServer[] = [];
  for (const path of [join(gemini, "config", "mcp_config.json"), join(gemini, "antigravity", "mcp_config.json")]) {
    const refuse = (reason: string) => mcpPolicyViolation(
      `inherit_mcp is true, but the Antigravity MCP config ${path} ${reason}, so an agent-router MCP server in it cannot be excluded. ` +
      "Repair the file (valid JSON) or set inherit_mcp = false for this harness or run.");
    let text: string | undefined;
    try {
      text = await readOptionalConfigText(path, MAX_MCP_CONFIG_BYTES);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
      throw refuse(`could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
    }
    if (text === undefined || !text.trim()) continue;
    const config = tryParseJson(text);
    if (!isObject(config)) throw refuse("is not a valid JSON object");
    if (config.mcpServers === undefined) continue;
    if (!isObject(config.mcpServers)) throw refuse("has an mcpServers entry that is not an object");
    for (const [name, definition] of Object.entries(config.mcpServers)) servers.push({ name, definition });
  }
  return servers;
}

/**
 * Flags that would widen a readonly run beyond plan mode: permission bypasses, tool grants, plugins, custom agents, extra
 * MCP servers or directories, and the mode/settings flags the readonly profile itself sets.
 */
const READONLY_FORBIDDEN_ARGS = new RegExp(`^(?:${[
  "--dangerously-[a-z0-9-]+", "--yolo", "--tools", "--allowed-tools", "--allowedTools", "--plugin", "--plugin-dir",
  "--agent", "--agents", "--mcp-config", "--add-dir", "--mode", "--settings", "--disable-slash-commands",
].join("|")})(?:=|$)`);

const READONLY_INSTRUCTION ="Read-only analysis task: do not modify files and do not ask for plan confirmation; output the final answer directly.";

const MODEL_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

/**
 * The effort an Antigravity model name pins through its suffix (`-low` … `-max`), or undefined when it carries none. The CLI
 * runs such a model at that effort whatever `--effort` says, so it is the effort a route on the model must be admitted at.
 */
export function antigravityPinnedEffort(cliModel: string): string | undefined {
  return MODEL_EFFORT_SUFFIX.exec(cliModel)?.[1];
}

const EFFORT_SYNONYMS: Record<string, string> = {
  minimal: "low", off: "low", none: "low", "extra-high": "xhigh", "x-high": "xhigh", maximum: "max",
};

/**
 * The effort Antigravity really runs a route at: the model-name suffix when it has one (the CLI honours it over `--effort`),
 * else the catalog effort through the adapter's synonym table (`maximum` is `max`, `off` is `low`). The adapter's argv and every
 * routing decision (operator ceiling, role floor, implicit-`max` ban, reporting) use this one mapping.
 */
export function antigravityNativeEffort(cliModel: string, effort: string): string {
  return antigravityPinnedEffort(cliModel) ?? mapEffortWith(EFFORT_SYNONYMS, effort);
}

const ROUTE_FLAGS = ["--model", "--effort"] as const;

/** Every value `extraArgs` gives `flag`, in `--flag value` and `--flag=value` spelling. */
function flagValues(extraArgs: readonly string[], flag: string): Array<string | undefined> {
  return extraArgs.flatMap((arg, index) =>
    arg === flag ? [extraArgs[index + 1]] : arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : []);
}

/**
 * The router admitted one model and effort for the run and the CLI honors the last `--model` / `--effort` it is given, so an
 * `extra_args` flag with another value would silently replace the admitted route. A flag repeating the admitted value is kept.
 */
function assertExtraArgsKeepRoute(extraArgs: readonly string[], admitted: Record<(typeof ROUTE_FLAGS)[number], string | undefined>): void {
  for (const flag of ROUTE_FLAGS) {
    if (flagValues(extraArgs, flag).every((value) => value !== undefined && value === admitted[flag])) continue;
    const error: StructuredError = {
      code: "SANDBOX_POLICY_VIOLATION",
      message: `${LABEL} extra_args contains ${JSON.stringify(flag)} with another value than this run was admitted on; extra_args may ` +
        "not change the route. Remove the flag and select the model and effort through the catalog instead.",
      retryable: false,
    };
    throw error;
  }
}

export class AntigravityAdapter implements CliAdapter {
  readonly driver = "antigravity" as const;
  readonly securityGuarantees = { readonly: "tool_allowlist", write: "unsandboxed" } as const;
  readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "cwd_only", shell: "none", verified: "flags" },
    write: { read_scope: "host_readable", shell: "unsandboxed", host_secrets_readable: true, verified: "unverified" },
  };
  /** No flag strips instructions or skills, bounds native subagents, or switches MCP servers off: nothing is claimed. */
  readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { ...UNVERIFIED_ECOSYSTEM_ENVELOPE },
    write: { ...UNVERIFIED_ECOSYSTEM_ENVELOPE },
  };

  mapEffort(effort: string): string {
    return mapEffortWith(EFFORT_SYNONYMS, effort);
  }

  async probe(harnessId: string, harness: HarnessConfig, { timeoutMs = DRIVER_METADATA.antigravity.probeTimeoutMs } = {}) {
    const base = { harnessId, harness, driver: this.driver, securityGuarantees: this.securityGuarantees, executionEnvelopes: this.executionEnvelopes };
    const binary = await probeBinaryAndVersion(base, timeoutMs);
    if (binary.health) return binary.health;
    const probeEnv = hasSyntheticLoopbackSsh(process.env) ? { ...process.env, SSH_CONNECTION: "" } : undefined;
    const models = await execProbe(binary.binaryPath!, ["models"], timeoutMs, probeEnv ? { env: probeEnv } : undefined);
    const needsLogin = /please\s+sign\s+in|not\s+logged\s+in|unauthori[sz]ed/i.test(models.stdout + "\n" + models.stderr);
    return healthNow(base, {
      installed: true, binary_path: binary.binaryPath, version: binary.version,
      version_supported: versionAtLeast(binary.version, [1, 5, 12]),
      auth_status: needsLogin ? "unauthenticated" : models.ok && models.stdout.trim() ? "ready" : "unknown",
      ...(needsLogin ? { note: "Run `agy` interactively to sign in." } : {}),
    });
  }

  async buildInvocation(input: BuildInvocationInput): Promise<BuiltInvocation> {
    assertNoSelectiveMcpAllowlist(LABEL, input);
    const readonly = input.mode === "readonly";
    const prompt = withInlineSystemContext(input.prompt, input.systemContext, readonly ? READONLY_INSTRUCTION : undefined).text;
    assertArgvPromptFits(LABEL, prompt);
    const extra = input.harness.extra_args ?? [];
    assertSandboxExtraArgs(LABEL, extra, {
      mode: input.mode,
      allowUnsandboxedWrite: input.allowUnsandboxedWrite,
      readonlyForbidden: READONLY_FORBIDDEN_ARGS,
      writeForbidden: /^--dangerously-skip-permissions(=|$)/,
    });
    const launch = requireLaunch(input.harness.binary);
    const model = input.model.cli_model;
    const pinnedEffort = antigravityPinnedEffort(model);
    const nativeEffort = antigravityNativeEffort(model, input.effort);
    // With a suffix the model name alone decides the effort, so no `--effort` value is admitted next to it.
    assertExtraArgsKeepRoute(extra, {
      "--model": model, "--effort": pinnedEffort === undefined && isExplicitEffort(nativeEffort) ? nativeEffort : undefined,
    });
    const args = ["--model", model];
    const warnings: string[] = [];
    if (pinnedEffort) warnings.push("Antigravity uses the effort suffix in the model name; omitting the conflicting --effort flag.");
    else if (isExplicitEffort(nativeEffort)) args.push("--effort", nativeEffort);
    args.push("--output-format", "json");
    if (readonly) {
      args.push("--mode", "plan", "--settings", '{"allowNonWorkspaceAccess":false}');
    } else {
      const mode = input.harness.write_permission_mode ?? "accept-edits";
      args.push("--mode", mode === "acceptEdits" ? "accept-edits" : mode);
      warnings.push("Antigravity write mode runs without an OS filesystem sandbox (unsandboxed). Prefer isolation='worktree'.");
    }
    if (!input.inheritMcp || readonly) warnings.push("Antigravity CLI has no per-run MCP disable flag; configured MCP servers may remain loaded.");
    else if (mcpRunPolicy(input).kind === "inherit") {
      // No flag keeps a configured server from starting, so a write run that inherits MCP is refused when one is the orchestrator.
      const orchestrator = (await readAntigravityMcpServers(input.env ?? process.env))
        .filter((server) => isOrchestratorMcpServer(server.name, server.definition)).map((server) => server.name);
      if (orchestrator.length > 0) {
        throw mcpPolicyViolation(
          `inherit_mcp is true, but the Antigravity MCP config defines the agent-router orchestrator (${[...new Set(orchestrator)].map((name) => JSON.stringify(name)).join(", ")}), ` +
          "and Antigravity CLI has no flag that keeps a configured MCP server from starting; a worker may never load it. " +
          "Set inherit_mcp = false for this harness or run, or remove the server from the Antigravity config.",
          { servers: [...new Set(orchestrator)] },
        );
      }
    }
    args.push(...extra, `--print=${prompt}`);
    const finalArgs = [...launch.prefixArgs, ...args];
    assertCommandLineFits(LABEL, launch.command, finalArgs);
    const envOverrides = hasSyntheticLoopbackSsh(input.env ?? process.env) ? { SSH_CONNECTION: "" } : undefined;
    return { command: launch.command, args: finalArgs, stdin: "", ...(envOverrides ? { envOverrides } : {}), tempFiles: [], warnings, nativeEffort };
  }

  createStreamParser() {
    return createJsonResultParser({ label: LABEL, extract(value) {
      if (!isObject(value)) return;
      const result = value.event === "result" ? value.result : value;
      if (!isObject(result) || !("status" in result || "response" in result || "error" in result)) return;
      const usage = isObject(result.usage) ? result.usage : {};
      return {
        text: extractContentText(result.response),
        isError: ("status" in result && result.status !== "SUCCESS") || Boolean(result.error),
        errorMessage: isObject(result.error) ? asString(result.error.message) : asString(result.error),
        usage: compactUsage({
          input_tokens: asNumber(usage.input_tokens), output_tokens: asNumber(usage.output_tokens),
          cached_input_tokens: asNumber(usage.cache_read_tokens),
        }),
      };
    } });
  }
}
