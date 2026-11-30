import type { HarnessConfig } from "../config/schema.js";
import { DRIVER_METADATA } from "../drivers.js";
import { assertArgvPromptFits, assertCommandLineFits, assertSandboxExtraArgs, createJsonResultParser, extractContentText, versionAtLeast, withInlineSystemContext } from "./parsers.js";
import { asNumber, asString, compactUsage, execProbe, healthNow, isExplicitEffort, isObject, mapEffortWith, probeBinaryAndVersion, requireLaunch } from "./probe-utils.js";
import type { BuildInvocationInput, BuiltInvocation, CliAdapter } from "./types.js";
import type { EcosystemEnvelope, ExecutionEnvelope, RunMode } from "../types.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { getEnvValue } from "../runtime/guard.js";
import { assertNoSelectiveMcpAllowlist, isOrchestratorMcpServer, mcpPolicyViolation, mcpRunPolicy, type ConfiguredMcpServer } from "./mcp-policy.js";
import { readOptionalConfigText, tryParseJson, UNVERIFIED_ECOSYSTEM_ENVELOPE } from "./probe-utils.js";

const LABEL = DRIVER_METADATA.antigravity.label;
const MAX_MCP_CONFIG_BYTES = 1024 * 1024;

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

const READONLY_INSTRUCTION = "Read-only analysis task: do not modify files and do not ask for plan confirmation; output the final answer directly.";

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
    return mapEffortWith({ minimal: "low", off: "low", none: "low", "extra-high": "xhigh", "x-high": "xhigh", maximum: "max" }, effort);
  }

  async probe(harnessId: string, harness: HarnessConfig, { timeoutMs = DRIVER_METADATA.antigravity.probeTimeoutMs } = {}) {
    const base = { harnessId, harness, driver: this.driver, securityGuarantees: this.securityGuarantees, executionEnvelopes: this.executionEnvelopes };
    const binary = await probeBinaryAndVersion(base, timeoutMs);
    if (binary.health) return binary.health;
    const models = await execProbe(binary.binaryPath!, ["models"], timeoutMs);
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
      readonlyForbidden: /^(--dangerously-skip-permissions|--mode|--disable-slash-commands|--settings)(=|$)/,
      writeForbidden: /^--dangerously-skip-permissions(=|$)/,
    });
    const launch = requireLaunch(input.harness.binary);
    const model = input.model.cli_model;
    const suffix = /-(low|medium|high|xhigh|max)$/.exec(model);
    const nativeEffort = suffix?.[1] ?? this.mapEffort(input.effort);
    const args = ["--model", model];
    const warnings: string[] = [];
    if (suffix) warnings.push("Antigravity uses the effort suffix in the model name; omitting the conflicting --effort flag.");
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
    return { command: launch.command, args: finalArgs, stdin: "", tempFiles: [], warnings, nativeEffort };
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
